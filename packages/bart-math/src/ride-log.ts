import type { Line, Station, StationId } from "@tidebound/bart-data";

import type { ActiveTripSession } from "./active-trip";
import { calculateFare, type FareCategoryKey } from "./fares";
import { getProjectedStopDistances, getTransitIndex, resolveTripShapeId } from "./index-data";
import type { TripLeg } from "./planner";
import type { SyncItinerary } from "./sync-types";
import type { RiderLegStatus } from "./sync-progress";
import type { BartStaticData } from "./types";

export const MAX_SHAPE_SNAP_ERROR_M = 500;
export const ON_TIME_TOLERANCE_SEC = 180;

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;

export type RideCompletionKind = "arrived" | "likely-arrived" | "ended-early";

export interface RideLogLeg {
  lineId: string;
  routeId: string;
  tripId: string;
  headsign: string;
  originStationId: StationId;
  destinationStationId: StationId;
  scheduledDepartureSec: number;
  actualDepartureSec: number;
  scheduledArrivalSec: number;
  actualArrivalSec: number;
  departureDelaySec: number;
  arrivalDelaySec: number;
  stopCount: number;
  intermediateStationIds: StationId[];
  distanceM: number;
}

export interface RideLogEntry {
  id: string;
  version: 1;
  mode: "solo" | "sync";
  /** Group size when `mode === "sync"` (count only — zero rider names, codes, or PII). */
  syncRiderCount?: number;
  serviceDate: string;
  startedAtMs: number;
  completedAtMs: number;
  originStationId: StationId;
  destinationStationId: StationId;
  legs: RideLogLeg[];
  totalDistanceM: number;
  totalDurationSec: number;
  /** Final arrival delay vs initial itinerary's scheduled arrival (seconds). */
  totalDelaySec: number;
  transferCount: number;
  fareCents: number;
  fareCategory: FareCategoryKey;
  completionKind: RideCompletionKind;
  source: "web-manual" | "mobile-gps";
}

export interface BuildSoloRideReceiptParams {
  session: ActiveTripSession;
  completionKind: RideCompletionKind;
  completedAtMs: number;
  id?: string;
  source?: "web-manual" | "mobile-gps";
}

export interface SyncRideSessionLike {
  code: string;
  createdAtMs: number;
  itinerary: SyncItinerary | null;
  riders: ReadonlyArray<{
    id: string;
    joinedAtMs?: number;
    progress?: RiderLegStatus;
  }>;
}

export interface BuildSyncRideReceiptParams {
  session: SyncRideSessionLike;
  riderId: string;
  fareCategory?: FareCategoryKey;
  completedAtMs: number;
  source?: "web-manual" | "mobile-gps";
}

export interface LineLogbookStats {
  lineId: string;
  lineName: string;
  ridden: boolean;
  legCount: number;
  distanceM: number;
  visitedStationIds: StationId[];
  visitedStationCount: number;
  totalLineStations: number;
}

export interface LogbookCorridorStat {
  originStationId: StationId;
  destinationStationId: StationId;
  count: number;
}

export interface LogbookStats {
  rideCount: number;
  totalDistanceM: number;
  totalDurationSec: number;
  totalFareCents: number;
  onTimeCount: number;
  /** Fraction in `[0, 1]` of rides with `totalDelaySec <= 180` (`0` when empty). */
  onTimeRate: number;
  longestRide: RideLogEntry | null;
  topCorridor: LogbookCorridorStat | null;
  visitedStationIds: StationId[];
  stoppedStationIds: StationId[];
  visitedCount: number;
  stoppedCount: number;
  totalStations: number;
  riddenLineIds: string[];
  totalRailLines: number;
  distanceByLineM: Record<string, number>;
  lineStats: LineLogbookStats[];
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/** Project `(lat, lng)` onto a polyline segment `[segIdx, segIdx+1]` and return continuous index `u = segIdx + t`. */
function projectOntoAdjacentSegments(
  shape: ReadonlyArray<[number, number, number]>,
  centerIdx: number,
  lat: number,
  lng: number,
): number {
  const cosLat = Math.cos(lat * DEG_TO_RAD);
  let bestU = centerIdx;
  let bestD2 = Infinity;

  const startSeg = Math.max(0, centerIdx - 1);
  const endSeg = Math.min(shape.length - 2, centerIdx);
  for (let s = startSeg; s <= endSeg; s++) {
    const a = shape[s]!;
    const b = shape[s + 1]!;
    const abx = (b[1] - a[1]) * cosLat;
    const aby = b[0] - a[0];
    const apx = (lng - a[1]) * cosLat;
    const apy = lat - a[0];
    const ab2 = abx * abx + aby * aby;
    const t = ab2 > 0 ? Math.max(0, Math.min(1, (apx * abx + apy * aby) / ab2)) : 0;
    const px = a[1] + t * (b[1] - a[1]);
    const py = a[0] + t * (b[0] - a[0]);
    const dx = (px - lng) * cosLat;
    const dy = py - lat;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestU = s + t;
    }
  }
  return bestU;
}

function pointOnShape(
  shape: ReadonlyArray<[number, number, number]>,
  u: number,
): [number, number] {
  const clamped = Math.max(0, Math.min(shape.length - 1, u));
  const idx = Math.min(shape.length - 2, Math.floor(clamped));
  const t = clamped - idx;
  const a = shape[idx]!;
  const b = shape[idx + 1]!;
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

/**
 * Compute physical along-track leg distance in meters.
 *
 * BART's `shape_dist_traveled` values are NOT meters or miles, so this projects
 * the leg endpoints onto the GTFS polyline within `MAX_SHAPE_SNAP_ERROR_M` (500 m)
 * and sums geodesic Haversine distances point-by-point with interpolated sub-segments,
 * falling back to consecutive platform-coordinate Haversine for bus bridges or
 * missing/out-of-shape legs.
 */
export function computeLegDistanceMeters(
  data: BartStaticData,
  leg: Pick<TripLeg, "tripId" | "originStopIndex" | "destinationStopIndex"> &
    Partial<Pick<TripLeg, "originStationId" | "destinationStationId">>,
): number {
  const index = getTransitIndex(data);
  const trip = index.tripById.get(leg.tripId);
  if (!trip) {
    if (leg.originStationId && leg.destinationStationId && leg.originStationId !== leg.destinationStationId) {
      const a = index.stationById.get(leg.originStationId);
      const b = index.stationById.get(leg.destinationStationId);
      if (a && b) return Math.round(haversineMeters(a.lat, a.lng, b.lat, b.lng));
    }
    return 0;
  }

  const fromIdx = Math.max(0, Math.min(leg.originStopIndex, trip.stopTimes.length - 1));
  const toIdx = Math.max(0, Math.min(leg.destinationStopIndex, trip.stopTimes.length - 1));
  if (toIdx <= fromIdx) {
    return 0;
  }

  const shapeId = resolveTripShapeId(trip, index);
  const proj = shapeId ? getProjectedStopDistances(trip, index) : null;
  const shape = shapeId ? data.shapes[shapeId] : undefined;

  if (
    shape &&
    shape.length >= 2 &&
    proj &&
    proj.errorsM[fromIdx]! <= MAX_SHAPE_SNAP_ERROR_M &&
    proj.errorsM[toIdx]! <= MAX_SHAPE_SNAP_ERROR_M &&
    proj.dists[fromIdx]! < proj.dists[toIdx]!
  ) {
    const platA = index.platformByIndex[trip.stopTimes[fromIdx]![0]]!;
    const platB = index.platformByIndex[trip.stopTimes[toIdx]![0]]!;
    const uA = projectOntoAdjacentSegments(shape, proj.indices[fromIdx]!, platA.lat, platA.lng);
    const uB = projectOntoAdjacentSegments(shape, proj.indices[toIdx]!, platB.lat, platB.lng);

    if (uB > uA) {
      const pA = pointOnShape(shape, uA);
      const pB = pointOnShape(shape, uB);
      const firstVertex = Math.ceil(uA);
      const lastVertex = Math.floor(uB);

      if (firstVertex > lastVertex) {
        return Math.round(haversineMeters(pA[0], pA[1], pB[0], pB[1]));
      }

      let totalM = 0;
      if (uA < firstVertex) {
        const vFirst = shape[firstVertex]!;
        totalM += haversineMeters(pA[0], pA[1], vFirst[0], vFirst[1]);
      }
      for (let i = firstVertex; i < lastVertex; i++) {
        const cur = shape[i]!;
        const next = shape[i + 1]!;
        totalM += haversineMeters(cur[0], cur[1], next[0], next[1]);
      }
      if (uB > lastVertex) {
        const vLast = shape[lastVertex]!;
        totalM += haversineMeters(vLast[0], vLast[1], pB[0], pB[1]);
      }
      return Math.round(totalM);
    }
  }

  // Fallback: consecutive platform-coordinate Haversine sum along the stop slice
  let fallbackM = 0;
  for (let k = fromIdx; k < toIdx; k++) {
    const p1 = index.platformByIndex[trip.stopTimes[k]![0]]!;
    const p2 = index.platformByIndex[trip.stopTimes[k + 1]![0]]!;
    fallbackM += haversineMeters(p1.lat, p1.lng, p2.lat, p2.lng);
  }
  return Math.round(fallbackM);
}

/** Return unique station IDs strictly between `originStopIndex` and `destinationStopIndex` in travel order. */
export function extractIntermediateStationIds(
  data: BartStaticData,
  leg: Pick<
    TripLeg,
    "tripId" | "originStopIndex" | "destinationStopIndex" | "originStationId" | "destinationStationId"
  >,
): StationId[] {
  const index = getTransitIndex(data);
  const trip = index.tripById.get(leg.tripId);
  if (!trip) return [];
  const fromIdx = Math.max(0, leg.originStopIndex);
  const toIdx = Math.min(trip.stopTimes.length - 1, leg.destinationStopIndex);
  const seen = new Set<StationId>([leg.originStationId, leg.destinationStationId]);
  const intermediates: StationId[] = [];
  for (let k = fromIdx + 1; k < toIdx; k++) {
    const stationId = index.platformByIndex[trip.stopTimes[k]![0]]?.stationId;
    if (stationId && !seen.has(stationId)) {
      seen.add(stationId);
      intermediates.push(stationId);
    }
  }
  return intermediates;
}

/** Snapshot a `TripLeg` into a self-contained `RideLogLeg` with distance and passed-through stops. */
export function buildRideLogLeg(
  data: BartStaticData,
  leg: TripLeg,
  opts?: { actualDepartureSec?: number; actualArrivalSec?: number },
): RideLogLeg {
  const actualDepartureSec = opts?.actualDepartureSec ?? leg.departureSec;
  const actualArrivalSec = opts?.actualArrivalSec ?? leg.arrivalSec;
  return {
    lineId: leg.lineId,
    routeId: leg.routeId,
    tripId: leg.tripId,
    headsign: leg.headsign,
    originStationId: leg.originStationId,
    destinationStationId: leg.destinationStationId,
    scheduledDepartureSec: leg.scheduledDepartureSec,
    actualDepartureSec,
    scheduledArrivalSec: leg.scheduledArrivalSec,
    actualArrivalSec,
    departureDelaySec: actualDepartureSec - leg.scheduledDepartureSec,
    arrivalDelaySec: actualArrivalSec - leg.scheduledArrivalSec,
    stopCount: leg.stopCount,
    intermediateStationIds: extractIntermediateStationIds(data, leg),
    distanceM: computeLegDistanceMeters(data, leg),
  };
}

function safeGateFareCents(
  data: BartStaticData,
  origin: StationId,
  destination: StationId,
  fareCategory: FareCategoryKey,
): number {
  if (origin === destination) return 0;
  try {
    return calculateFare(data.fares, origin, destination, fareCategory).cents;
  } catch {
    return 0;
  }
}

/**
 * Build a local `RideLogEntry` from an `ActiveTripSession`.
 * Returns `null` if zero legs were ridden (unstarted trip).
 */
export function buildSoloRideReceipt(
  data: BartStaticData,
  params: BuildSoloRideReceiptParams,
): RideLogEntry | null {
  const { session, completionKind, completedAtMs } = params;
  const legs: RideLogLeg[] = [...session.completedLegs];

  const activeLeg = session.itinerary.legs[session.activeLegIndex];
  const isRidingActiveLeg =
    session.progress === "BOARDED" ||
    session.progress === "ARRIVAL_PROMPT" ||
    session.progress === "MISSED_STOP";
  if (activeLeg && isRidingActiveLeg) {
    const alreadySnapshotted = legs.some(
      (l) =>
        l.tripId === activeLeg.tripId &&
        l.originStationId === activeLeg.originStationId &&
        l.destinationStationId === activeLeg.destinationStationId,
    );
    if (!alreadySnapshotted) {
      legs.push(buildRideLogLeg(data, activeLeg));
    }
  }

  if (legs.length === 0) {
    return null;
  }

  const firstLeg = legs[0]!;
  const lastLeg = legs[legs.length - 1]!;
  const originStationId = firstLeg.originStationId;
  const destinationStationId = lastLeg.destinationStationId;
  const totalDistanceM = legs.reduce((sum, l) => sum + l.distanceM, 0);
  const totalDurationSec = Math.max(0, lastLeg.actualArrivalSec - firstLeg.actualDepartureSec);
  const reachedPlannedDest = destinationStationId === session.destinationStationId;
  const baselineScheduledArr =
    reachedPlannedDest && session.initialScheduledArrivalSec !== undefined
      ? session.initialScheduledArrivalSec
      : lastLeg.scheduledArrivalSec;
  const totalDelaySec = lastLeg.actualArrivalSec - baselineScheduledArr;

  return {
    id: params.id ?? `solo:${session.id}`,
    version: 1,
    mode: "solo",
    serviceDate: session.serviceDate,
    startedAtMs: session.startedAtMs,
    completedAtMs,
    originStationId,
    destinationStationId,
    legs,
    totalDistanceM,
    totalDurationSec,
    totalDelaySec,
    transferCount: Math.max(0, legs.length - 1),
    fareCents: safeGateFareCents(data, originStationId, destinationStationId, session.fareCategory),
    fareCategory: session.fareCategory,
    completionKind,
    source: params.source ?? "web-manual",
  };
}

/**
 * Build a deterministic, PII-free local `RideLogEntry` for one rider from a completed Train Sync session.
 * Skips stationary 0-leg riders (`returns null`).
 */
export function buildSyncRideReceipt(
  data: BartStaticData,
  params: BuildSyncRideReceiptParams,
): RideLogEntry | null {
  const { session, riderId, completedAtMs } = params;
  const itinerary = session.itinerary;
  if (!itinerary) return null;

  const riderPlan = itinerary.riders.find((r) => r.riderId === riderId);
  if (!riderPlan || riderPlan.legs.length === 0) {
    return null;
  }
  const riddenTripLegs = riderPlan.legs.filter(
    (leg) => leg.stopCount > 0 && leg.originStationId !== leg.destinationStationId,
  );
  if (riddenTripLegs.length === 0) {
    return null;
  }

  const riderMeta = session.riders.find((r) => r.id === riderId);
  const fareCategory = params.fareCategory ?? itinerary.request.fareCategory ?? "clipper";
  const legs = riddenTripLegs.map((leg) => buildRideLogLeg(data, leg));
  const firstLeg = legs[0]!;
  const lastLeg = legs[legs.length - 1]!;
  const originStationId = firstLeg.originStationId;
  const destinationStationId = lastLeg.destinationStationId;
  const totalDistanceM = legs.reduce((sum, l) => sum + l.distanceM, 0);
  const totalDurationSec = Math.max(0, lastLeg.actualArrivalSec - firstLeg.actualDepartureSec);
  const totalDelaySec = lastLeg.arrivalDelaySec;
  const completionKind: RideCompletionKind =
    riderMeta?.progress === "LIKELY_ARRIVED" ? "likely-arrived" : "arrived";

  return {
    id: `sync:${session.code}:${itinerary.serviceDate}:${riderId}`,
    version: 1,
    mode: "sync",
    syncRiderCount: session.riders.length,
    serviceDate: itinerary.serviceDate,
    startedAtMs: riderMeta?.joinedAtMs ?? session.createdAtMs,
    completedAtMs,
    originStationId,
    destinationStationId,
    legs,
    totalDistanceM,
    totalDurationSec,
    totalDelaySec,
    transferCount: Math.max(0, legs.length - 1),
    fareCents: safeGateFareCents(data, originStationId, destinationStationId, fareCategory),
    fareCategory,
    completionKind,
    source: params.source ?? "web-manual",
  };
}

/**
 * Aggregate lifetime totals, on-time rate (<= 180 s), passing-through station completion,
 * and dynamic rail-line progress over a local Ride Logbook.
 */
export function computeLogbookStats(
  data: { readonly stations: readonly Station[]; readonly lines: readonly Line[] },
  entries: readonly RideLogEntry[],
): LogbookStats {
  const stationIds = new Set(data.stations.map((s) => s.id));
  const railLines = data.lines.filter((l) => l.kind === "rail");

  let totalDistanceM = 0;
  let totalDurationSec = 0;
  let totalFareCents = 0;
  let onTimeCount = 0;
  let longestRide: RideLogEntry | null = null;

  const corridorCounts = new Map<
    string,
    { originStationId: StationId; destinationStationId: StationId; count: number }
  >();
  const visitedSet = new Set<StationId>();
  const stoppedSet = new Set<StationId>();
  const legCountByLine = new Map<string, number>();
  const distanceByLineM: Record<string, number> = {};

  for (const line of railLines) {
    distanceByLineM[line.id] = 0;
  }

  for (const entry of entries) {
    totalDistanceM += entry.totalDistanceM;
    totalDurationSec += entry.totalDurationSec;
    totalFareCents += entry.fareCents;
    if (entry.totalDelaySec <= ON_TIME_TOLERANCE_SEC) {
      onTimeCount++;
    }
    if (
      !longestRide ||
      entry.totalDistanceM > longestRide.totalDistanceM ||
      (entry.totalDistanceM === longestRide.totalDistanceM &&
        entry.completedAtMs > longestRide.completedAtMs)
    ) {
      longestRide = entry;
    }

    const corridorKey = `${entry.originStationId}->${entry.destinationStationId}`;
    const existingCorridor = corridorCounts.get(corridorKey);
    if (existingCorridor) {
      existingCorridor.count++;
    } else {
      corridorCounts.set(corridorKey, {
        originStationId: entry.originStationId,
        destinationStationId: entry.destinationStationId,
        count: 1,
      });
    }

    for (const leg of entry.legs) {
      if (stationIds.has(leg.originStationId)) {
        visitedSet.add(leg.originStationId);
        stoppedSet.add(leg.originStationId);
      }
      if (stationIds.has(leg.destinationStationId)) {
        visitedSet.add(leg.destinationStationId);
        stoppedSet.add(leg.destinationStationId);
      }
      for (const midId of leg.intermediateStationIds) {
        if (stationIds.has(midId)) {
          visitedSet.add(midId);
        }
      }
      legCountByLine.set(leg.lineId, (legCountByLine.get(leg.lineId) ?? 0) + 1);
      distanceByLineM[leg.lineId] = (distanceByLineM[leg.lineId] ?? 0) + leg.distanceM;
    }
  }

  let topCorridor: LogbookCorridorStat | null = null;
  for (const c of corridorCounts.values()) {
    if (
      !topCorridor ||
      c.count > topCorridor.count ||
      (c.count === topCorridor.count &&
        `${c.originStationId}->${c.destinationStationId}` <
          `${topCorridor.originStationId}->${topCorridor.destinationStationId}`)
    ) {
      topCorridor = c;
    }
  }

  const lineStats: LineLogbookStats[] = railLines.map((line) => {
    const stationsOnLine = data.stations.filter((s) => s.lines.includes(line.id));
    const visitedOnLine = stationsOnLine.filter((s) => visitedSet.has(s.id)).map((s) => s.id);
    const legCount = legCountByLine.get(line.id) ?? 0;
    return {
      lineId: line.id,
      lineName: line.name,
      ridden: legCount > 0,
      legCount,
      distanceM: distanceByLineM[line.id] ?? 0,
      visitedStationIds: visitedOnLine,
      visitedStationCount: visitedOnLine.length,
      totalLineStations: stationsOnLine.length,
    };
  });

  const visitedStationIds = Array.from(visitedSet);
  const stoppedStationIds = Array.from(stoppedSet);
  const riddenLineIds = lineStats.filter((l) => l.ridden).map((l) => l.lineId);

  return {
    rideCount: entries.length,
    totalDistanceM,
    totalDurationSec,
    totalFareCents,
    onTimeCount,
    onTimeRate: entries.length > 0 ? onTimeCount / entries.length : 0,
    longestRide,
    topCorridor,
    visitedStationIds,
    stoppedStationIds,
    visitedCount: visitedStationIds.length,
    stoppedCount: stoppedStationIds.length,
    totalStations: data.stations.length,
    riddenLineIds,
    totalRailLines: railLines.length,
    distanceByLineM,
    lineStats,
  };
}
