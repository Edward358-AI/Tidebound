import type { StationId } from "@tidebound/bart-data";

import {
  getActiveResolvedTrips,
  getTransitIndex,
  resolveTripSchedule,
  type TransitIndex,
} from "./index-data";
import { isServiceActiveOnDate, toServiceClock } from "./time";
import type { BartStaticData, RealtimeOverlay, ServiceClock } from "./types";

export const TRAILING_GAP_MIN_SEC = 15 * 60;
export const TRAILING_GAP_HEADWAY_MULTIPLIER = 1.5;
const HEADWAY_WINDOW_SEC = 90 * 60;
const MAX_HEADWAY_GAP_SEC = 2 * 3600;

export interface DepartureCorridorCue {
  isLastTrain: boolean;
  nextAfterSec: number | null;
  scheduledHeadwaySec: number | null;
  hasLargeGap: boolean;
}

export interface LastTrainQuery {
  stationId: StationId;
  serviceDate: string;
  lineId: string;
  directionId: 0 | 1;
  departureSec: number;
  tripId?: string;
  /** Optional alighting station (for trip legs): later train must also stop here after `stationId`. */
  toStationId?: StationId;
  includeBus?: boolean;
}

/** True when the trailing gap to the next same-corridor departure is >= 15 min or >= 1.5x scheduled headway. */
export function isLargeTrailingGap(
  nextAfterSec: number | null | undefined,
  scheduledHeadwaySec: number | null | undefined,
): boolean {
  if (nextAfterSec == null || nextAfterSec <= 0) return false;
  if (nextAfterSec >= TRAILING_GAP_MIN_SEC) return true;
  return (
    scheduledHeadwaySec != null &&
    scheduledHeadwaySec > 0 &&
    nextAfterSec >= scheduledHeadwaySec * TRAILING_GAP_HEADWAY_MULTIPLIER
  );
}

interface CorridorDepartureEntry {
  tripId: string;
  departureSec: number;
  boardStopIndex: number;
  afterStationIds: Set<StationId>;
}

const liveCorridorCache = new WeakMap<
  TransitIndex,
  WeakMap<RealtimeOverlay, Map<string, Map<string, CorridorDepartureEntry[]>>>
>();

const scheduledCorridorCache = new WeakMap<TransitIndex, Map<string, Map<string, number[]>>>();

function getLiveStationCorridors(
  index: TransitIndex,
  overlay: RealtimeOverlay,
  serviceDate: string,
  stationId: StationId,
  includeBus: boolean,
): Map<string, CorridorDepartureEntry[]> {
  let byOverlay = liveCorridorCache.get(index);
  if (!byOverlay) {
    byOverlay = new WeakMap();
    liveCorridorCache.set(index, byOverlay);
  }
  let byKey = byOverlay.get(overlay);
  if (!byKey) {
    byKey = new Map();
    byOverlay.set(overlay, byKey);
  }
  const cacheKey = `${serviceDate}:${stationId}:${includeBus ? 1 : 0}`;
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const activeTrips = getActiveResolvedTrips(index, overlay, serviceDate, { includeBus });
  const corridors = new Map<string, CorridorDepartureEntry[]>();
  for (const rt of activeTrips) {
    const stops = rt.stops;
    let lastStopIndex = -1;
    for (let j = stops.length - 1; j >= 0; j--) {
      const s = stops[j]!;
      if (!s.skipped) {
        lastStopIndex = s.stopIndex;
        break;
      }
    }
    if (lastStopIndex < 0) continue;
    for (let k = 0; k < stops.length - 1; k++) {
      const stop = stops[k]!;
      if (stop.stopIndex >= lastStopIndex) break;
      if (stop.stationId !== stationId || stop.skipped) continue;
      if (stops[k + 1]!.stationId === stationId) continue;

      const afterStationIds = new Set<StationId>();
      for (let j = k + 1; j < stops.length; j++) {
        const s = stops[j]!;
        if (!s.skipped) afterStationIds.add(s.stationId);
      }
      const key = `${rt.route.lineId}:${rt.route.directionId}`;
      let list = corridors.get(key);
      if (!list) {
        list = [];
        corridors.set(key, list);
      }
      list.push({
        tripId: rt.trip.id,
        departureSec: stop.departureSec,
        boardStopIndex: stop.stopIndex,
        afterStationIds,
      });
    }
  }
  for (const list of corridors.values()) {
    list.sort((a, b) => a.departureSec - b.departureSec || (a.tripId < b.tripId ? -1 : 1));
  }
  byKey.set(cacheKey, corridors);
  return corridors;
}

function getScheduledStationCorridors(
  index: TransitIndex,
  serviceDate: string,
  stationId: StationId,
  includeBus: boolean,
): Map<string, number[]> {
  let byKey = scheduledCorridorCache.get(index);
  if (!byKey) {
    byKey = new Map();
    scheduledCorridorCache.set(index, byKey);
  }
  const cacheKey = `${serviceDate}:${stationId}:${includeBus ? 1 : 0}`;
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const activeServices = new Set(
    Object.entries(index.data.timetable.services)
      .filter(([, cal]) => isServiceActiveOnDate(cal, serviceDate))
      .map(([id]) => id),
  );
  const corridors = new Map<string, number[]>();
  for (const trip of index.data.timetable.trips) {
    if (!activeServices.has(trip.serviceId)) continue;
    const route = index.routeById.get(trip.routeId);
    if (!route || (!includeBus && route.kind === "bus")) continue;
    const st = trip.stopTimes;
    for (let k = 0; k < st.length - 1; k++) {
      const plat = index.platformByIndex[st[k]![0]];
      if (!plat || plat.stationId !== stationId) continue;
      const nextPlat = index.platformByIndex[st[k + 1]![0]];
      if (nextPlat?.stationId === stationId) continue;
      const key = `${route.lineId}:${route.directionId}`;
      let list = corridors.get(key);
      if (!list) {
        list = [];
        corridors.set(key, list);
      }
      list.push(st[k]![2]);
    }
  }
  for (const list of corridors.values()) {
    list.sort((a, b) => a - b);
  }
  byKey.set(cacheKey, corridors);
  return corridors;
}

function computeMedianHeadwaySec(times: readonly number[], aroundSec: number): number | null {
  if (times.length < 2) return null;
  const localGaps: number[] = [];
  const allGaps: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    if (gap <= 0 || gap > MAX_HEADWAY_GAP_SEC) continue;
    allGaps.push(gap);
    if (Math.abs(times[i - 1]! - aroundSec) <= HEADWAY_WINDOW_SEC) {
      localGaps.push(gap);
    }
  }
  const source = localGaps.length >= 2 ? localGaps : allGaps;
  if (source.length === 0) return null;
  const sorted = [...source].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

export function computeDepartureCorridorCueWithIndex(
  index: TransitIndex,
  overlay: RealtimeOverlay,
  query: LastTrainQuery,
): DepartureCorridorCue {
  const includeBus = query.includeBus ?? true;
  const corridorKey = `${query.lineId}:${query.directionId}`;
  const liveList =
    getLiveStationCorridors(index, overlay, query.serviceDate, query.stationId, includeBus).get(
      corridorKey,
    ) ?? [];
  const schedList =
    getScheduledStationCorridors(index, query.serviceDate, query.stationId, includeBus).get(
      corridorKey,
    ) ?? [];

  let nextEntry: CorridorDepartureEntry | undefined;
  for (const entry of liveList) {
    if (query.tripId !== undefined && entry.tripId === query.tripId) continue;
    if (query.toStationId && !entry.afterStationIds.has(query.toStationId)) continue;
    const isAfter =
      entry.departureSec > query.departureSec ||
      (entry.departureSec === query.departureSec &&
        query.tripId !== undefined &&
        entry.tripId > query.tripId);
    if (isAfter) {
      nextEntry = entry;
      break;
    }
  }

  const isLast = nextEntry === undefined;
  const nextAfterSec = nextEntry ? Math.max(0, nextEntry.departureSec - query.departureSec) : null;
  const scheduledHeadwaySec = computeMedianHeadwaySec(schedList, query.departureSec);

  return {
    isLastTrain: isLast,
    nextAfterSec,
    scheduledHeadwaySec,
    hasLargeGap: isLargeTrailingGap(nextAfterSec, scheduledHeadwaySec),
  };
}

/**
 * Scan the full service day (beyond any departure window/limit, including post-midnight `> 86,400` trips)
 * for the next same-corridor departure and scheduled headway at `query.stationId`.
 */
export function computeDepartureCorridorCue(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  query: LastTrainQuery,
): DepartureCorridorCue {
  return computeDepartureCorridorCueWithIndex(getTransitIndex(data), overlay, query);
}

/** True when no later non-canceled same-corridor train exists on `query.serviceDate`. */
export function isLastTrain(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  query: LastTrainQuery,
): boolean {
  return computeDepartureCorridorCue(data, overlay, query).isLastTrain;
}

/** One train leaving a station, from the timetable with any realtime delay applied. */
export interface ScheduledDeparture {
  tripId: string;
  routeId: string;
  lineId: string;
  headsign: string;
  directionId: 0 | 1;
  /** The route's direction label, e.g. "North". */
  direction: string;
  platformStopId: string;
  platformCode: string;
  /** The trip's last stop. */
  destinationStationId: StationId;
  serviceDate: string;
  /** Seconds since midnight of `serviceDate`; may exceed 86,400. */
  scheduledDepartureSec: number;
  departureSec: number;
  delaySec: number;
  /** True only when live data backs this departure (see `TrainPosition.realtime`). */
  realtime: boolean;
  /** True when no later non-canceled same-corridor train exists on `serviceDate`. */
  isLastTrain: boolean;
  /** Seconds until the next non-canceled same-corridor departure (`null` if last train). */
  nextAfterSec: number | null;
  /** Median scheduled headway in seconds around this departure on the same corridor. */
  scheduledHeadwaySec: number | null;
}

export interface ScheduledDeparturesParams {
  stationId: StationId;
  now: Date | ServiceClock;
  /** Only these lines, e.g. the ones BART publishes no live countdowns for. */
  lineIds?: readonly string[];
  /** How far ahead to look (default two hours). */
  windowSec?: number;
  /** Most departures to return (default 12). */
  limit?: number;
}

/**
 * Upcoming departures at a station from the timetable, shifted by the overlay's delays.
 * Canceled trips, skipped stops, and a trip's final stop (nothing departs from it) are left out.
 */
export function deriveScheduledDepartures(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: ScheduledDeparturesParams,
): ScheduledDeparture[] {
  const clock = toServiceClock(params.now);
  const index = getTransitIndex(data);
  const windowSec = params.windowSec ?? 2 * 3600;
  const limit = params.limit ?? 12;
  const lineFilter = params.lineIds ? new Set(params.lineIds) : null;
  const unmatched = new Set(overlay.unmatchedStopIds);

  const stationPlatforms = new Set<number>();
  index.platformByIndex.forEach((p, i) => {
    if (p.stationId === params.stationId) stationPlatforms.add(i);
  });

  const activeServices = new Set(
    Object.entries(data.timetable.services)
      .filter(([, cal]) => isServiceActiveOnDate(cal, clock.serviceDate))
      .map(([id]) => id),
  );

  const out: ScheduledDeparture[] = [];
  for (const trip of data.timetable.trips) {
    if (!activeServices.has(trip.serviceId)) continue;
    if (!trip.stopTimes.some((st) => stationPlatforms.has(st[0]))) continue;
    const route = index.routeById.get(trip.routeId);
    if (!route || route.kind === "bus") continue;
    if (lineFilter && !lineFilter.has(route.lineId)) continue;

    const resolved = resolveTripSchedule(trip, index, overlay, clock.serviceDate);
    if (resolved.canceled) continue;
    const stops = resolved.stops;
    const last = [...stops].reverse().find((s) => !s.skipped);
    if (!last) continue;
    for (let k = 0; k < stops.length - 1; k++) {
      const stop = stops[k]!;
      if (stop.stopIndex >= last.stopIndex) break;
      // A same-station pair (a dwell or reversal) departs from the second entry.
      if (stop.stationId !== params.stationId || stop.skipped) continue;
      if (stops[k + 1]!.stationId === params.stationId) continue;
      if (stop.departureSec < clock.timeSec || stop.departureSec > clock.timeSec + windowSec) {
        continue;
      }
      const cue = computeDepartureCorridorCueWithIndex(index, overlay, {
        stationId: params.stationId,
        serviceDate: clock.serviceDate,
        lineId: route.lineId,
        directionId: route.directionId,
        departureSec: stop.departureSec,
        tripId: trip.id,
        includeBus: false,
      });
      out.push({
        tripId: trip.id,
        routeId: trip.routeId,
        lineId: route.lineId,
        headsign: resolved.destinationName,
        directionId: route.directionId,
        direction: route.direction,
        platformStopId: stop.platformStopId,
        platformCode: stop.platformCode,
        destinationStationId: last.stationId,
        serviceDate: clock.serviceDate,
        scheduledDepartureSec: stop.scheduledDepartureSec,
        departureSec: stop.departureSec,
        delaySec: stop.departureDelaySec,
        realtime: resolved.realtime && route.realtime && !unmatched.has(stop.platformStopId),
        isLastTrain: cue.isLastTrain,
        nextAfterSec: cue.nextAfterSec,
        scheduledHeadwaySec: cue.scheduledHeadwaySec,
      });
    }
  }

  out.sort((a, b) => a.departureSec - b.departureSec || (a.tripId < b.tripId ? -1 : 1));
  return out.slice(0, limit);
}
