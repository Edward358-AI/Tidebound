import type { Line, Station, StationId, TransferRule, Trip } from "@tidebound/bart-data";

import type { SegmentMotionCurve } from "./kinematics";
import { isServiceActiveOnDate } from "./time";
import type { BartStaticData, RealtimeOverlay, StopTimeUpdate } from "./types";

/** Default minimum transfer buffer (seconds) when staying on the same platform with no GTFS rule. */
export const DEFAULT_SAME_PLATFORM_TRANSFER_SEC = 60;

/** Default minimum transfer buffer (seconds) when changing platforms at the same station with no GTFS rule. */
export const DEFAULT_CROSS_PLATFORM_TRANSFER_SEC = 120;

export interface PlatformInfo {
  stopId: string;
  code: string;
  stationId: StationId;
  lat: number;
  lng: number;
}

export interface RouteInfo {
  routeId: string;
  lineId: string;
  lineName: string;
  kind: "rail" | "bus";
  realtime: boolean;
  directionId: 0 | 1;
  direction: string;
  longName: string;
}

export interface ShapeProjection {
  dists: number[];
  errorsM: number[];
  indices: number[];
}

export interface TransitIndex {
  data: BartStaticData;
  stationById: Map<StationId, Station>;
  platformByStopId: Map<string, PlatformInfo>;
  platformByIndex: PlatformInfo[];
  platformIndexByStopId: Map<string, number>;
  platformIndexByStationId: Map<StationId, number>;
  routeById: Map<string, RouteInfo>;
  lineById: Map<string, Line>;
  tripById: Map<string, Trip>;
  routeFallbackShapeId: Map<string, string>;
  transferRulesByPair: Map<string, TransferRule[]>;
  shapeProjectionCache: Map<string, ShapeProjection | null>;
  segmentCurveCache: Map<string, SegmentMotionCurve>;
  resolvedTripsCache: WeakMap<RealtimeOverlay, Map<string, ResolvedTrip[]>>;
}

export interface ResolvedStop {
  stopIndex: number;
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

export interface ResolvedTrip {
  trip: Trip;
  route: RouteInfo;
  destinationName: string;
  canceled: boolean;
  realtime: boolean;
  stops: ResolvedStop[];
}

/**
 * Resolve a trip's user-facing destination name from its final non-skipped stop
 * (falling back to the last static stop, then raw GTFS `trip.headsign`).
 * BART's GTFS `trip_headsign` lists whole corridors (e.g. "SFO / SF / Antioch")
 * and even stamps full-route headsigns on short-turn trips.
 */
export function getTripDestinationName(
  trip: Trip,
  index: TransitIndex,
  stops?: readonly ResolvedStop[],
): string {
  if (stops) {
    for (let i = stops.length - 1; i >= 0; i--) {
      const stop = stops[i]!;
      if (!stop.skipped) {
        const name = index.stationById.get(stop.stationId)?.name;
        if (name) return name;
      }
    }
  }
  const lastTuple = trip.stopTimes[trip.stopTimes.length - 1];
  if (lastTuple) {
    const plat = index.platformByIndex[lastTuple[0]];
    if (plat) {
      const name = index.stationById.get(plat.stationId)?.name;
      if (name) return name;
    }
  }
  return trip.headsign;
}

const transitIndexCache = new WeakMap<BartStaticData, TransitIndex>();

/** Build a fresh precomputed lookup index over `BartStaticData`. */
export function createTransitIndex(data: BartStaticData): TransitIndex {
  const stationById = new Map<StationId, Station>();
  const platformByStopId = new Map<string, PlatformInfo>();

  for (const station of data.stations) {
    stationById.set(station.id, station);
    for (const platform of station.platforms) {
      platformByStopId.set(platform.stopId, {
        stopId: platform.stopId,
        code: platform.code,
        stationId: station.id,
        lat: platform.lat,
        lng: platform.lng,
      });
    }
  }

  const platformIndexByStopId = new Map<string, number>();
  const platformIndexByStationId = new Map<StationId, number>();
  const platformByIndex: PlatformInfo[] = data.timetable.platforms.map((stopId, idx) => {
    const info = platformByStopId.get(stopId);
    if (!info) {
      throw new Error(`Timetable platform[${idx}] "${stopId}" missing from stations`);
    }
    platformIndexByStopId.set(info.stopId, idx);
    if (!platformIndexByStationId.has(info.stationId)) {
      platformIndexByStationId.set(info.stationId, idx);
    }
    return info;
  });

  const lineById = new Map<string, Line>();
  const routeById = new Map<string, RouteInfo>();
  for (const line of data.lines) {
    lineById.set(line.id, line);
    for (const route of line.routes) {
      routeById.set(route.routeId, {
        routeId: route.routeId,
        lineId: line.id,
        lineName: line.name,
        kind: line.kind,
        realtime: line.realtime,
        directionId: route.directionId,
        direction: route.direction,
        longName: route.longName,
      });
    }
  }

  const tripById = new Map<string, Trip>();
  const routeFallbackShapeId = new Map<string, string>();
  for (const trip of data.timetable.trips) {
    tripById.set(trip.id, trip);
    if (trip.shapeId) {
      const shape = data.shapes[trip.shapeId];
      if (shape && shape.length >= 2) {
        const currentId = routeFallbackShapeId.get(trip.routeId);
        const currentLen = currentId ? (data.shapes[currentId]?.length ?? 0) : 0;
        if (shape.length > currentLen) {
          routeFallbackShapeId.set(trip.routeId, trip.shapeId);
        }
      }
    }
  }

  const transferRulesByPair = new Map<string, TransferRule[]>();
  for (const rule of data.transfers) {
    const key = `${rule.fromStopId}->${rule.toStopId}`;
    const existing = transferRulesByPair.get(key);
    if (existing) {
      existing.push(rule);
    } else {
      transferRulesByPair.set(key, [rule]);
    }
  }

  return {
    data,
    stationById,
    platformByStopId,
    platformByIndex,
    platformIndexByStopId,
    platformIndexByStationId,
    routeById,
    lineById,
    tripById,
    routeFallbackShapeId,
    transferRulesByPair,
    shapeProjectionCache: new Map(),
    segmentCurveCache: new Map(),
    resolvedTripsCache: new WeakMap(),
  };
}

/** Return a cached `TransitIndex` for `data` (safe because static data is immutable). */
export function getTransitIndex(data: BartStaticData): TransitIndex {
  let cached = transitIndexCache.get(data);
  if (!cached) {
    cached = createTransitIndex(data);
    transitIndexCache.set(data, cached);
  }
  return cached;
}

function ruleSpecificity(rule: TransferRule, fromRouteId: string, toRouteId: string): number {
  const fromMatches = rule.fromRouteId === undefined || rule.fromRouteId === fromRouteId;
  const toMatches = rule.toRouteId === undefined || rule.toRouteId === toRouteId;
  if (!fromMatches || !toMatches) {
    return -1;
  }
  if (rule.fromRouteId !== undefined && rule.toRouteId !== undefined) return 3;
  if (rule.fromRouteId !== undefined) return 2;
  if (rule.toRouteId !== undefined) return 1;
  return 0;
}

export interface TransferRuleInfo {
  minTransferSec: number;
  isTimedTransfer: boolean;
  isCrossPlatform: boolean;
}

/**
 * Look up transfer timing and timed/cross-platform metadata between two platforms
 * and routes. Returns `null` if the transfer is forbidden or across distinct
 * stations with no explicit GTFS transfer rule.
 */
export function getTransferInfo(
  index: TransitIndex,
  fromStopId: string,
  toStopId: string,
  fromRouteId: string,
  toRouteId: string,
  opts?: {
    samePlatformSec?: number;
    crossPlatformSec?: number;
    /** Extra margin added when transferring off a scheduled `kind === "bus"` leg. */
    minBusTransferBufferSec?: number;
  },
): TransferRuleInfo | null {
  const samePlatformSec = opts?.samePlatformSec ?? DEFAULT_SAME_PLATFORM_TRANSFER_SEC;
  const crossPlatformSec = opts?.crossPlatformSec ?? DEFAULT_CROSS_PLATFORM_TRANSFER_SEC;
  const busExtra =
    opts?.minBusTransferBufferSec && index.routeById.get(fromRouteId)?.kind === "bus"
      ? opts.minBusTransferBufferSec
      : 0;

  const rules = index.transferRulesByPair.get(`${fromStopId}->${toStopId}`);
  if (rules && rules.length > 0) {
    let bestRule: TransferRule | undefined;
    let bestScore = -1;
    for (const rule of rules) {
      const score = ruleSpecificity(rule, fromRouteId, toRouteId);
      if (score > bestScore) {
        bestScore = score;
        bestRule = rule;
      }
    }
    if (bestRule) {
      if (bestRule.transferType === 3) {
        return null;
      }
      if (bestRule.minTransferTimeSec !== undefined) {
        const isTimedTransfer = bestRule.minTransferTimeSec === 0 && busExtra === 0;
        return {
          minTransferSec: bestRule.minTransferTimeSec + busExtra,
          isTimedTransfer,
          isCrossPlatform: isTimedTransfer || fromStopId === toStopId,
        };
      }
    }
  }

  const fromPlat = index.platformByStopId.get(fromStopId);
  const toPlat = index.platformByStopId.get(toStopId);
  if (!fromPlat || !toPlat || fromPlat.stationId !== toPlat.stationId) {
    return null;
  }
  const samePlatform = fromStopId === toStopId;
  return {
    minTransferSec: (samePlatform ? samePlatformSec : crossPlatformSec) + busExtra,
    isTimedTransfer: false,
    isCrossPlatform: samePlatform,
  };
}

/**
 * Look up minimum required transfer time (in seconds) between two platforms
 * and routes. Returns `null` if the transfer is forbidden or across distinct
 * stations with no explicit GTFS transfer rule.
 */
export function getTransferTimeSec(
  index: TransitIndex,
  fromStopId: string,
  toStopId: string,
  fromRouteId: string,
  toRouteId: string,
  opts?: {
    samePlatformSec?: number;
    crossPlatformSec?: number;
    /** Extra margin added when transferring off a scheduled `kind === "bus"` leg. */
    minBusTransferBufferSec?: number;
  },
): number | null {
  return getTransferInfo(index, fromStopId, toStopId, fromRouteId, toRouteId, opts)?.minTransferSec ?? null;
}

export function mapStopUpdates(
  trip: Trip,
  index: TransitIndex,
  updates: StopTimeUpdate[] | undefined,
): Map<number, StopTimeUpdate> {
  const mapped = new Map<number, StopTimeUpdate>();
  if (!updates || updates.length === 0) {
    return mapped;
  }

  let searchCursor = 0;
  for (const stu of updates) {
    if (
      stu.stopIndex !== undefined &&
      stu.stopIndex >= 0 &&
      stu.stopIndex < trip.stopTimes.length
    ) {
      mapped.set(stu.stopIndex, stu);
      searchCursor = Math.max(searchCursor, stu.stopIndex + 1);
      continue;
    }
    if (stu.stopId === undefined) {
      continue;
    }

    const stuStationId = index.platformByStopId.get(stu.stopId)?.stationId;
    const matchAt = (k: number): boolean => {
      const entry = trip.stopTimes[k];
      if (!entry) return false;
      const plat = index.platformByIndex[entry[0]];
      if (!plat) return false;
      // Accept single-tracking platform overrides at the same station
      return (
        plat.stopId === stu.stopId ||
        plat.stationId === stu.stopId ||
        (stuStationId !== undefined && plat.stationId === stuStationId)
      );
    };

    let matchedIndex = -1;
    for (let k = searchCursor; k < trip.stopTimes.length; k++) {
      if (!mapped.has(k) && matchAt(k)) {
        matchedIndex = k;
        break;
      }
    }
    if (matchedIndex === -1) {
      for (let k = 0; k < searchCursor; k++) {
        if (!mapped.has(k) && matchAt(k)) {
          matchedIndex = k;
          break;
        }
      }
    }
    if (matchedIndex !== -1) {
      mapped.set(matchedIndex, stu);
      searchCursor = matchedIndex + 1;
    }
  }
  return mapped;
}

/** Return the smallest non-skipped static `stopIndex` in `updates`, ignoring array order. */
export function findEarliestLiveStopIndex(
  trip: Trip,
  index: TransitIndex,
  updates: StopTimeUpdate[] | undefined,
): number | undefined {
  const mapped = mapStopUpdates(trip, index, updates);
  let earliest: number | undefined;
  for (const [k, stu] of mapped) {
    if (!stu.skipped && (earliest === undefined || k < earliest)) {
      earliest = k;
    }
  }
  return earliest;
}

/**
 * Resolve a trip's static stop times against a realtime `RealtimeOverlay` for
 * `serviceDate`, carrying each known delay forward to subsequent stops.
 */
export function resolveTripSchedule(
  trip: Trip,
  index: TransitIndex,
  overlay: RealtimeOverlay,
  serviceDate: string,
): ResolvedTrip {
  const route = index.routeById.get(trip.routeId) ?? {
    routeId: trip.routeId,
    lineId: trip.routeId.toLowerCase(),
    lineName: trip.routeId,
    kind: "rail" as const,
    realtime: false,
    directionId: trip.directionId,
    direction: "",
    longName: trip.headsign,
  };

  const rawUpdate = overlay.trips[trip.id];
  const update =
    rawUpdate && (rawUpdate.serviceDate === undefined || rawUpdate.serviceDate === serviceDate)
      ? rawUpdate
      : undefined;

  if (update?.canceled) {
    return {
      trip,
      route,
      destinationName: getTripDestinationName(trip, index),
      canceled: true,
      realtime: true,
      stops: [],
    };
  }

  const updateByStopIndex = mapStopUpdates(trip, index, update?.stopTimeUpdates);
  let carriedDelaySec = update?.delaySec ?? 0;
  let hasRealtime = update?.delaySec !== undefined;
  if ((update?.delaySec === undefined || update.delaySec === 0) && updateByStopIndex.size > 0 && !updateByStopIndex.has(0)) {
    let minKey = Infinity;
    for (const [k, s] of updateByStopIndex) {
      if (k < minKey && !s.skipped) minKey = k;
    }
    const firstStu = Number.isFinite(minKey) ? updateByStopIndex.get(minKey) : undefined;
    const rawTuple = Number.isFinite(minKey) ? trip.stopTimes[minKey] : undefined;
    if (firstStu && rawTuple) {
      if (firstStu.departureTimeSec !== undefined) {
        carriedDelaySec = firstStu.departureTimeSec - rawTuple[2];
        hasRealtime = true;
      } else if (firstStu.departureDelaySec !== undefined) {
        carriedDelaySec = firstStu.departureDelaySec;
        hasRealtime = true;
      } else if (firstStu.arrivalTimeSec !== undefined) {
        carriedDelaySec = firstStu.arrivalTimeSec - rawTuple[1];
        hasRealtime = true;
      } else if (firstStu.arrivalDelaySec !== undefined) {
        carriedDelaySec = firstStu.arrivalDelaySec;
        hasRealtime = true;
      }
    }
  }
  let prevDep = -Infinity;

  const stops: ResolvedStop[] = new Array(trip.stopTimes.length);
  for (let k = 0; k < trip.stopTimes.length; k++) {
    const tuple = trip.stopTimes[k]!;
    const platformIndex = tuple[0];
    const scheduledArrivalSec = tuple[1];
    const scheduledDepartureSec = tuple[2];
    const platform = index.platformByIndex[platformIndex]!;
    const stu = updateByStopIndex.get(k);

    let arrivalSec: number;
    let departureSec: number;

    if (stu) {
      hasRealtime = true;
      if (stu.arrivalTimeSec !== undefined) {
        arrivalSec = stu.arrivalTimeSec;
        carriedDelaySec = arrivalSec - scheduledArrivalSec;
      } else if (stu.arrivalDelaySec !== undefined) {
        arrivalSec = scheduledArrivalSec + stu.arrivalDelaySec;
        carriedDelaySec = stu.arrivalDelaySec;
      } else if (stu.departureTimeSec !== undefined) {
        carriedDelaySec = stu.departureTimeSec - scheduledDepartureSec;
        arrivalSec = scheduledArrivalSec + carriedDelaySec;
      } else if (stu.departureDelaySec !== undefined) {
        carriedDelaySec = stu.departureDelaySec;
        arrivalSec = scheduledArrivalSec + carriedDelaySec;
      } else {
        arrivalSec = scheduledArrivalSec + carriedDelaySec;
      }

      if (stu.departureTimeSec !== undefined) {
        departureSec = stu.departureTimeSec;
        carriedDelaySec = departureSec - scheduledDepartureSec;
      } else if (stu.departureDelaySec !== undefined) {
        departureSec = scheduledDepartureSec + stu.departureDelaySec;
        carriedDelaySec = stu.departureDelaySec;
      } else {
        departureSec = scheduledDepartureSec + carriedDelaySec;
      }
    } else {
      arrivalSec = scheduledArrivalSec + carriedDelaySec;
      departureSec = scheduledDepartureSec + carriedDelaySec;
    }

    const skipped = Boolean(stu?.skipped);
    if (!skipped) {
      arrivalSec = Math.max(arrivalSec, prevDep);
      departureSec = Math.max(departureSec, arrivalSec);
      prevDep = departureSec;
    } else {
      departureSec = Math.max(departureSec, arrivalSec);
    }

    stops[k] = {
      stopIndex: k,
      platformIndex,
      platformStopId: platform.stopId,
      platformCode: platform.code,
      stationId: platform.stationId,
      scheduledArrivalSec,
      scheduledDepartureSec,
      arrivalSec,
      departureSec,
      arrivalDelaySec: arrivalSec - scheduledArrivalSec,
      departureDelaySec: departureSec - scheduledDepartureSec,
      skipped,
    };
  }

  return {
    trip,
    route,
    destinationName: getTripDestinationName(trip, index, stops),
    canceled: false,
    realtime: hasRealtime,
    stops,
  };
}

/** Return all non-canceled trips running on `serviceDate` with realtime overlays applied. */
export function getActiveResolvedTrips(
  index: TransitIndex,
  overlay: RealtimeOverlay,
  serviceDate: string,
  options?: { includeBus?: boolean },
): ResolvedTrip[] {
  const includeBus = options?.includeBus ?? true;
  const cacheKey = `${serviceDate}:${includeBus ? 1 : 0}`;
  let byDate = index.resolvedTripsCache.get(overlay);
  const cached = byDate?.get(cacheKey);
  if (cached) {
    return cached;
  }

  const activeServices = new Set<string>();
  for (const [serviceId, calendar] of Object.entries(index.data.timetable.services)) {
    if (isServiceActiveOnDate(calendar, serviceDate)) {
      activeServices.add(serviceId);
    }
  }

  const resolved: ResolvedTrip[] = [];
  for (const trip of index.data.timetable.trips) {
    if (!activeServices.has(trip.serviceId)) continue;
    if (!includeBus) {
      const route = index.routeById.get(trip.routeId);
      if (route?.kind === "bus") continue;
    }
    const r = resolveTripSchedule(trip, index, overlay, serviceDate);
    if (!r.canceled) {
      resolved.push(r);
    }
  }

  if (!byDate) {
    byDate = new Map();
    index.resolvedTripsCache.set(overlay, byDate);
  }
  byDate.set(cacheKey, resolved);
  return resolved;
}

const COS_BAY_AREA_LAT = Math.cos((37.75 * Math.PI) / 180);
const METERS_PER_DEG_LAT = 111_320;

/** Resolve a trip's GTFS shape ID, falling back to the route's longest shape when blank. */
export function resolveTripShapeId(trip: Trip, index: TransitIndex): string | undefined {
  if (trip.shapeId && index.data.shapes[trip.shapeId]) {
    return trip.shapeId;
  }
  return index.routeFallbackShapeId.get(trip.routeId);
}

/**
 * Monotonically project a trip's stops onto its GTFS shape polyline and cache
 * the resulting `distTraveled` and lateral error (meters) per stop.
 */
export function getProjectedStopDistances(trip: Trip, index: TransitIndex): ShapeProjection | null {
  const shapeId = resolveTripShapeId(trip, index);
  if (!shapeId) {
    return null;
  }
  const shape = index.data.shapes[shapeId];
  if (!shape || shape.length < 2) {
    return null;
  }

  const key = `${shapeId}:${trip.stopTimes.map((s) => s[0]).join(",")}`;
  const cached = index.shapeProjectionCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const dists = new Array<number>(trip.stopTimes.length);
  const errorsM = new Array<number>(trip.stopTimes.length);
  const indices = new Array<number>(trip.stopTimes.length);
  let cursor = 0;

  for (let k = 0; k < trip.stopTimes.length; k++) {
    const plat = index.platformByIndex[trip.stopTimes[k]![0]]!;
    let bestIdx = cursor;
    let bestD2 = Infinity;
    for (let i = cursor; i < shape.length; i++) {
      const pt = shape[i]!;
      const dy = pt[0] - plat.lat;
      const dx = (pt[1] - plat.lng) * COS_BAY_AREA_LAT;
      const d2 = dy * dy + dx * dx;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }
    dists[k] = shape[bestIdx]![2];
    errorsM[k] = Math.sqrt(bestD2) * METERS_PER_DEG_LAT;
    indices[k] = bestIdx;
    cursor = bestIdx;
  }

  const result: ShapeProjection = { dists, errorsM, indices };
  index.shapeProjectionCache.set(key, result);
  return result;
}
