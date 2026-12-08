import type { StationId, Trip } from "@tidebound/bart-data";

import type { ResolvedStop, ResolvedTrip, RouteInfo, TransitIndex } from "./index-data";
import { getLineStationOrder } from "./line-order";
import type { RealtimeOverlay, ServiceClock, TripUpdateOverlay } from "./types";

const MIN_VALID_CLOCK_SEC = -3600;
const MAX_VALID_CLOCK_SEC = 36 * 3600;
const DEFAULT_APPROACH_HOP_SEC = 180;
const MIN_APPROACH_HOP_SEC = 60;
const MAX_APPROACH_HOP_SEC = 600;
const MAX_APPROACH_WINDOW_SEC = 900;

interface ParsedStop {
  platformIndex: number;
  platformStopId: string;
  platformCode: string;
  stationId: StationId;
  scheduledArrivalSec: number;
  scheduledDepartureSec: number;
  arrivalSec: number;
  departureSec: number;
  arrivalDelaySec: number;
  departureDelaySec: number;
  skipped: boolean;
}

interface RouteMatch {
  route: RouteInfo;
  order: StationId[];
  firstPos: number;
  forwardPairs: number;
  exactPlatformMatches: number;
  endsAtTerminus: boolean;
}

const routePlatformsCache = new WeakMap<TransitIndex, Map<string, Set<string>>>();
const routeStationPlatCache = new WeakMap<TransitIndex, Map<string, Map<StationId, number>>>();
const routeHopSecCache = new WeakMap<TransitIndex, Map<string, number>>();

function buildRouteCaches(index: TransitIndex) {
  let platByRoute = routePlatformsCache.get(index);
  let stnPlatByRoute = routeStationPlatCache.get(index);
  let hopSecByRoute = routeHopSecCache.get(index);
  if (platByRoute && stnPlatByRoute && hopSecByRoute) {
    return { platByRoute, stnPlatByRoute, hopSecByRoute };
  }

  platByRoute = new Map();
  stnPlatByRoute = new Map();
  const hopSamples = new Map<string, number[]>();

  for (const trip of index.data.timetable.trips) {
    let pSet = platByRoute.get(trip.routeId);
    if (!pSet) platByRoute.set(trip.routeId, (pSet = new Set()));
    let sMap = stnPlatByRoute.get(trip.routeId);
    if (!sMap) stnPlatByRoute.set(trip.routeId, (sMap = new Map()));

    for (let k = 0; k < trip.stopTimes.length; k++) {
      const [pi, , dep] = trip.stopTimes[k]!;
      const plat = index.platformByIndex[pi];
      if (!plat) continue;
      pSet.add(plat.stopId);
      if (!sMap.has(plat.stationId)) sMap.set(plat.stationId, pi);

      if (k + 1 < trip.stopTimes.length) {
        const [nextPi, nextArr] = trip.stopTimes[k + 1]!;
        const nextPlat = index.platformByIndex[nextPi];
        if (nextPlat && nextPlat.stationId !== plat.stationId) {
          const dt = nextArr - dep;
          if (dt > 0 && dt <= MAX_APPROACH_HOP_SEC) {
            const hk = `${trip.routeId}:${plat.stationId}->${nextPlat.stationId}`;
            const list = hopSamples.get(hk);
            if (list) list.push(dt);
            else hopSamples.set(hk, [dt]);
          }
        }
      }
    }
  }

  hopSecByRoute = new Map();
  for (const [hk, samples] of hopSamples) {
    samples.sort((a, b) => a - b);
    hopSecByRoute.set(hk, samples[samples.length >> 1]!);
  }

  routePlatformsCache.set(index, platByRoute);
  routeStationPlatCache.set(index, stnPlatByRoute);
  routeHopSecCache.set(index, hopSecByRoute);
  return { platByRoute, stnPlatByRoute, hopSecByRoute };
}

function resolvePlatformEntry(
  stopId: string | undefined,
  index: TransitIndex,
): { platformIndex: number; stopId: string; code: string; stationId: StationId } | null {
  if (!stopId) return null;
  const plat = index.platformByStopId.get(stopId);
  if (plat) {
    const pIdx = index.platformIndexByStopId.get(plat.stopId) ?? index.platformIndexByStationId.get(plat.stationId);
    if (pIdx === undefined) return null;
    const target = index.platformByIndex[pIdx]!;
    return { platformIndex: pIdx, stopId: target.stopId, code: target.code, stationId: target.stationId };
  }
  const station = index.stationById.get(stopId);
  if (station) {
    const pIdx = index.platformIndexByStationId.get(station.id);
    if (pIdx === undefined) return null;
    const target = index.platformByIndex[pIdx]!;
    return { platformIndex: pIdx, stopId: target.stopId, code: target.code, stationId: target.stationId };
  }
  return null;
}

function parseOverlayStops(
  update: TripUpdateOverlay,
  index: TransitIndex,
  unmatched: ReadonlySet<string>,
): ParsedStop[] | null {
  const stus = update.stopTimeUpdates;
  if (!stus || stus.length < 2) return null;
  if (!update.added && stus.some((s) => s.stopId !== undefined && unmatched.has(s.stopId))) {
    return null;
  }

  const tripDelay = update.delaySec ?? 0;
  const raw: ParsedStop[] = [];
  for (const stu of stus) {
    const plat = resolvePlatformEntry(stu.stopId, index);
    if (!plat) continue;
    const arr = stu.arrivalTimeSec ?? stu.departureTimeSec;
    if (arr === undefined || !Number.isFinite(arr) || arr < MIN_VALID_CLOCK_SEC || arr > MAX_VALID_CLOCK_SEC) {
      continue;
    }
    const rawDep = stu.departureTimeSec ?? arr;
    const dep = Number.isFinite(rawDep) ? Math.max(arr, rawDep) : arr;
    const arrDelay = stu.arrivalDelaySec ?? update.delaySec ?? tripDelay;
    const depDelay = stu.departureDelaySec ?? stu.arrivalDelaySec ?? update.delaySec ?? tripDelay;
    raw.push({
      platformIndex: plat.platformIndex,
      platformStopId: plat.stopId,
      platformCode: plat.code,
      stationId: plat.stationId,
      scheduledArrivalSec: arr - arrDelay,
      scheduledDepartureSec: dep - depDelay,
      arrivalSec: arr,
      departureSec: dep,
      arrivalDelaySec: arrDelay,
      departureDelaySec: depDelay,
      skipped: Boolean(stu.skipped),
    });
  }

  if (raw.length < 2) return null;
  raw.sort((a, b) => a.arrivalSec - b.arrivalSec || a.departureSec - b.departureSec);

  const deduped: ParsedStop[] = [];
  for (const stop of raw) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.stationId === stop.stationId) {
      if (prev.skipped && !stop.skipped) {
        deduped[deduped.length - 1] = stop;
      } else if (!stop.skipped) {
        prev.departureSec = Math.max(prev.departureSec, stop.departureSec);
        prev.scheduledDepartureSec = Math.max(prev.scheduledDepartureSec, stop.scheduledDepartureSec);
      }
      continue;
    }
    deduped.push(stop);
  }
  return deduped;
}

function inferRailRoute(
  nonSkipped: readonly ParsedStop[],
  index: TransitIndex,
): RouteMatch | null {
  const { platByRoute } = buildRouteCaches(index);
  let best: RouteMatch | null = null;
  const firstStn = nonSkipped[0]!.stationId;
  const lastStn = nonSkipped[nonSkipped.length - 1]!.stationId;

  for (const route of index.routeById.values()) {
    if (route.kind !== "rail" || !route.realtime) continue;
    const order = getLineStationOrder(index.data, route.lineId, route.directionId);
    if (order.length < 2) continue;

    const posByStation = new Map<StationId, number>();
    order.forEach((stn, idx) => posByStation.set(stn, idx));

    let unmatchedStations = 0;
    let backwardPairs = 0;
    let forwardPairs = 0;
    let prevIdx: number | undefined;
    for (const stop of nonSkipped) {
      const idx = posByStation.get(stop.stationId);
      if (idx === undefined) {
        unmatchedStations++;
        continue;
      }
      if (prevIdx !== undefined) {
        if (idx > prevIdx) forwardPairs++;
        else if (idx < prevIdx) backwardPairs++;
      }
      prevIdx = idx;
    }

    if (unmatchedStations > 0 || backwardPairs > 0 || forwardPairs < 1) continue;
    const firstPos = posByStation.get(firstStn);
    if (firstPos === undefined) continue;

    const routePlats = platByRoute.get(route.routeId);
    let exactPlatformMatches = 0;
    if (routePlats) {
      for (const stop of nonSkipped) {
        if (routePlats.has(stop.platformStopId)) exactPlatformMatches++;
      }
    }

    const cand: RouteMatch = {
      route,
      order,
      firstPos,
      forwardPairs,
      exactPlatformMatches,
      endsAtTerminus: lastStn === order[order.length - 1],
    };

    if (!best || compareRouteMatch(cand, best) < 0) {
      best = cand;
    }
  }
  return best;
}

function compareRouteMatch(a: RouteMatch, b: RouteMatch): number {
  return (
    b.exactPlatformMatches - a.exactPlatformMatches ||
    Number(b.endsAtTerminus) - Number(a.endsAtTerminus) ||
    b.forwardPairs - a.forwardPairs ||
    a.route.lineId.localeCompare(b.route.lineId) ||
    a.route.directionId - b.route.directionId
  );
}

function buildPrependApproachStop(
  match: RouteMatch,
  firstStop: ParsedStop,
  clockTimeSec: number,
  index: TransitIndex,
): ParsedStop | null {
  if (match.firstPos <= 0) return null;
  const prevStation = match.order[match.firstPos - 1]!;
  const { stnPlatByRoute, hopSecByRoute } = buildRouteCaches(index);

  const profileHop =
    index.data.segmentProfiles?.segments?.[`${prevStation}->${firstStop.stationId}`]?.medianRunSec;
  const rawHop =
    hopSecByRoute.get(`${match.route.routeId}:${prevStation}->${firstStop.stationId}`) ??
    profileHop ??
    DEFAULT_APPROACH_HOP_SEC;
  const typicalHopSec = Math.min(MAX_APPROACH_HOP_SEC, Math.max(MIN_APPROACH_HOP_SEC, rawHop));
  const approachWindowSec = Math.min(
    MAX_APPROACH_WINDOW_SEC,
    Math.max(typicalHopSec + 240, Math.round(typicalHopSec * 1.5)),
  );

  const leadSec = firstStop.arrivalSec - clockTimeSec;
  if (leadSec > approachWindowSec) return null;

  const pIdx =
    stnPlatByRoute.get(match.route.routeId)?.get(prevStation) ??
    index.platformIndexByStationId.get(prevStation);
  if (pIdx === undefined) return null;
  const plat = index.platformByIndex[pIdx]!;

  // Keep depSec < clockTimeSec so trips reported >typicalHopSec ahead enter IN_TRANSIT and advance monotonically.
  const depSec = Math.min(clockTimeSec - 1, firstStop.arrivalSec - typicalHopSec);

  return {
    platformIndex: pIdx,
    platformStopId: plat.stopId,
    platformCode: plat.code,
    stationId: prevStation,
    scheduledArrivalSec: depSec - firstStop.arrivalDelaySec,
    scheduledDepartureSec: depSec - firstStop.arrivalDelaySec,
    arrivalSec: depSec,
    departureSec: depSec,
    arrivalDelaySec: firstStop.arrivalDelaySec,
    departureDelaySec: firstStop.arrivalDelaySec,
    skipped: false,
  };
}

/**
 * Synthesize a temporary `ResolvedTrip` for an unscheduled/dynamically injected GTFS-RT trip
 * (such as BART `ADDED` short-turn shuttles) when it is actively running or entering approach
 * at `clock`. Returns `null` for scheduled trips, expired/far-future runs, single-stop noise,
 * or non-`ADDED` trips touching `overlay.unmatchedStopIds` (eBART).
 */
export function resolveUnscheduledTrip(
  tripId: string,
  index: TransitIndex,
  overlay: RealtimeOverlay,
  clock: ServiceClock,
  unmatchedSet?: ReadonlySet<string>,
): ResolvedTrip | null {
  const update = overlay.trips[tripId];
  if (!update || update.canceled || index.tripById.has(tripId)) return null;
  if (update.serviceDate !== undefined && update.serviceDate !== clock.serviceDate) return null;

  const unmatched = unmatchedSet ?? new Set(overlay.unmatchedStopIds);
  const parsed = parseOverlayStops(update, index, unmatched);
  if (!parsed) return null;

  const nonSkipped = parsed.filter((s) => !s.skipped);
  if (nonSkipped.length < 2) return null;

  const lastStop = nonSkipped[nonSkipped.length - 1]!;
  if (clock.timeSec > lastStop.arrivalSec) return null;

  const match = inferRailRoute(nonSkipped, index);
  if (!match) return null;

  const stopsList = [...parsed];
  const firstNonSkipped = nonSkipped[0]!;
  if (clock.timeSec < firstNonSkipped.arrivalSec) {
    const prepended = buildPrependApproachStop(match, firstNonSkipped, clock.timeSec, index);
    if (!prepended) return null;
    stopsList.unshift(prepended);
  }

  const destName = index.stationById.get(lastStop.stationId)?.name;
  if (!destName) return null;

  const stops: ResolvedStop[] = stopsList.map((s, stopIndex) => ({
    stopIndex,
    ...s,
  }));

  const syntheticTrip: Trip = {
    id: tripId,
    routeId: match.route.routeId,
    serviceId: "__added__",
    directionId: match.route.directionId,
    headsign: destName,
    shapeId: index.routeFallbackShapeId.get(match.route.routeId) ?? "",
    stopTimes: stops.map((s) => [s.platformIndex, s.scheduledArrivalSec, s.scheduledDepartureSec]),
  };

  return {
    trip: syntheticTrip,
    route: match.route,
    destinationName: destName,
    canceled: false,
    realtime: true,
    stops,
  };
}

/** Resolve all currently active unscheduled rail trips from `overlay.trips`. */
export function resolveUnscheduledTrips(
  index: TransitIndex,
  overlay: RealtimeOverlay,
  clock: ServiceClock,
): ResolvedTrip[] {
  const unmatched = new Set(overlay.unmatchedStopIds);
  const out: ResolvedTrip[] = [];
  for (const tripId of Object.keys(overlay.trips)) {
    const resolved = resolveUnscheduledTrip(tripId, index, overlay, clock, unmatched);
    if (resolved) out.push(resolved);
  }
  return out;
}
