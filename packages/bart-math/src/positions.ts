import type { SegmentProfile, StationId } from "@tidebound/bart-data";

import {
  findEarliestLiveStopIndex,
  getActiveResolvedTrips,
  getProjectedStopDistances,
  getTransitIndex,
  resolveTripSchedule,
  resolveTripShapeId,
  type ResolvedStop,
  type ResolvedTrip,
  type TransitIndex,
} from "./index-data";
import { evaluateMotionCurve, getSegmentMotionCurve, type SegmentMotionCurve } from "./kinematics";
import { isServiceActiveOnDate, serviceClockToEpochSec, toServiceClock } from "./time";
import type { BartStaticData, RealtimeOverlay, ServiceClock } from "./types";
import { resolveUnscheduledTrip, resolveUnscheduledTrips } from "./unscheduled";

export type TrainStatus = "AT_STATION" | "IN_TRANSIT";

export type TrainPositionBasis = "etd-pinned" | "rt-calibrated" | "rt-physics" | "scheduled";

export interface ObservedDeparture {
  stationId: StationId;
  departedAtMs: number;
}

export interface TrainPosition {
  tripId: string;
  routeId: string;
  lineId: string;
  headsign: string;
  directionId: 0 | 1;
  lat: number;
  lng: number;
  bearingDeg: number;
  status: TrainStatus;
  previousStationId: StationId;
  nextStationId: StationId;
  nextPlatformStopId: string;
  nextPlatformCode: string;
  /** Normalized progress along the current segment (`[0, 1]`; `0` when `AT_STATION`). */
  progress: number;
  /** Instantaneous along-track speed estimate (m/s) at evaluation time (`0` when `AT_STATION` or held). */
  speedMps?: number;
  /** Epoch ms timestamp at which this position & speed were evaluated (server clock). */
  computedAtMs?: number;
  /** Realtime delay (seconds) at the active or upcoming stop. */
  delaySec: number;
  /** Seconds the predicted arrival at `nextStationId` has slipped while held (≥240 s when held). */
  heldSec?: number;
  /** Epoch ms when the current unbroken hold/creep at `nextStationId` started. */
  heldSinceMs?: number;
  /** Seconds until arrival at `nextStationId` (`0` when `AT_STATION`). */
  etaNextSec: number;
  /** True when live TripUpdate data backs this trip on a realtime line. */
  realtime: boolean;
  /** Derivation basis for this position snapshot. */
  positionBasis?: TrainPositionBasis;
  /** Always true: BART publishes no VehiclePositions feed, so positions are interpolated. */
  approximate: true;
}

export interface DeriveTrainPositionsOptions {
  /** Include bus-bridge trips (default: false). */
  includeBus?: boolean;
  /** Optionally filter to a single line slug (e.g. "yellow"). */
  lineId?: string;
  /**
   * When true and `overlay.trips` is non-empty (live GTFS-RT data is flowing), omit trips on
   * realtime lines that have no TripUpdate of their own — unless the train is currently at or
   * next to a platform in `overlay.unmatchedStopIds` (e.g. BART's Antioch extension).
   * Non-realtime lines (e.g. Grey / OAK) and empty overlays still use the timetable.
   */
  hideUnconfirmedRealtime?: boolean;
  /** Resolved ETD `"Leaving"` pins (`tripId -> stationId`) for Phase 2 platform holds. */
  etdPinnedStations?: ReadonlyMap<string, StationId>;
  /** First-clear departure observations (`tripId -> { stationId, departedAtMs }`) for Phase 3 launch. */
  observedDepartures?: ReadonlyMap<string, ObservedDeparture>;
  /** Lead offset (seconds) subtracted from `departedAtMs` to recover physical wheel-start (default: 11). */
  departureClearOffsetSec?: number;
}

const MAX_SHAPE_SNAP_ERROR_M = 500;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const STANDARD_DWELL_SEC = 30;
const HUB_DWELL_SEC = 36;
const MAX_DWELL_SPAN_FRAC = 0.25;
const DEFAULT_DEPARTURE_CLEAR_OFFSET_SEC = 11;
const MIN_HEADWAY_METERS = 220;
const MIN_CALIBRATED_SAMPLES = 3;
const FULL_CONFIDENCE_SAMPLES = 20;
const MIN_PADDING_SPAN_FRAC = 0.55;
const MAX_PADDING_PROGRESS = 0.98;

const BUSY_HUB_STATIONS = new Set<StationId>([
  "EMBR",
  "MONT",
  "POWL",
  "CIVC",
  "12TH",
  "19TH",
  "WOAK",
  "MCAR",
]);

const PASSING_HUB_STATIONS = new Set<StationId>(["BAYF", "MCAR", "DALY", "HAYW", "CONC"]);

function clamp01(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x;
}

function bearingDegrees(lat1: number, lng1: number, lat2: number, lng2: number): number {
  if (lat1 === lat2 && lng1 === lng2) {
    return 0;
  }
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dLambda = (lng2 - lng1) * DEG_TO_RAD;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = (Math.atan2(y, x) * RAD_TO_DEG + 360) % 360;
  return Number.isFinite(deg) ? deg : 0;
}

function interpolateAlongShape(
  shape: Array<[number, number, number]>,
  targetDist: number,
  fallbackLatA: number,
  fallbackLngA: number,
  fallbackLatB: number,
  fallbackLngB: number,
): { lat: number; lng: number; bearingDeg: number } {
  if (shape.length < 2) {
    return {
      lat: fallbackLatA,
      lng: fallbackLngA,
      bearingDeg: bearingDegrees(fallbackLatA, fallbackLngA, fallbackLatB, fallbackLngB),
    };
  }
  const first = shape[0]!;
  const last = shape[shape.length - 1]!;
  if (targetDist <= first[2]) {
    const next = shape[1]!;
    return {
      lat: first[0],
      lng: first[1],
      bearingDeg: bearingDegrees(first[0], first[1], next[0], next[1]),
    };
  }
  if (targetDist >= last[2]) {
    const prev = shape[shape.length - 2]!;
    return {
      lat: last[0],
      lng: last[1],
      bearingDeg: bearingDegrees(prev[0], prev[1], last[0], last[1]),
    };
  }

  let lo = 0;
  let hi = shape.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const aDist = shape[mid]![2];
    const bDist = shape[mid + 1]![2];
    if (targetDist < aDist) {
      hi = mid - 1;
    } else if (targetDist > bDist) {
      lo = mid + 1;
    } else {
      const span = bDist - aDist;
      const frac = span > 0 ? (targetDist - aDist) / span : 0;
      const a = shape[mid]!;
      const b = shape[mid + 1]!;
      const lat = a[0] + frac * (b[0] - a[0]);
      const lng = a[1] + frac * (b[1] - a[1]);
      const bearingDeg =
        a[0] !== b[0] || a[1] !== b[1]
          ? bearingDegrees(a[0], a[1], b[0], b[1])
          : bearingDegrees(fallbackLatA, fallbackLngA, fallbackLatB, fallbackLngB);
      return { lat, lng, bearingDeg };
    }
  }

  return {
    lat: fallbackLatA,
    lng: fallbackLngA,
    bearingDeg: bearingDegrees(fallbackLatA, fallbackLngA, fallbackLatB, fallbackLngB),
  };
}

function interpolateSegmentPosition(
  resolved: ResolvedTrip,
  fromStop: ResolvedStop,
  toStop: ResolvedStop,
  progress: number,
  index: TransitIndex,
): { lat: number; lng: number; bearingDeg: number } {
  const fromPlat = index.platformByIndex[fromStop.platformIndex]!;
  const toPlat = index.platformByIndex[toStop.platformIndex]!;

  const projection = getProjectedStopDistances(resolved.trip, index);
  const shapeId = resolveTripShapeId(resolved.trip, index);
  const shape = shapeId ? index.data.shapes[shapeId] : undefined;
  if (projection && shape) {
    const errA = projection.errorsM[fromStop.stopIndex] ?? Infinity;
    const errB = projection.errorsM[toStop.stopIndex] ?? Infinity;
    const distA = projection.dists[fromStop.stopIndex] ?? 0;
    const distB = projection.dists[toStop.stopIndex] ?? 0;

    if (errA <= MAX_SHAPE_SNAP_ERROR_M && errB <= MAX_SHAPE_SNAP_ERROR_M && distA < distB) {
      const targetDist = distA + progress * (distB - distA);
      return interpolateAlongShape(
        shape,
        targetDist,
        fromPlat.lat,
        fromPlat.lng,
        toPlat.lat,
        toPlat.lng,
      );
    }
  }

  return {
    lat: fromPlat.lat + progress * (toPlat.lat - fromPlat.lat),
    lng: fromPlat.lng + progress * (toPlat.lng - fromPlat.lng),
    bearingDeg: bearingDegrees(fromPlat.lat, fromPlat.lng, toPlat.lat, toPlat.lng),
  };
}

function getMotionCurveForStops(
  resolved: ResolvedTrip,
  fromStop: ResolvedStop,
  toStop: ResolvedStop,
  index: TransitIndex,
): SegmentMotionCurve {
  const fromPlat = index.platformByIndex[fromStop.platformIndex]!;
  const toPlat = index.platformByIndex[toStop.platformIndex]!;
  const projection = getProjectedStopDistances(resolved.trip, index);
  const shapeId = resolveTripShapeId(resolved.trip, index);
  let idxA = -1;
  let idxB = -1;
  if (projection && shapeId) {
    const errA = projection.errorsM[fromStop.stopIndex] ?? Infinity;
    const errB = projection.errorsM[toStop.stopIndex] ?? Infinity;
    const distA = projection.dists[fromStop.stopIndex] ?? 0;
    const distB = projection.dists[toStop.stopIndex] ?? 0;
    if (errA <= MAX_SHAPE_SNAP_ERROR_M && errB <= MAX_SHAPE_SNAP_ERROR_M && distA < distB) {
      idxA = projection.indices[fromStop.stopIndex] ?? -1;
      idxB = projection.indices[toStop.stopIndex] ?? -1;
    }
  }
  return getSegmentMotionCurve(
    index,
    shapeId,
    fromStop.stationId,
    toStop.stationId,
    idxA,
    idxB,
    fromPlat.lat,
    fromPlat.lng,
    toPlat.lat,
    toPlat.lng,
    resolved.route.lineId,
  );
}

function getCalibratedSegmentProfile(
  index: TransitIndex,
  fromStationId: StationId,
  toStationId: StationId,
): SegmentProfile | undefined {
  const profile = index.data.segmentProfiles?.segments[`${fromStationId}->${toStationId}`];
  return profile && profile.samples >= MIN_CALIBRATED_SAMPLES ? profile : undefined;
}

function buildCalibratedMotion(
  baseMotion: SegmentMotionCurve,
  profile: SegmentProfile,
): SegmentMotionCurve {
  if (
    profile.source !== "gps-calibrated" ||
    baseMotion.totalTimeSec <= 0 ||
    baseMotion.lengthM <= 0
  ) {
    return baseMotion;
  }
  const n = profile.curve.length - 1;
  const speedsMps = profile.curve.map((_, k) => {
    if (k === 0 || k === n) return 0;
    const dsNorm = profile.curve[k + 1]! - profile.curve[k - 1]!;
    return Math.max(0, (dsNorm * (n / 2) * baseMotion.lengthM) / baseMotion.totalTimeSec);
  });
  return { ...baseMotion, curve: profile.curve, speedsMps };
}

interface DerivedSingleResult {
  pos: TrainPosition;
  segmentLengthM?: number;
  fromDepSec?: number;
  isTerminalApproach?: boolean;
  resolved: ResolvedTrip;
  fromStop?: ResolvedStop;
  toStop?: ResolvedStop;
}

function deriveSingleTripPosition(
  resolved: ResolvedTrip,
  clock: ServiceClock,
  clockEpochMs: number,
  overlay: RealtimeOverlay,
  index: TransitIndex,
  unmatchedStopIds: ReadonlySet<string>,
  options?: Pick<
    DeriveTrainPositionsOptions,
    | "hideUnconfirmedRealtime"
    | "etdPinnedStations"
    | "observedDepartures"
    | "departureClearOffsetSec"
  >,
): DerivedSingleResult | null {
  if (resolved.canceled) return null;
  const stops = resolved.stops.filter((s) => !s.skipped);
  if (stops.length < 2) return null;

  const { timeSec, serviceDate } = clock;
  const first = stops[0]!;
  if (timeSec < first.arrivalSec) {
    return null;
  }

  const tripId = resolved.trip.id;
  const isRealtime = resolved.realtime && resolved.route.realtime;
  const hideUnconfirmedRealtime = Boolean(options?.hideUnconfirmedRealtime);
  const pinnedStation = options?.etdPinnedStations?.get(tripId);
  const obsDep = options?.observedDepartures?.get(tripId);
  const offsetSec = options?.departureClearOffsetSec ?? DEFAULT_DEPARTURE_CLEAR_OFFSET_SEC;

  const rawUpdate = overlay.trips[tripId];
  const update =
    rawUpdate && (rawUpdate.serviceDate === undefined || rawUpdate.serviceDate === serviceDate)
      ? rawUpdate
      : undefined;
  const firstRemainingStopIndex = findEarliestLiveStopIndex(
    resolved.trip,
    index,
    update?.stopTimeUpdates,
  );
  const firstRemainingStopPos =
    firstRemainingStopIndex !== undefined
      ? stops.findIndex((s) => s.stopIndex === firstRemainingStopIndex)
      : -1;

  const effArr = stops.map((s) => s.arrivalSec);
  const effDep = stops.map((s) => s.departureSec);
  const obsClearedStops = new Array<boolean>(stops.length).fill(false);

  for (let i = 0; i < stops.length - 1; i++) {
    const stop = stops[i]!;
    const next = stops[i + 1]!;
    // Station-tier / calibrated dwell fallback on non-terminal rail stops when GTFS publishes arrival === departure
    if (
      i > 0 &&
      resolved.route.kind === "rail" &&
      stop.arrivalSec === stop.departureSec &&
      next.stationId !== stop.stationId
    ) {
      const nextSpan = Math.max(0, effArr[i + 1]! - effArr[i]!);
      const calibrated = getCalibratedSegmentProfile(index, stop.stationId, next.stationId);
      const baseDwell =
        calibrated?.originDwellSec !== undefined
          ? calibrated.originDwellSec
          : BUSY_HUB_STATIONS.has(stop.stationId)
            ? HUB_DWELL_SEC
            : STANDARD_DWELL_SEC;
      const modeledDwell = Math.min(baseDwell, Math.floor(nextSpan * MAX_DWELL_SPAN_FRAC));
      effDep[i] = effArr[i]! + modeledDwell;
    }

    // Phase 3: anchor departure to observed physical pull-out once stop[i] cleared (or arrived)
    if (obsDep && obsDep.stationId === stop.stationId && next.stationId !== stop.stationId) {
      const observedDepSec =
        timeSec - (clockEpochMs - (obsDep.departedAtMs - offsetSec * 1000)) / 1000;
      const alreadyPassedInRt = firstRemainingStopPos > i;
      if (alreadyPassedInRt || observedDepSec >= effArr[i]!) {
        obsClearedStops[i] = true;
        if (effArr[i]! > observedDepSec) {
          effArr[i] = observedDepSec;
        }
        effDep[i] = observedDepSec;
        const schedSpan = Math.max(60, next.scheduledArrivalSec - stop.scheduledDepartureSec);
        const minSpan = Math.min(30, schedSpan * 0.25);
        if (effArr[i + 1]! - effDep[i]! < minSpan && timeSec < effDep[i]! + schedSpan) {
          const nextDwell = Math.max(0, effDep[i + 1]! - effArr[i + 1]!);
          effArr[i + 1] = effDep[i]! + schedSpan;
          effDep[i + 1] = Math.max(effDep[i + 1]!, effArr[i + 1]! + nextDwell);
          // Cascade forward monotonically across downstream stops so stale ETAs cannot invert time.
          for (let k = i + 2; k < stops.length; k++) {
            const hopSpan = Math.max(
              0,
              stops[k]!.scheduledArrivalSec - stops[k - 1]!.scheduledDepartureSec,
            );
            const minArr = effDep[k - 1]! + hopSpan;
            if (effArr[k]! < minArr) {
              const dwellK = Math.max(0, effDep[k]! - effArr[k]!);
              effArr[k] = minArr;
              effDep[k] = Math.max(effDep[k]!, minArr + dwellK);
            } else {
              break;
            }
          }
        }
      }
    }
  }

  // Check station dwells and Phase 2 berth pins (never firing while still approaching stop[i])
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i]!;
    const next = stops[i + 1];
    const inSingleStopDwell = timeSec >= effArr[i]! && timeSec <= effDep[i]!;
    const inConsecutiveSameStationDwell =
      next !== undefined &&
      next.stationId === stop.stationId &&
      timeSec >= effArr[i]! &&
      timeSec <= effDep[i + 1]!;
    const leaveIdx = inConsecutiveSameStationDwell ? i + 1 : i;
    const leavingStop = stops[leaveIdx]!;

    const obsClearedHere = obsClearedStops[leaveIdx] === true;
    const isNonTerminal = leaveIdx < stops.length - 1;
    const pinnedByEtd =
      isNonTerminal && !obsClearedHere && pinnedStation === stop.stationId && timeSec >= effArr[i]!;
    const pinnedByRt =
      isNonTerminal &&
      !obsClearedHere &&
      timeSec > effDep[leaveIdx]! &&
      (stop.stopIndex === firstRemainingStopIndex ||
        (inConsecutiveSameStationDwell && next!.stopIndex === firstRemainingStopIndex));

    if (inSingleStopDwell || inConsecutiveSameStationDwell || pinnedByEtd || pinnedByRt) {
      const touchesUnmatched = unmatchedStopIds.has(stop.platformStopId);
      if (
        hideUnconfirmedRealtime &&
        resolved.route.realtime &&
        !resolved.realtime &&
        !touchesUnmatched
      ) {
        return null;
      }
      const plat = index.platformByIndex[stop.platformIndex]!;
      let prevStation = stop.stationId;
      let refFrom = plat;
      let refTo = plat;

      // Orient bearing toward the next distinct station (or from previous distinct at terminal)
      let lookAhead: ResolvedStop | undefined;
      for (let k = i + 1; k < stops.length; k++) {
        if (stops[k]!.stationId !== stop.stationId) {
          lookAhead = stops[k];
          break;
        }
      }
      if (lookAhead) {
        refTo = index.platformByIndex[lookAhead.platformIndex]!;
      } else {
        for (let k = i - 1; k >= 0; k--) {
          if (stops[k]!.stationId !== stop.stationId) {
            prevStation = stops[k]!.stationId;
            refFrom = index.platformByIndex[stops[k]!.platformIndex]!;
            break;
          }
        }
      }

      const bearingDeg = bearingDegrees(refFrom.lat, refFrom.lng, refTo.lat, refTo.lng);
      const realtimeBackbone = isRealtime && !touchesUnmatched;
      const stopCalibrated =
        next !== undefined && next.stationId !== stop.stationId
          ? getCalibratedSegmentProfile(index, stop.stationId, next.stationId)
          : undefined;
      const positionBasis: TrainPositionBasis = pinnedByEtd
        ? "etd-pinned"
        : !realtimeBackbone
          ? "scheduled"
          : stopCalibrated
            ? "rt-calibrated"
            : "rt-physics";
      return {
        pos: {
          tripId,
          routeId: resolved.route.routeId,
          lineId: resolved.route.lineId,
          headsign: resolved.destinationName,
          // BART GTFS tags northbound MLBR->SFIA route-2 shuttles with trip.directionId === 1.
          directionId: resolved.route.directionId,
          lat: plat.lat,
          lng: plat.lng,
          bearingDeg,
          status: "AT_STATION",
          previousStationId: i === stops.length - 1 ? prevStation : stop.stationId,
          nextStationId: stop.stationId,
          nextPlatformStopId: stop.platformStopId,
          nextPlatformCode: stop.platformCode,
          progress: 0,
          speedMps: 0,
          computedAtMs: clockEpochMs,
          delaySec:
            pinnedByEtd || pinnedByRt
              ? Math.max(
                  stop.arrivalDelaySec,
                  leavingStop.departureDelaySec,
                  Math.round(timeSec - leavingStop.scheduledDepartureSec),
                )
              : Math.max(stop.arrivalDelaySec, leavingStop.departureDelaySec),
          etaNextSec: 0,
          realtime: realtimeBackbone,
          positionBasis,
          approximate: true,
        },
        resolved,
      };
    }
  }

  // Otherwise train is in transit between stops i and i+1
  for (let i = 0; i < stops.length - 1; i++) {
    const fromStop = stops[i]!;
    const toStop = stops[i + 1]!;
    const depSec = effDep[i]!;
    const arrSec = effArr[i + 1]!;
    if (timeSec > depSec && timeSec < arrSec) {
      const touchesUnmatched =
        unmatchedStopIds.has(fromStop.platformStopId) ||
        unmatchedStopIds.has(toStop.platformStopId);
      if (
        hideUnconfirmedRealtime &&
        resolved.route.realtime &&
        !resolved.realtime &&
        !touchesUnmatched
      ) {
        return null;
      }
      const span = arrSec - depSec;
      const calibrated = getCalibratedSegmentProfile(index, fromStop.stationId, toStop.stationId);
      const baseMotion = getMotionCurveForStops(resolved, fromStop, toStop, index);
      const motion = calibrated ? buildCalibratedMotion(baseMotion, calibrated) : baseMotion;

      let effectiveSpan = span;
      let paddingCompensated = false;
      const scheduledSegmentSpan = Math.max(
        1,
        toStop.scheduledArrivalSec - fromStop.scheduledDepartureSec,
      );
      const hasMidSegmentDelay = span > scheduledSegmentSpan + 30;
      if (calibrated && !hasMidSegmentDelay && span > 0 && calibrated.medianRunSec < span) {
        const confidence = Math.min(1, calibrated.samples / FULL_CONFIDENCE_SAMPLES);
        const lerped = span + confidence * (calibrated.medianRunSec - span);
        effectiveSpan = Math.max(span * MIN_PADDING_SPAN_FRAC, Math.min(span, lerped));
        if (effectiveSpan < span) {
          paddingCompensated = true;
        }
      }

      const timeFrac = effectiveSpan > 0 ? clamp01((timeSec - depSec) / effectiveSpan) : 0;
      const evaluated = evaluateMotionCurve(motion, timeFrac, effectiveSpan);
      const progress = paddingCompensated
        ? Math.min(MAX_PADDING_PROGRESS, evaluated.progress)
        : evaluated.progress;
      const speedMps =
        paddingCompensated && evaluated.progress >= MAX_PADDING_PROGRESS ? 0 : evaluated.speedMps;
      const { lat, lng, bearingDeg } = interpolateSegmentPosition(
        resolved,
        fromStop,
        toStop,
        progress,
        index,
      );
      const realtimeBackbone = isRealtime && !touchesUnmatched;
      const positionBasis: TrainPositionBasis = !realtimeBackbone
        ? "scheduled"
        : calibrated
          ? "rt-calibrated"
          : "rt-physics";
      return {
        pos: {
          tripId,
          routeId: resolved.route.routeId,
          lineId: resolved.route.lineId,
          headsign: resolved.destinationName,
          // BART GTFS tags northbound MLBR->SFIA route-2 shuttles with trip.directionId === 1.
          directionId: resolved.route.directionId,
          lat,
          lng,
          bearingDeg,
          status: "IN_TRANSIT",
          previousStationId: fromStop.stationId,
          nextStationId: toStop.stationId,
          nextPlatformStopId: toStop.platformStopId,
          nextPlatformCode: toStop.platformCode,
          progress,
          speedMps,
          computedAtMs: clockEpochMs,
          delaySec: Math.max(
            toStop.arrivalDelaySec,
            Math.round(arrSec - toStop.scheduledArrivalSec),
          ),
          etaNextSec: Math.max(0, arrSec - timeSec),
          realtime: realtimeBackbone,
          positionBasis,
          approximate: true,
        },
        segmentLengthM: motion.lengthM,
        fromDepSec: depSec,
        isTerminalApproach: i + 1 === stops.length - 1,
        resolved,
        fromStop,
        toStop,
      };
    }
  }

  return null;
}

function applyNonOvertakingClamp(entries: DerivedSingleResult[], index: TransitIndex): void {
  const groups = new Map<string, DerivedSingleResult[]>();
  for (const entry of entries) {
    const { pos } = entry;
    if (
      pos.status !== "IN_TRANSIT" ||
      entry.resolved.route.kind !== "rail" ||
      entry.isTerminalApproach ||
      PASSING_HUB_STATIONS.has(pos.nextStationId) ||
      !entry.fromStop ||
      !entry.toStop
    ) {
      continue;
    }
    const key = `${pos.previousStationId}->${pos.nextStationId}`;
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Physical order on the track is earliest departure from previousStationId first (leader -> follower)
    group.sort(
      (a, b) =>
        (a.fromDepSec ?? 0) - (b.fromDepSec ?? 0) ||
        b.pos.progress - a.pos.progress ||
        (a.pos.tripId < b.pos.tripId ? -1 : 1),
    );
    for (let i = 1; i < group.length; i++) {
      const leader = group[i - 1]!;
      const follower = group[i]!;
      const segLen = Math.max(1, follower.segmentLengthM ?? 1);
      const minGapFrac = Math.min(0.95, MIN_HEADWAY_METERS / segLen);
      const maxProgress = Math.max(0, leader.pos.progress - minGapFrac);
      if (follower.pos.progress > maxProgress) {
        follower.pos.progress = maxProgress;
        const { lat, lng, bearingDeg } = interpolateSegmentPosition(
          follower.resolved,
          follower.fromStop!,
          follower.toStop!,
          maxProgress,
          index,
        );
        follower.pos.lat = lat;
        follower.pos.lng = lng;
        follower.pos.bearingDeg = bearingDeg;
        follower.pos.speedMps = Math.min(follower.pos.speedMps ?? 0, leader.pos.speedMps ?? 0);
        follower.pos.etaNextSec = Math.max(follower.pos.etaNextSec, leader.pos.etaNextSec + 20);
      }
    }
  }
}

/**
 * Derive approximate positions for all trains active at `now` from
 * `(staticData, overlay, now)`.
 */
export function deriveTrainPositions(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  now: Date | ServiceClock,
  options?: DeriveTrainPositionsOptions,
): TrainPosition[] {
  const clock = toServiceClock(now);
  const clockEpochMs = now instanceof Date ? now.getTime() : serviceClockToEpochSec(clock) * 1000;
  const index = getTransitIndex(data);
  const includeBus = options?.includeBus ?? false;
  const lineFilter = options?.lineId?.toLowerCase();
  const shouldHideUnconfirmed =
    Boolean(options?.hideUnconfirmedRealtime) && Object.keys(overlay.trips).length > 0;

  const staticTrips = getActiveResolvedTrips(index, overlay, clock.serviceDate, {
    includeBus,
  });
  const unscheduledTrips = resolveUnscheduledTrips(index, overlay, clock);
  const activeTrips = unscheduledTrips.length > 0 ? [...staticTrips, ...unscheduledTrips] : staticTrips;

  const unmatched = new Set(overlay.unmatchedStopIds);
  const derived: DerivedSingleResult[] = [];
  for (const resolved of activeTrips) {
    if (lineFilter && resolved.route.lineId !== lineFilter) {
      continue;
    }
    const item = deriveSingleTripPosition(
      resolved,
      clock,
      clockEpochMs,
      overlay,
      index,
      unmatched,
      {
        hideUnconfirmedRealtime: shouldHideUnconfirmed,
        etdPinnedStations: options?.etdPinnedStations,
        observedDepartures: options?.observedDepartures,
        departureClearOffsetSec: options?.departureClearOffsetSec,
      },
    );
    if (item) {
      derived.push(item);
    }
  }

  applyNonOvertakingClamp(derived, index);

  const positions = derived.map((d) => d.pos);
  positions.sort((a, b) => (a.tripId < b.tripId ? -1 : a.tripId > b.tripId ? 1 : 0));
  return positions;
}

export interface UpcomingStop {
  stopIndex: number;
  stationId: string;
  platformStopId: string;
  platformCode: string;
  scheduledArrivalSec: number;
  arrivalSec: number;
  delaySec: number;
  skipped: boolean;
}

function resolveTripForClock(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  tripId: string,
  now: Date | ServiceClock,
) {
  const clock = toServiceClock(now);
  const index = getTransitIndex(data);
  const trip = index.tripById.get(tripId);
  if (!trip) {
    const synthetic = resolveUnscheduledTrip(tripId, index, overlay, clock);
    return synthetic ? { clock, index, resolved: synthetic } : null;
  }

  const calendar = data.timetable.services[trip.serviceId];
  if (!calendar || !isServiceActiveOnDate(calendar, clock.serviceDate)) {
    return null;
  }

  return {
    clock,
    index,
    resolved: resolveTripSchedule(trip, index, overlay, clock.serviceDate),
  };
}

/** Derive the approximate position of a single train `tripId` at `now`, or `null` if inactive. */
export function deriveTrainPosition(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  tripId: string,
  now: Date | ServiceClock,
  options?: Pick<
    DeriveTrainPositionsOptions,
    "etdPinnedStations" | "observedDepartures" | "departureClearOffsetSec"
  >,
): TrainPosition | null {
  const ctx = resolveTripForClock(data, overlay, tripId, now);
  if (!ctx) return null;
  const clockEpochMs =
    now instanceof Date ? now.getTime() : serviceClockToEpochSec(ctx.clock) * 1000;
  return (
    deriveSingleTripPosition(
      ctx.resolved,
      ctx.clock,
      clockEpochMs,
      overlay,
      ctx.index,
      new Set(overlay.unmatchedStopIds),
      options,
    )?.pos ?? null
  );
}

/** Derive remaining scheduled/live stops for an active train `tripId` at `now`, or `null` if inactive/canceled. */
export function deriveUpcomingStops(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  tripId: string,
  now: Date | ServiceClock,
): UpcomingStop[] | null {
  const ctx = resolveTripForClock(data, overlay, tripId, now);
  if (!ctx || ctx.resolved.canceled) return null;

  const nonSkipped = ctx.resolved.stops.filter((s) => !s.skipped);
  if (nonSkipped.length === 0) return null;

  const firstStop = nonSkipped[0]!;
  const lastStop = nonSkipped[nonSkipped.length - 1]!;
  const { timeSec } = ctx.clock;
  if (timeSec < firstStop.arrivalSec || timeSec > lastStop.arrivalSec) {
    return null;
  }

  const upcoming: UpcomingStop[] = [];
  for (const stop of ctx.resolved.stops) {
    const compareSec = stop.skipped ? stop.scheduledArrivalSec : stop.arrivalSec;
    if (compareSec < timeSec) continue;
    upcoming.push({
      stopIndex: stop.stopIndex,
      stationId: stop.stationId,
      platformStopId: stop.platformStopId,
      platformCode: stop.platformCode,
      scheduledArrivalSec: stop.scheduledArrivalSec,
      arrivalSec: stop.arrivalSec,
      delaySec: stop.arrivalDelaySec,
      skipped: stop.skipped,
    });
  }
  return upcoming;
}
