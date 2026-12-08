import type { StationId } from "@tidebound/bart-data";

import { DISRUPTION_THRESHOLDS, isPlausibleDelay } from "./disruptions";
import { getActiveResolvedTrips, getTransitIndex, type ResolvedTrip } from "./index-data";
import { getLineStationOrder } from "./line-order";
import { deriveTrainPositions, type TrainPosition } from "./positions";
import { toServiceClock } from "./time";
import { resolveUnscheduledTrips } from "./unscheduled";
import {
  EMPTY_OVERLAY,
  type BartStaticData,
  type RealtimeOverlay,
  type ServiceClock,
} from "./types";

/** Live max headway gap exceeding scheduled max gap by at least this many seconds flags a discrepancy. */
export const LINE_HEALTH_GAP_DISCREPANCY_SEC = 180;

const GAP_LOOKBACK_SEC = 30 * 60;
const GAP_LOOKAHEAD_SEC = 60 * 60;
const MAX_CONSECUTIVE_GAP_SEC = 2 * 3600;
/** Unconfirmed trips scheduled to start after `now + UNCONFIRMED_FUTURE_GRACE_SEC` have not spawned yet. */
const UNCONFIRMED_FUTURE_GRACE_SEC = 600;

export type LineHealthStatus = "ok" | "delayed" | "gap" | "no-service";

export interface LineHealth {
  lineId: string;
  lineName: string;
  activeTrains: number;
  delayedTrains: number;
  liveMaxGapSec: number | null;
  scheduledMaxGapSec: number | null;
  hasGapDiscrepancy: boolean;
  realtime: boolean;
  status: LineHealthStatus;
  summary: string;
}

export interface DeriveLineHealthOptions {
  /** Optional pre-derived active trains (e.g. from backend `/v1/trains` pipeline with held info). */
  trains?: readonly TrainPosition[];
  /** Hide unconfirmed realtime trips when evaluating active trains (default: true). */
  hideUnconfirmedRealtime?: boolean;
}

interface IndexedDeparture {
  tripId: string;
  directionId: 0 | 1;
  stationId: StationId;
  departureSec: number;
  firstDepartureSec: number;
  platformStopId: string;
  prevPlatformStopId?: string;
  nextPlatformStopId?: string;
}

function maxConsecutiveGapSec(times: number[]): number | null {
  if (times.length < 2) return null;
  times.sort((a, b) => a - b);
  let maxGap: number | null = null;
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    if (gap <= 0 || gap > MAX_CONSECUTIVE_GAP_SEC) continue;
    if (maxGap === null || gap > maxGap) maxGap = gap;
  }
  return maxGap;
}

function collectLineDeparturesByDirection(
  trips: readonly ResolvedTrip[],
  lineId: string,
  windowStart: number,
  windowEnd: number,
): Map<0 | 1, IndexedDeparture[]> {
  const byDir = new Map<0 | 1, IndexedDeparture[]>([
    [0, []],
    [1, []],
  ]);
  for (const rt of trips) {
    if (rt.route.lineId !== lineId || rt.canceled) continue;
    const dir = rt.route.directionId;
    const stops = rt.stops;
    let firstDepSec: number | null = null;
    let lastActiveIdx = -1;
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i]!;
      if (!s.skipped) {
        if (firstDepSec === null) firstDepSec = s.scheduledDepartureSec;
        lastActiveIdx = i;
      }
    }
    if (firstDepSec === null || lastActiveIdx <= 0) continue;

    const list = byDir.get(dir)!;
    for (let i = 0; i < lastActiveIdx; i++) {
      const stop = stops[i]!;
      if (stop.skipped) continue;
      if (stops[i + 1]?.stationId === stop.stationId) continue;
      if (stop.departureSec < windowStart || stop.departureSec > windowEnd) continue;
      list.push({
        tripId: rt.trip.id,
        directionId: dir,
        stationId: stop.stationId,
        departureSec: stop.departureSec,
        firstDepartureSec: firstDepSec,
        platformStopId: stop.platformStopId,
        prevPlatformStopId: stops[i - 1]?.platformStopId,
        nextPlatformStopId: stops[i + 1]?.platformStopId,
      });
    }
  }
  return byDir;
}

function pickReferenceStation(
  order: readonly StationId[],
  scheduledDeps: readonly IndexedDeparture[],
): StationId | null {
  if (scheduledDeps.length === 0) return null;
  const counts = new Map<StationId, number>();
  for (const dep of scheduledDeps) {
    counts.set(dep.stationId, (counts.get(dep.stationId) ?? 0) + 1);
  }
  const candidates = order.filter((st) => (counts.get(st) ?? 0) > 0);
  if (candidates.length === 0) {
    let best: StationId | null = null;
    let bestCount = 0;
    for (const [st, count] of counts) {
      if (count > bestCount) {
        best = st;
        bestCount = count;
      }
    }
    return best;
  }
  let maxCount = 0;
  for (const st of candidates) {
    const c = counts.get(st) ?? 0;
    if (c > maxCount) maxCount = c;
  }
  const peakStations = candidates.filter((st) => (counts.get(st) ?? 0) === maxCount);
  return peakStations[Math.floor(peakStations.length / 2)] ?? null;
}

function formatLineHealthSummary(
  activeTrains: number,
  realtime: boolean,
  hasGapDiscrepancy: boolean,
  liveMaxGapSec: number | null,
  scheduledMaxGapSec: number | null,
  delayedTrains: number,
): string {
  if (activeTrains === 0) return "No trains running";
  if (!realtime) return "Scheduled";
  const parts: string[] = [];
  if (hasGapDiscrepancy && liveMaxGapSec !== null && scheduledMaxGapSec !== null) {
    const liveMin = Math.round(liveMaxGapSec / 60);
    const schedMin = Math.round(scheduledMaxGapSec / 60);
    parts.push(`${liveMin}m max gap (sched ${schedMin}m)`);
  }
  if (delayedTrains > 0) {
    parts.push(`${delayedTrains} delayed`);
  }
  return parts.length > 0 ? parts.join(", ") : "On schedule";
}

/**
 * Derive per-rail-line service health metrics (active train count, live vs. scheduled max headway
 * gap, delayed count, and concise status summary) purely from `(staticData, overlay, now)`.
 */
export function deriveLineHealth(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  now: Date | ServiceClock,
  options?: DeriveLineHealthOptions,
): LineHealth[] {
  const clock = toServiceClock(now);
  const index = getTransitIndex(data);
  const hideUnconfirmedRealtime = options?.hideUnconfirmedRealtime ?? true;
  const hasLiveOverlay = Object.keys(overlay.trips).length > 0;
  const unmatched = new Set(overlay.unmatchedStopIds);

  const trains =
    options?.trains ??
    deriveTrainPositions(data, overlay, now, {
      includeBus: false,
      hideUnconfirmedRealtime,
    });

  const trainsByLine = new Map<string, TrainPosition[]>();
  for (const train of trains) {
    const list = trainsByLine.get(train.lineId);
    if (list) list.push(train);
    else trainsByLine.set(train.lineId, [train]);
  }

  const windowStart = clock.timeSec - GAP_LOOKBACK_SEC;
  const windowEnd = clock.timeSec + GAP_LOOKAHEAD_SEC;
  const scheduledTrips = getActiveResolvedTrips(index, EMPTY_OVERLAY, clock.serviceDate, {
    includeBus: false,
  });
  const liveTrips = hasLiveOverlay
    ? [
        ...getActiveResolvedTrips(index, overlay, clock.serviceDate, { includeBus: false }),
        ...resolveUnscheduledTrips(index, overlay, clock),
      ]
    : scheduledTrips;

  const railLines = data.lines.filter((line) => line.kind === "rail");

  return railLines.map((line) => {
    const lineTrains = trainsByLine.get(line.id) ?? [];
    const activeTrains = lineTrains.length;
    const delayedTrains = line.realtime
      ? lineTrains.filter(
          (t) =>
            t.realtime &&
            isPlausibleDelay(t.delaySec) &&
            (t.delaySec >= DISRUPTION_THRESHOLDS.badgeDelaySec ||
              (t.heldSec ?? 0) >= DISRUPTION_THRESHOLDS.badgeDelaySec),
        ).length
      : 0;

    let liveMaxGapSec: number | null = null;
    let scheduledMaxGapSec: number | null = null;
    let hasGapDiscrepancy = false;

    if (activeTrains > 0) {
      const schedByDir = collectLineDeparturesByDirection(
        scheduledTrips,
        line.id,
        windowStart,
        windowEnd,
      );
      const liveByDir = collectLineDeparturesByDirection(liveTrips, line.id, windowStart, windowEnd);

      let bestDiff = -Infinity;
      let bestLiveGap = -1;

      for (const dir of [0, 1] as const) {
        const order = getLineStationOrder(data, line.id, dir);
        const schedDeps = schedByDir.get(dir) ?? [];
        const refStation = pickReferenceStation(order, schedDeps);
        if (!refStation) continue;

        const schedTimes = schedDeps
          .filter((d) => d.stationId === refStation)
          .map((d) => d.departureSec);
        const schedGap = maxConsecutiveGapSec(schedTimes);

        const rawLiveDeps = (liveByDir.get(dir) ?? []).filter((d) => d.stationId === refStation);
        const liveTimes = rawLiveDeps
          .filter((d) => {
            if (!hasLiveOverlay || !line.realtime || !hideUnconfirmedRealtime) return true;
            if (overlay.trips[d.tripId]) return true;
            if (
              unmatched.has(d.platformStopId) ||
              (d.prevPlatformStopId && unmatched.has(d.prevPlatformStopId)) ||
              (d.nextPlatformStopId && unmatched.has(d.nextPlatformStopId))
            ) {
              return true;
            }
            // Keep future scheduled runs not yet due to originate from their terminal.
            return d.firstDepartureSec > clock.timeSec + UNCONFIRMED_FUTURE_GRACE_SEC;
          })
          .map((d) => d.departureSec);
        const liveGap = maxConsecutiveGapSec(liveTimes);

        const diff =
          liveGap !== null && schedGap !== null ? liveGap - schedGap : liveGap ?? -Infinity;
        if (diff > bestDiff || (diff === bestDiff && (liveGap ?? -1) > bestLiveGap)) {
          bestDiff = diff;
          bestLiveGap = liveGap ?? -1;
          liveMaxGapSec = liveGap;
          scheduledMaxGapSec = schedGap;
        }
      }

      hasGapDiscrepancy =
        line.realtime &&
        liveMaxGapSec !== null &&
        scheduledMaxGapSec !== null &&
        liveMaxGapSec - scheduledMaxGapSec >= LINE_HEALTH_GAP_DISCREPANCY_SEC;
    }

    const status: LineHealthStatus =
      activeTrains === 0
        ? "no-service"
        : hasGapDiscrepancy
          ? "gap"
          : delayedTrains > 0
            ? "delayed"
            : "ok";

    return {
      lineId: line.id,
      lineName: line.name,
      activeTrains,
      delayedTrains,
      liveMaxGapSec,
      scheduledMaxGapSec,
      hasGapDiscrepancy,
      realtime: line.realtime,
      status,
      summary: formatLineHealthSummary(
        activeTrains,
        line.realtime,
        hasGapDiscrepancy,
        liveMaxGapSec,
        scheduledMaxGapSec,
        delayedTrains,
      ),
    };
  });
}
