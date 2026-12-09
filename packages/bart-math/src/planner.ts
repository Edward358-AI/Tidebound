import type { StationId } from "@tidebound/bart-data";

import { computeDepartureCorridorCueWithIndex } from "./departures";
import { calculateFare, type FareCategoryKey } from "./fares";
import {
  getActiveResolvedTrips,
  getTransferInfo,
  getTransferTimeSec,
  getTransitIndex,
  resolveTripSchedule,
  type ResolvedStop,
  type ResolvedTrip,
  type TransitIndex,
} from "./index-data";
import type { BartStaticData, RealtimeOverlay } from "./types";

export type TripSearchMode = "departAt" | "arriveBy";

export interface PlanTripParams {
  origin: StationId;
  destination: StationId;
  /** GTFS service date (`YYYYMMDD`). */
  serviceDate: string;
  /** Target departure (`mode: "departAt"`) or arrival (`mode: "arriveBy"`) time in seconds since service-day midnight. */
  timeSec: number;
  mode?: TripSearchMode;
  maxTransfers?: number;
  maxResults?: number;
  searchWindowSec?: number;
  fareCategory?: FareCategoryKey;
  includeBus?: boolean;
  minBusTransferBufferSec?: number;
  /** Prefer alternate routes/transfers avoiding these stations when possible (origin/destination excluded). */
  avoidTransferStations?: readonly StationId[];
  /** When true, avoids `avoidTransferStations` unless no alternative exists. */
  avoidElevatorOutages?: boolean;
}

export interface TripLeg {
  tripId: string;
  routeId: string;
  lineId: string;
  headsign: string;
  directionId: 0 | 1;
  originStationId: StationId;
  originPlatformStopId: string;
  originPlatformCode: string;
  originStopIndex: number;
  destinationStationId: StationId;
  destinationPlatformStopId: string;
  destinationPlatformCode: string;
  destinationStopIndex: number;
  departureSec: number;
  arrivalSec: number;
  scheduledDepartureSec: number;
  scheduledArrivalSec: number;
  departureDelaySec: number;
  arrivalDelaySec: number;
  stopCount: number;
  realtime: boolean;
  /** True when no later service-day train serves this leg's corridor and alighting station. */
  isLastTrain?: boolean;
}

export type TransferRisk = "comfortable" | "tight" | "at-risk";

export interface TripTransfer {
  stationId: StationId;
  fromPlatformStopId: string;
  fromPlatformCode: string;
  toPlatformStopId: string;
  toPlatformCode: string;
  fromRouteId: string;
  toRouteId: string;
  minTransferSec: number;
  waitSec: number;
  marginSec: number;
  /** Live margin in seconds (`marginSec`). */
  transferMarginSec?: number;
  /** True for same-platform or timed cross-platform BART transfers. */
  isCrossPlatform?: boolean;
  /** True when `transfers.json` marks this pair as a `minTransferTimeSec: 0` timed hold transfer. */
  isTimedTransfer?: boolean;
  /** Incoming train arrival delay in seconds (`>= 0`). */
  incomingDelaySec?: number;
  /** Risk classification accounting for BART's ~1-min hold cutoff and incoming delays. */
  risk?: TransferRisk;
}

export interface TripItinerary {
  origin: StationId;
  destination: StationId;
  serviceDate: string;
  legs: TripLeg[];
  transfers: TripTransfer[];
  departureSec: number;
  arrivalSec: number;
  durationSec: number;
  transferCount: number;
  fareCents: number;
  fareCategory: string;
}

const DEFAULT_MAX_TRANSFERS = 3;
const DEFAULT_MAX_RESULTS = 3;
const DEFAULT_SEARCH_WINDOW_SEC = 4 * 3600;

const tripsByStationCache = new WeakMap<ResolvedTrip[], Map<StationId, ResolvedTrip[]>>();

function getTripsByStation(activeTrips: ResolvedTrip[]): Map<StationId, ResolvedTrip[]> {
  let cached = tripsByStationCache.get(activeTrips);
  if (cached) return cached;

  cached = new Map();
  for (const rt of activeTrips) {
    const seen = new Set<StationId>();
    for (const stop of rt.stops) {
      if (stop.skipped || seen.has(stop.stationId)) continue;
      seen.add(stop.stationId);
      const list = cached.get(stop.stationId);
      if (list) list.push(rt);
      else cached.set(stop.stationId, [rt]);
    }
  }
  tripsByStationCache.set(activeTrips, cached);
  return cached;
}

function collectTripsForStations(
  tripsByStation: Map<StationId, ResolvedTrip[]>,
  stations: Iterable<StationId>,
): Set<ResolvedTrip> {
  const touched = new Set<ResolvedTrip>();
  for (const stn of stations) {
    const list = tripsByStation.get(stn);
    if (!list) continue;
    for (const rt of list) {
      touched.add(rt);
    }
  }
  return touched;
}

const MIN_CLOSED_SKIPPED_STOPS = 2;

/**
 * First stop index walking from `anchor` in `direction` where a closed corridor of `>= 2`
 * consecutive skipped stops begins (or `stops.length` / `-1` if no closed stretch exists).
 */
function findCorridorBound(
  stops: readonly ResolvedStop[],
  anchor: number,
  direction: 1 | -1,
): number {
  let consecutiveSkipped = 0;
  for (let k = anchor + direction; k >= 0 && k < stops.length; k += direction) {
    if (stops[k]!.skipped) {
      consecutiveSkipped++;
      if (consecutiveSkipped >= MIN_CLOSED_SKIPPED_STOPS) {
        return k;
      }
    } else {
      consecutiveSkipped = 0;
    }
  }
  return direction === 1 ? stops.length : -1;
}

/**
 * True when `stops` strictly between `fromIndex` and `toIndex` contains a contiguous run of
 * `>= 2` skipped stops (a closed corridor rather than a single-stop bypass).
 */
export function hasClosedSkippedStretch(
  stops: readonly ResolvedStop[],
  fromIndex: number,
  toIndex: number,
): boolean {
  return findCorridorBound(stops, fromIndex, 1) < toIndex;
}

/** Count non-skipped stops strictly after `fromIndex` through `toIndex` inclusive. */
function countLegStops(
  stops: readonly ResolvedStop[],
  fromIndex: number,
  toIndex: number,
): number {
  let count = 0;
  for (let k = fromIndex + 1; k <= toIndex; k++) {
    if (!stops[k]?.skipped) count++;
  }
  return count;
}

/** Build a `TripLeg` between two stop indices on an already-resolved trip. */
export function buildTripLeg(
  resolvedTrip: ResolvedTrip,
  originStopIndex: number,
  destinationStopIndex: number,
): TripLeg {
  const fromStop = resolvedTrip.stops[originStopIndex];
  const toStop = resolvedTrip.stops[destinationStopIndex];
  if (!fromStop || !toStop) {
    throw new Error(
      `Invalid stop indices ${originStopIndex}..${destinationStopIndex} on trip ${resolvedTrip.trip.id}`,
    );
  }
  return {
    tripId: resolvedTrip.trip.id,
    routeId: resolvedTrip.route.routeId,
    lineId: resolvedTrip.route.lineId,
    headsign: resolvedTrip.destinationName,
    directionId: resolvedTrip.route.directionId,
    originStationId: fromStop.stationId,
    originPlatformStopId: fromStop.platformStopId,
    originPlatformCode: fromStop.platformCode,
    originStopIndex,
    destinationStationId: toStop.stationId,
    destinationPlatformStopId: toStop.platformStopId,
    destinationPlatformCode: toStop.platformCode,
    destinationStopIndex,
    departureSec: fromStop.departureSec,
    arrivalSec: toStop.arrivalSec,
    scheduledDepartureSec: fromStop.scheduledDepartureSec,
    scheduledArrivalSec: toStop.scheduledArrivalSec,
    departureDelaySec: fromStop.departureDelaySec,
    arrivalDelaySec: toStop.arrivalDelaySec,
    stopCount: countLegStops(resolvedTrip.stops, originStopIndex, destinationStopIndex),
    realtime: resolvedTrip.realtime,
  };
}

/** Build a `TripTransfer` with timed/cross-platform metadata and incoming-delay risk classification. */
export function buildTripTransfer(
  index: TransitIndex,
  prev: Pick<
    TripLeg,
    | "destinationStationId"
    | "destinationPlatformStopId"
    | "destinationPlatformCode"
    | "routeId"
    | "arrivalSec"
    | "arrivalDelaySec"
  >,
  next: Pick<
    TripLeg,
    "originPlatformStopId" | "originPlatformCode" | "routeId" | "departureSec"
  >,
  opts?: { minBusTransferBufferSec?: number },
): TripTransfer | null {
  const info = getTransferInfo(
    index,
    prev.destinationPlatformStopId,
    next.originPlatformStopId,
    prev.routeId,
    next.routeId,
    opts,
  );
  if (!info) return null;
  const waitSec = next.departureSec - prev.arrivalSec;
  const marginSec = waitSec - info.minTransferSec;
  if (marginSec < 0) return null;

  const incomingDelaySec = Math.max(0, prev.arrivalDelaySec);
  const atRisk =
    (incomingDelaySec >= 60 &&
      ((info.isTimedTransfer && (marginSec <= 120 || incomingDelaySec >= 180)) ||
        (!info.isTimedTransfer && marginSec < 120))) ||
    (!info.isTimedTransfer && marginSec < 60);
  const risk: TransferRisk = atRisk ? "at-risk" : marginSec < 120 ? "tight" : "comfortable";

  return {
    stationId: prev.destinationStationId,
    fromPlatformStopId: prev.destinationPlatformStopId,
    fromPlatformCode: prev.destinationPlatformCode,
    toPlatformStopId: next.originPlatformStopId,
    toPlatformCode: next.originPlatformCode,
    fromRouteId: prev.routeId,
    toRouteId: next.routeId,
    minTransferSec: info.minTransferSec,
    waitSec,
    marginSec,
    transferMarginSec: marginSec,
    isCrossPlatform: info.isCrossPlatform,
    isTimedTransfer: info.isTimedTransfer,
    incomingDelaySec,
    risk,
  };
}

/** Annotate each leg with `isLastTrain` using the full service-day corridor scan. */
export function annotateLegsLastTrain(
  index: TransitIndex,
  overlay: RealtimeOverlay,
  serviceDate: string,
  legs: readonly TripLeg[],
): TripLeg[] {
  return legs.map((leg) => {
    const cue = computeDepartureCorridorCueWithIndex(index, overlay, {
      stationId: leg.originStationId,
      serviceDate,
      lineId: leg.lineId,
      directionId: leg.directionId,
      departureSec: leg.departureSec,
      tripId: leg.tripId,
      toStationId: leg.destinationStationId,
    });
    return { ...leg, isLastTrain: cue.isLastTrain };
  });
}

/** Assemble a `TripItinerary` from ordered legs, returning `null` if any transfer rule fails. */
export function assembleItinerary(
  index: TransitIndex,
  serviceDate: string,
  origin: StationId,
  destination: StationId,
  legs: TripLeg[],
  fareCategory: FareCategoryKey,
  opts?: { minBusTransferBufferSec?: number },
): TripItinerary | null {
  if (legs.length === 0) {
    return null;
  }
  const transfers: TripTransfer[] = [];
  const xferOpts = opts?.minBusTransferBufferSec
    ? { minBusTransferBufferSec: opts.minBusTransferBufferSec }
    : undefined;
  for (let i = 0; i < legs.length - 1; i++) {
    const xfer = buildTripTransfer(index, legs[i]!, legs[i + 1]!, xferOpts);
    if (!xfer) {
      return null;
    }
    transfers.push(xfer);
  }

  const first = legs[0]!;
  const last = legs[legs.length - 1]!;
  const fare = calculateFare(index.data.fares, origin, destination, fareCategory);

  return {
    origin,
    destination,
    serviceDate,
    legs,
    transfers,
    departureSec: first.departureSec,
    arrivalSec: last.arrivalSec,
    durationSec: last.arrivalSec - first.departureSec,
    transferCount: transfers.length,
    fareCents: fare.cents,
    fareCategory: fare.category,
  };
}

interface ForwardState {
  arrivalSec: number;
  firstDepartureSec: number;
  totalWaitSec: number;
  stopCount: number;
  stopId: string;
  stationId: StationId;
  routeId: string;
  leg: TripLeg;
  prev: ForwardState | null;
}

interface ReverseState {
  departureSec: number;
  finalArrivalSec: number;
  totalWaitSec: number;
  stopCount: number;
  stopId: string;
  stationId: StationId;
  routeId: string;
  leg: TripLeg;
  next: ReverseState | null;
}

function isBetterForwardMetrics(
  arrivalSec: number,
  firstDepartureSec: number,
  totalWaitSec: number,
  stopCount: number,
  incumbent: ForwardState,
): boolean {
  if (arrivalSec !== incumbent.arrivalSec) {
    return arrivalSec < incumbent.arrivalSec;
  }
  if (firstDepartureSec !== incumbent.firstDepartureSec) {
    return firstDepartureSec > incumbent.firstDepartureSec;
  }
  if (totalWaitSec !== incumbent.totalWaitSec) {
    return totalWaitSec < incumbent.totalWaitSec;
  }
  return stopCount < incumbent.stopCount;
}

function isBetterForward(candidate: ForwardState, incumbent: ForwardState): boolean {
  return isBetterForwardMetrics(
    candidate.arrivalSec,
    candidate.firstDepartureSec,
    candidate.totalWaitSec,
    candidate.stopCount,
    incumbent,
  );
}

function isBetterReverseMetrics(
  departureSec: number,
  finalArrivalSec: number,
  totalWaitSec: number,
  stopCount: number,
  incumbent: ReverseState,
): boolean {
  if (departureSec !== incumbent.departureSec) {
    return departureSec > incumbent.departureSec;
  }
  if (finalArrivalSec !== incumbent.finalArrivalSec) {
    return finalArrivalSec < incumbent.finalArrivalSec;
  }
  if (totalWaitSec !== incumbent.totalWaitSec) {
    return totalWaitSec < incumbent.totalWaitSec;
  }
  return stopCount < incumbent.stopCount;
}

function isBetterReverse(candidate: ReverseState, incumbent: ReverseState): boolean {
  return isBetterReverseMetrics(
    candidate.departureSec,
    candidate.finalArrivalSec,
    candidate.totalWaitSec,
    candidate.stopCount,
    incumbent,
  );
}

function hasVisitedForward(state: ForwardState, stationId: StationId): boolean {
  let cur: ForwardState | null = state;
  while (cur) {
    if (cur.leg.originStationId === stationId || cur.leg.destinationStationId === stationId) {
      return true;
    }
    cur = cur.prev;
  }
  return false;
}

function hasVisitedReverse(state: ReverseState, stationId: StationId): boolean {
  let cur: ReverseState | null = state;
  while (cur) {
    if (cur.leg.originStationId === stationId || cur.leg.destinationStationId === stationId) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function unwindForwardLegs(state: ForwardState): TripLeg[] {
  const legs: TripLeg[] = [];
  let cur: ForwardState | null = state;
  while (cur) {
    legs.push(cur.leg);
    cur = cur.prev;
  }
  legs.reverse();
  return legs;
}

function unwindReverseLegs(state: ReverseState): TripLeg[] {
  const legs: TripLeg[] = [];
  let cur: ReverseState | null = state;
  while (cur) {
    legs.push(cur.leg);
    cur = cur.next;
  }
  return legs;
}

/**
 * Reverse RAPTOR query returning the Pareto-optimal leg chains (one per
 * transfer count up to `maxTransfers` where an extra transfer strictly
 * allows a later departure) from `origin` (`>= minDepSec`) to `destination`
 * (`<= maxArrSec`).
 */
export function findLatestDeparturePareto(
  index: TransitIndex,
  activeTrips: ResolvedTrip[],
  origin: StationId,
  destination: StationId,
  minDepSec: number,
  maxArrSec: number,
  maxTransfers: number,
  opts?: { minBusTransferBufferSec?: number; avoidTransferStations?: ReadonlySet<StationId> },
): TripLeg[][] {
  if (origin === destination || minDepSec > maxArrSec) {
    return [];
  }

  const tripsByStation = getTripsByStation(activeTrips);
  const rounds: Array<Map<string, ReverseState>> = [];

  // Round 0: last leg arriving directly at destination
  const round0 = new Map<string, ReverseState>();
  for (const rt of tripsByStation.get(destination) ?? []) {
    const stops = rt.stops;
    if (stops.length < 2) continue;
    if (stops[stops.length - 1]!.arrivalSec < minDepSec || stops[0]!.departureSec > maxArrSec) {
      continue;
    }

    for (let j = stops.length - 1; j >= 1; j--) {
      const stopJ = stops[j]!;
      if (stopJ.skipped || stopJ.stationId !== destination) continue;
      if (stopJ.arrivalSec > maxArrSec || stopJ.arrivalSec < minDepSec) continue;

      const minI = findCorridorBound(stops, j, -1);
      for (let i = j - 1; i > minI; i--) {
        const stopI = stops[i]!;
        if (stopI.skipped || stopI.stationId === destination) continue;
        if (stopI.departureSec < minDepSec) break;
        if (maxTransfers === 0 && stopI.stationId !== origin) continue;

        const key = `${stopI.platformStopId}|${rt.route.routeId}`;
        const existing = round0.get(key);
        const legStopCount = countLegStops(stops, i, j);
        if (
          existing &&
          !isBetterReverseMetrics(stopI.departureSec, stopJ.arrivalSec, 0, legStopCount, existing)
        ) {
          continue;
        }
        round0.set(key, {
          departureSec: stopI.departureSec,
          finalArrivalSec: stopJ.arrivalSec,
          totalWaitSec: 0,
          stopCount: legStopCount,
          stopId: stopI.platformStopId,
          stationId: stopI.stationId,
          routeId: rt.route.routeId,
          leg: buildTripLeg(rt, i, j),
          next: null,
        });
      }
    }
  }
  rounds.push(round0);

  // Rounds 1..maxTransfers: prepend an earlier leg feeding into round k-1
  for (let k = 1; k <= maxTransfers; k++) {
    const prevRound = rounds[k - 1]!;
    if (prevRound.size === 0) break;

    const nextByStation = new Map<StationId, ReverseState[]>();
    for (const st of prevRound.values()) {
      if (st.stationId === origin || opts?.avoidTransferStations?.has(st.stationId)) continue;
      const list = nextByStation.get(st.stationId);
      if (list) list.push(st);
      else nextByStation.set(st.stationId, [st]);
    }
    if (nextByStation.size === 0) break;

    const isLastRound = k === maxTransfers;
    const roundK = new Map<string, ReverseState>();
    const touchedTrips = isLastRound
      ? (tripsByStation.get(origin) ?? [])
      : collectTripsForStations(tripsByStation, nextByStation.keys());
    for (const rt of touchedTrips) {
      const stops = rt.stops;
      if (stops.length < 2) continue;
      if (stops[stops.length - 1]!.arrivalSec < minDepSec || stops[0]!.departureSec > maxArrSec) {
        continue;
      }

      for (let j = stops.length - 1; j >= 1; j--) {
        const stopJ = stops[j]!;
        if (stopJ.skipped) continue;
        const candidates = nextByStation.get(stopJ.stationId);
        if (!candidates) continue;

        let bestNext: ReverseState | null = null;
        for (const nextSt of candidates) {
          if (nextSt.leg.tripId === rt.trip.id) continue;
          const minXfer = getTransferTimeSec(
            index,
            stopJ.platformStopId,
            nextSt.stopId,
            rt.route.routeId,
            nextSt.routeId,
            opts?.minBusTransferBufferSec
              ? { minBusTransferBufferSec: opts.minBusTransferBufferSec }
              : undefined,
          );
          if (minXfer === null) continue;
          if (stopJ.arrivalSec + minXfer > nextSt.departureSec) continue;

          if (
            !bestNext ||
            nextSt.finalArrivalSec < bestNext.finalArrivalSec ||
            (nextSt.finalArrivalSec === bestNext.finalArrivalSec &&
              (nextSt.totalWaitSec < bestNext.totalWaitSec ||
                (nextSt.totalWaitSec === bestNext.totalWaitSec &&
                  nextSt.departureSec > bestNext.departureSec)))
          ) {
            bestNext = nextSt;
          }
        }
        if (!bestNext) continue;

        const waitAdded = bestNext.departureSec - stopJ.arrivalSec;
        const totalWait = bestNext.totalWaitSec + waitAdded;
        const minI = findCorridorBound(stops, j, -1);
        for (let i = j - 1; i > minI; i--) {
          const stopI = stops[i]!;
          if (stopI.skipped || stopI.stationId === stopJ.stationId) continue;
          if (stopI.departureSec < minDepSec) break;
          if (isLastRound && stopI.stationId !== origin) continue;
          if (hasVisitedReverse(bestNext, stopI.stationId)) continue;

          const totalStopCount = bestNext.stopCount + countLegStops(stops, i, j);
          const key = `${stopI.platformStopId}|${rt.route.routeId}`;
          const existing = roundK.get(key);
          if (
            existing &&
            !isBetterReverseMetrics(
              stopI.departureSec,
              bestNext.finalArrivalSec,
              totalWait,
              totalStopCount,
              existing,
            )
          ) {
            continue;
          }
          roundK.set(key, {
            departureSec: stopI.departureSec,
            finalArrivalSec: bestNext.finalArrivalSec,
            totalWaitSec: totalWait,
            stopCount: totalStopCount,
            stopId: stopI.platformStopId,
            stationId: stopI.stationId,
            routeId: rt.route.routeId,
            leg: buildTripLeg(rt, i, j),
            next: bestNext,
          });
        }
      }
    }
    rounds.push(roundK);
  }

  // Collect Pareto-optimal candidates at `origin` across rounds
  const pareto: TripLeg[][] = [];
  let bestDepSoFar = -Infinity;
  for (const round of rounds) {
    let bestAtOrigin: ReverseState | null = null;
    for (const st of round.values()) {
      if (st.stationId !== origin) continue;
      if (!bestAtOrigin || isBetterReverse(st, bestAtOrigin)) {
        bestAtOrigin = st;
      }
    }
    if (bestAtOrigin && bestAtOrigin.departureSec > bestDepSoFar) {
      bestDepSoFar = bestAtOrigin.departureSec;
      pareto.push(unwindReverseLegs(bestAtOrigin));
    }
  }
  return pareto;
}

/**
 * Forward RAPTOR query returning the earliest-arriving leg chain (with its
 * departure tightened via reverse RAPTOR) from `origin` (`>= minDepSec`) to
 * `destination` (`<= maxArrSec`).
 */
export function findEarliestArrival(
  index: TransitIndex,
  activeTrips: ResolvedTrip[],
  origin: StationId,
  destination: StationId,
  minDepSec: number,
  maxArrSec: number,
  maxTransfers: number,
  opts?: { minBusTransferBufferSec?: number; avoidTransferStations?: ReadonlySet<StationId> },
): TripLeg[] | null {
  if (origin === destination || minDepSec > maxArrSec) {
    return null;
  }

  const tripsByStation = getTripsByStation(activeTrips);
  const rounds: Array<Map<string, ForwardState>> = [];

  // Round 0: direct trips departing origin >= minDepSec
  const round0 = new Map<string, ForwardState>();
  for (const rt of tripsByStation.get(origin) ?? []) {
    const stops = rt.stops;
    if (stops.length < 2) continue;
    if (stops[stops.length - 1]!.departureSec < minDepSec || stops[0]!.arrivalSec > maxArrSec) {
      continue;
    }

    for (let i = 0; i < stops.length - 1; i++) {
      const stopI = stops[i]!;
      if (stopI.skipped || stopI.stationId !== origin || stopI.departureSec < minDepSec) {
        continue;
      }
      const maxJ = findCorridorBound(stops, i, 1);
      for (let j = i + 1; j < maxJ; j++) {
        const stopJ = stops[j]!;
        if (stopJ.skipped || stopJ.stationId === origin) continue;
        if (stopJ.arrivalSec > maxArrSec) break;
        if (maxTransfers === 0 && stopJ.stationId !== destination) continue;

        const legStopCount = countLegStops(stops, i, j);
        const key = `${stopJ.platformStopId}|${rt.route.routeId}`;
        const existing = round0.get(key);
        if (
          existing &&
          !isBetterForwardMetrics(stopJ.arrivalSec, stopI.departureSec, 0, legStopCount, existing)
        ) {
          continue;
        }
        round0.set(key, {
          arrivalSec: stopJ.arrivalSec,
          firstDepartureSec: stopI.departureSec,
          totalWaitSec: 0,
          stopCount: legStopCount,
          stopId: stopJ.platformStopId,
          stationId: stopJ.stationId,
          routeId: rt.route.routeId,
          leg: buildTripLeg(rt, i, j),
          prev: null,
        });
      }
    }
  }
  rounds.push(round0);

  // Rounds 1..maxTransfers
  for (let k = 1; k <= maxTransfers; k++) {
    const prevRound = rounds[k - 1]!;
    if (prevRound.size === 0) break;

    const prevByStation = new Map<StationId, ForwardState[]>();
    for (const st of prevRound.values()) {
      if (st.stationId === destination || opts?.avoidTransferStations?.has(st.stationId)) continue;
      const list = prevByStation.get(st.stationId);
      if (list) list.push(st);
      else prevByStation.set(st.stationId, [st]);
    }
    if (prevByStation.size === 0) break;

    const isLastRound = k === maxTransfers;
    const roundK = new Map<string, ForwardState>();
    const touchedTrips = isLastRound
      ? (tripsByStation.get(destination) ?? [])
      : collectTripsForStations(tripsByStation, prevByStation.keys());
    for (const rt of touchedTrips) {
      const stops = rt.stops;
      if (stops.length < 2) continue;
      if (stops[stops.length - 1]!.departureSec < minDepSec || stops[0]!.arrivalSec > maxArrSec) {
        continue;
      }

      for (let i = 0; i < stops.length - 1; i++) {
        const stopI = stops[i]!;
        if (stopI.skipped) continue;
        const candidates = prevByStation.get(stopI.stationId);
        if (!candidates) continue;

        let bestPrev: ForwardState | null = null;
        for (const prevSt of candidates) {
          if (prevSt.leg.tripId === rt.trip.id) continue;
          const minXfer = getTransferTimeSec(
            index,
            prevSt.stopId,
            stopI.platformStopId,
            prevSt.routeId,
            rt.route.routeId,
            opts?.minBusTransferBufferSec
              ? { minBusTransferBufferSec: opts.minBusTransferBufferSec }
              : undefined,
          );
          if (minXfer === null) continue;
          if (prevSt.arrivalSec + minXfer > stopI.departureSec) continue;

          if (
            !bestPrev ||
            prevSt.firstDepartureSec > bestPrev.firstDepartureSec ||
            (prevSt.firstDepartureSec === bestPrev.firstDepartureSec &&
              (prevSt.totalWaitSec < bestPrev.totalWaitSec ||
                (prevSt.totalWaitSec === bestPrev.totalWaitSec &&
                  prevSt.arrivalSec < bestPrev.arrivalSec)))
          ) {
            bestPrev = prevSt;
          }
        }
        if (!bestPrev) continue;

        const waitAdded = stopI.departureSec - bestPrev.arrivalSec;
        const totalWait = bestPrev.totalWaitSec + waitAdded;
        const maxJ = findCorridorBound(stops, i, 1);
        for (let j = i + 1; j < maxJ; j++) {
          const stopJ = stops[j]!;
          if (stopJ.skipped || stopJ.stationId === stopI.stationId) continue;
          if (stopJ.arrivalSec > maxArrSec) break;
          if (isLastRound && stopJ.stationId !== destination) continue;
          if (hasVisitedForward(bestPrev, stopJ.stationId)) continue;

          const totalStopCount = bestPrev.stopCount + countLegStops(stops, i, j);
          const key = `${stopJ.platformStopId}|${rt.route.routeId}`;
          const existing = roundK.get(key);
          if (
            existing &&
            !isBetterForwardMetrics(
              stopJ.arrivalSec,
              bestPrev.firstDepartureSec,
              totalWait,
              totalStopCount,
              existing,
            )
          ) {
            continue;
          }
          roundK.set(key, {
            arrivalSec: stopJ.arrivalSec,
            firstDepartureSec: bestPrev.firstDepartureSec,
            totalWaitSec: totalWait,
            stopCount: totalStopCount,
            stopId: stopJ.platformStopId,
            stationId: stopJ.stationId,
            routeId: rt.route.routeId,
            leg: buildTripLeg(rt, i, j),
            prev: bestPrev,
          });
        }
      }
    }
    rounds.push(roundK);
  }

  let winner: ForwardState | null = null;
  let winnerRound = 0;
  let bestArrSoFar = Infinity;
  for (let k = 0; k < rounds.length; k++) {
    const round = rounds[k]!;
    let bestAtDest: ForwardState | null = null;
    for (const st of round.values()) {
      if (st.stationId !== destination) continue;
      if (!bestAtDest || isBetterForward(st, bestAtDest)) {
        bestAtDest = st;
      }
    }
    if (bestAtDest && bestAtDest.arrivalSec < bestArrSoFar) {
      bestArrSoFar = bestAtDest.arrivalSec;
      winner = bestAtDest;
      winnerRound = k;
    }
  }

  if (!winner) {
    return null;
  }

  // Tighten multi-leg departures so we don't tell a rider to leave earlier than needed
  if (winnerRound > 0) {
    const tightened = findLatestDeparturePareto(
      index,
      activeTrips,
      origin,
      destination,
      minDepSec,
      winner.arrivalSec,
      winnerRound,
      opts,
    );
    const bestTight = tightened[tightened.length - 1];
    if (bestTight && bestTight[0]!.departureSec >= winner.firstDepartureSec) {
      return bestTight;
    }
  }

  return unwindForwardLegs(winner);
}

/** Plan timetable trips between two stations with realtime overlay support. */
export function planTrip(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: PlanTripParams,
): TripItinerary[] {
  const index = getTransitIndex(data);
  if (!index.stationById.has(params.origin)) {
    throw new Error(`Unknown origin station "${params.origin}"`);
  }
  if (!index.stationById.has(params.destination)) {
    throw new Error(`Unknown destination station "${params.destination}"`);
  }
  if (params.origin === params.destination) {
    return [];
  }

  const mode = params.mode ?? "departAt";
  const maxTransfers = params.maxTransfers ?? DEFAULT_MAX_TRANSFERS;
  const maxResults = params.maxResults ?? DEFAULT_MAX_RESULTS;
  const searchWindowSec = params.searchWindowSec ?? DEFAULT_SEARCH_WINDOW_SEC;
  const fareCategory = params.fareCategory ?? "clipper";
  const includeBus = params.includeBus ?? true;

  if (maxResults <= 0 || maxTransfers < 0 || searchWindowSec <= 0) {
    return [];
  }

  const activeTrips = getActiveResolvedTrips(index, overlay, params.serviceDate, { includeBus });
  const avoidSet =
    params.avoidElevatorOutages && params.avoidTransferStations?.length
      ? new Set(
          params.avoidTransferStations.filter(
            (id) => id !== params.origin && id !== params.destination,
          ),
        )
      : undefined;

  const runSearch = (avoidStations: ReadonlySet<StationId> | undefined): TripItinerary[] => {
    const xferOpts =
      params.minBusTransferBufferSec || (avoidStations && avoidStations.size > 0)
        ? {
            ...(params.minBusTransferBufferSec
              ? { minBusTransferBufferSec: params.minBusTransferBufferSec }
              : {}),
            ...(avoidStations && avoidStations.size > 0
              ? { avoidTransferStations: avoidStations }
              : {}),
          }
        : undefined;
    const results: TripItinerary[] = [];

    if (mode === "departAt") {
      let cursor = params.timeSec;
      const endBound = params.timeSec + searchWindowSec;
      while (results.length < maxResults && cursor <= endBound) {
        const legs = findEarliestArrival(
          index,
          activeTrips,
          params.origin,
          params.destination,
          cursor,
          endBound,
          maxTransfers,
          xferOpts,
        );
        if (!legs) break;
        const itinerary = assembleItinerary(
          index,
          params.serviceDate,
          params.origin,
          params.destination,
          legs,
          fareCategory,
          xferOpts,
        );
        if (!itinerary) break;

        // Drop previously found departures strictly dominated by a later departure
        // arriving at the exact same (or earlier) time with no more transfers.
        while (results.length > 0) {
          const last = results[results.length - 1]!;
          if (
            last.arrivalSec >= itinerary.arrivalSec &&
            last.transferCount >= itinerary.transferCount
          ) {
            results.pop();
          } else {
            break;
          }
        }
        results.push(itinerary);
        cursor = itinerary.departureSec + 1;
      }
      return results.map((it) => ({
        ...it,
        legs: annotateLegsLastTrain(index, overlay, params.serviceDate, it.legs),
      }));
    }

    // mode === "arriveBy"
    let upperArr = params.timeSec;
    const minDep = params.timeSec - searchWindowSec;
    while (results.length < maxResults && upperArr >= minDep) {
      const pareto = findLatestDeparturePareto(
        index,
        activeTrips,
        params.origin,
        params.destination,
        minDep,
        upperArr,
        maxTransfers,
        xferOpts,
      );
      const best = pareto[pareto.length - 1];
      if (!best) break;
      const itinerary = assembleItinerary(
        index,
        params.serviceDate,
        params.origin,
        params.destination,
        best,
        fareCategory,
        xferOpts,
      );
      if (!itinerary) break;

      results.push(itinerary);
      upperArr = itinerary.arrivalSec - 1;
    }
    return results.map((it) => ({
      ...it,
      legs: annotateLegsLastTrain(index, overlay, params.serviceDate, it.legs),
    }));
  };

  if (avoidSet && avoidSet.size > 0) {
    const clean = runSearch(avoidSet);
    if (clean.length > 0) return clean;
  }
  return runSearch(undefined);
}

/**
 * Re-evaluate an existing `TripItinerary` against a fresh `RealtimeOverlay`,
 * returning updated times and whether all legs/transfers remain valid.
 */
export function reevaluateTripItinerary(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  itinerary: TripItinerary,
): { itinerary: TripItinerary | null; valid: boolean } {
  const index = getTransitIndex(data);
  const newLegs: TripLeg[] = [];
  for (const oldLeg of itinerary.legs) {
    const trip = index.tripById.get(oldLeg.tripId);
    if (!trip) return { itinerary: null, valid: false };
    const resolved = resolveTripSchedule(trip, index, overlay, itinerary.serviceDate);
    if (resolved.canceled) return { itinerary: null, valid: false };
    const fromStop = resolved.stops[oldLeg.originStopIndex];
    const toStop = resolved.stops[oldLeg.destinationStopIndex];
    if (
      !fromStop ||
      !toStop ||
      fromStop.skipped ||
      toStop.skipped ||
      hasClosedSkippedStretch(resolved.stops, oldLeg.originStopIndex, oldLeg.destinationStopIndex)
    ) {
      return { itinerary: null, valid: false };
    }
    newLegs.push(buildTripLeg(resolved, oldLeg.originStopIndex, oldLeg.destinationStopIndex));
  }

  const rebuilt = assembleItinerary(
    index,
    itinerary.serviceDate,
    itinerary.origin,
    itinerary.destination,
    newLegs,
    itinerary.fareCategory,
  );
  return {
    itinerary: rebuilt
      ? {
          ...rebuilt,
          legs: annotateLegsLastTrain(index, overlay, itinerary.serviceDate, rebuilt.legs),
        }
      : null,
    valid: rebuilt !== null,
  };
}
