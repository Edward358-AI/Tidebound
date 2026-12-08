import type { StationId } from "@tidebound/bart-data";

import { calculateFare, type FareCategoryKey } from "./fares";
import {
  getTransferInfo,
  getTransitIndex,
  resolveTripSchedule,
  type TransitIndex,
} from "./index-data";
import {
  annotateLegsLastTrain,
  assembleItinerary,
  buildTripLeg,
  buildTripTransfer,
  planTrip,
  reevaluateTripItinerary,
  type TripItinerary,
  type TripLeg,
  type TripTransfer,
} from "./planner";
import { deriveUpcomingStops } from "./positions";
import {
  buildRideLogLeg,
  buildSoloRideReceipt,
  type RideCompletionKind,
  type RideLogEntry,
  type RideLogLeg,
} from "./ride-log";
import {
  BOARDING_LEAD_SEC,
  deriveMissedStopRecovery,
  evaluateLegProgressTick,
  isGhostUnconfirmedLeg,
  TRANSFER_LEAD_SEC,
  UNDO_WINDOW_MS,
  type MissedStopRecovery,
  type OriginEtdEntry,
  type RiderLegStatus,
  type RiderLiveTrainStatus,
  type SyncRiderProgressState,
} from "./sync-progress";
import { reResolveLeg } from "./sync-replan";
import {
  BUS_XFER_OPTS,
  DEFAULT_HYSTERESIS_SEC,
  MIN_BUS_TRANSFER_BUFFER_SEC,
  type SyncBreakReason,
} from "./sync-types";
import { serviceClockToEpochSec, shiftGtfsDate, toServiceClock } from "./time";
import {
  EMPTY_OVERLAY,
  type BartStaticData,
  type RealtimeOverlay,
  type ServiceClock,
} from "./types";

/** Shifts smaller than 60 s update leg times silently without switching away from `ON_TRACK`. */
export const ACTIVE_TRIP_TIME_SHIFT_TOLERANCE_SEC = 60;
/** Minimum arrival-time gain (seconds) before swapping a valid itinerary onto a faster rival train. */
export const ACTIVE_TRIP_HYSTERESIS_SEC = DEFAULT_HYSTERESIS_SEC;
/** Elapsed seconds after final arrival before a reopened session is considered stale (2 hours). */
export const ACTIVE_TRIP_STALE_AFTER_SEC = 7200;

const IMMINENT_RIVAL_SWITCH_MIN_LEAD_SEC = 120;
const SOLO_RIDER_ID = "solo";

export type SyncBreakReasonKind = SyncBreakReason["kind"];

export type ActiveTripPlanStatus =
  | "ON_TRACK"
  | "ADJUSTED"
  | "BROKEN"
  | "NO_SERVICE_REMAINING"
  | "COMPLETED";

export type CompletedLegRecord = RideLogLeg;

export interface ActiveTripSession {
  id: string;
  version: 1;
  serviceDate: string;
  startedAtMs: number;
  originStationId: StationId;
  destinationStationId: StationId;
  fareCategory: FareCategoryKey;
  itinerary: TripItinerary;
  /** Original itinerary's scheduled arrival (seconds) for truthful end-to-end delay tracking across replans. */
  initialScheduledArrivalSec?: number;
  planStatus: ActiveTripPlanStatus;
  lastBreakReason?: SyncBreakReasonKind | null;
  lastChangeSummary?: string | null;
  nextServiceSec?: number | null;
  autoAlarmEnabled: boolean;
  progress: RiderLegStatus;
  activeLegIndex: number;
  boardedTripId: string | null;
  departedLegTripId: string | null;
  previousBoardedTripId: string | null;
  progressUpdatedAtMs: number;
  assumedMissedAtMs: number | null;
  assumedMissedTripId: string | null;
  undoDeadlineMs: number | null;
  quietArrivalSuppressedUntilMs: number | null;
  skippedTripId: string | null;
  skippedOriginStationId: StationId | null;
  skippedDepartureSec: number | null;
  missedStopRecovery: MissedStopRecovery | null;
  liveTrainStatus: RiderLiveTrainStatus | null;
  /** Snapshot of legs actually ridden so far (for accurate receipts after replans/transfers). */
  completedLegs: CompletedLegRecord[];
  /** Standby itinerary computed when entering `ASSUMED_MISSED`, discarded if rider taps Undo. */
  standbyItinerary?: TripItinerary | null;
  /** Pre-switch itinerary saved so `"I actually made it"` can roll back within `UNDO_WINDOW_MS`. */
  rollbackItinerary?: TripItinerary | null;
  rollbackActiveLegIndex?: number | null;
  /** Set once finalized into the Logbook so `/trip` shows the Ride Receipt cleanly. */
  savedReceiptId?: string | null;
}

export interface CreateActiveTripSessionParams {
  id: string;
  itinerary: TripItinerary;
  fareCategory?: FareCategoryKey;
  startedAtMs: number;
  autoAlarmEnabled?: boolean;
  now?: Date | ServiceClock;
}

export interface ReplanActiveTripOptions {
  nowMs?: number;
  etdAtOrigin?: readonly OriginEtdEntry[];
  etdByStation?: Readonly<Record<StationId, readonly OriginEtdEntry[]>>;
  hasLiveEtd?: boolean;
  feedsFresh?: boolean;
  hysteresisSec?: number;
  timeShiftToleranceSec?: number;
  includeBus?: boolean;
  avoidTransferStations?: readonly StationId[];
  avoidElevatorOutages?: boolean;
}

export interface ActiveTripChangedFields {
  departureTime?: boolean;
  arrivalTime?: boolean;
  platform?: boolean;
  route?: boolean;
}

export interface ReplanActiveTripResult {
  session: ActiveTripSession;
  changed: boolean;
  planChanged: boolean;
  maxTimeShiftSec: number;
  changedFields: ActiveTripChangedFields;
  reasons: SyncBreakReason[];
  /** Set when this tick auto-completed the ride (e.g. quiet arrival -> `LIKELY_ARRIVED`). */
  finalizedCompletionKind?: RideCompletionKind;
}

export type StaleActiveTripEvaluation =
  | { status: "active" }
  | { status: "discard" }
  | { status: "auto-finalize"; session: ActiveTripSession; receipt: RideLogEntry };

function resolveNow(now: Date | ServiceClock, nowMsOverride?: number): { clock: ServiceClock; nowMs: number } {
  const clock = toServiceClock(now);
  const nowMs =
    nowMsOverride ?? (now instanceof Date ? now.getTime() : serviceClockToEpochSec(clock) * 1000);
  return { clock, nowMs };
}

/** Project `clock` onto `sessionServiceDate` so post-03:00 AM ticks keep advancing past 86,400 s instead of wrapping backward. */
function projectClockToServiceDate(clock: ServiceClock, sessionServiceDate: string): ServiceClock {
  if (clock.serviceDate === sessionServiceDate) return clock;
  const sessionMidnightEpochSec = serviceClockToEpochSec({
    serviceDate: sessionServiceDate,
    timeSec: 0,
  });
  return {
    serviceDate: sessionServiceDate,
    timeSec: serviceClockToEpochSec(clock) - sessionMidnightEpochSec,
  };
}

function overlayWithExcludedTrips(
  overlay: RealtimeOverlay,
  serviceDate: string,
  excludedTripIds: readonly string[],
): RealtimeOverlay {
  if (excludedTripIds.length === 0) return overlay;
  const trips = { ...overlay.trips };
  for (const tripId of excludedTripIds) {
    trips[tripId] = { tripId, serviceDate, canceled: true };
  }
  return { ...overlay, trips };
}

function appendCompletedLegIfNew(
  data: BartStaticData,
  existing: readonly CompletedLegRecord[],
  leg: TripLeg,
): CompletedLegRecord[] {
  const duplicate = existing.some(
    (l) =>
      l.tripId === leg.tripId &&
      l.originStationId === leg.originStationId &&
      l.destinationStationId === leg.destinationStationId,
  );
  if (duplicate) return [...existing];
  return [...existing, buildRideLogLeg(data, leg)];
}

function isSameRemainingPlan(a: readonly TripLeg[], b: readonly TripLeg[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.tripId !== b[i]!.tripId ||
      a[i]!.originStationId !== b[i]!.originStationId ||
      a[i]!.destinationStationId !== b[i]!.destinationStationId
    ) {
      return false;
    }
  }
  return true;
}

function safeFareCents(
  index: TransitIndex,
  origin: StationId,
  destination: StationId,
  fareCategory: FareCategoryKey,
): { cents: number; category: string } {
  if (origin === destination) return { cents: 0, category: fareCategory };
  try {
    const f = calculateFare(index.data.fares, origin, destination, fareCategory);
    return { cents: f.cents, category: f.category };
  } catch {
    return { cents: 0, category: fareCategory };
  }
}

function spliceRemainingItinerary(
  index: TransitIndex,
  base: TripItinerary,
  legIdx: number,
  replacement: TripItinerary,
  fareCategory: FareCategoryKey,
): TripItinerary {
  if (legIdx <= 0) return replacement;
  const prefixLegs = base.legs.slice(0, legIdx);
  const pastTransfers = base.transfers.slice(0, Math.max(0, legIdx - 1));
  const seamPrev = prefixLegs[prefixLegs.length - 1]!;
  const seamNext = replacement.legs[0]!;
  const seamTransfer =
    buildTripTransfer(index, seamPrev, seamNext, BUS_XFER_OPTS) ??
    base.transfers[legIdx - 1] ?? {
      stationId: seamPrev.destinationStationId,
      fromPlatformStopId: seamPrev.destinationPlatformStopId,
      fromPlatformCode: seamPrev.destinationPlatformCode,
      toPlatformStopId: seamNext.originPlatformStopId,
      toPlatformCode: seamNext.originPlatformCode,
      fromRouteId: seamPrev.routeId,
      toRouteId: seamNext.routeId,
      minTransferSec: 0,
      waitSec: seamNext.departureSec - seamPrev.arrivalSec,
      marginSec: seamNext.departureSec - seamPrev.arrivalSec,
      transferMarginSec: seamNext.departureSec - seamPrev.arrivalSec,
      isCrossPlatform: seamPrev.destinationPlatformStopId === seamNext.originPlatformStopId,
      isTimedTransfer: false,
      incomingDelaySec: Math.max(0, seamPrev.arrivalDelaySec),
      risk: "comfortable" as const,
    };

  const legs = [...prefixLegs, ...replacement.legs];
  const transfers = [...pastTransfers, seamTransfer, ...replacement.transfers];
  const first = legs[0]!;
  const last = legs[legs.length - 1]!;
  const fare = safeFareCents(index, first.originStationId, last.destinationStationId, fareCategory);

  return {
    origin: first.originStationId,
    destination: last.destinationStationId,
    serviceDate: base.serviceDate,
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

function findNextServiceSec(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  origin: StationId,
  destination: StationId,
  serviceDate: string,
  fromSec: number,
  includeBus: boolean,
): number | null {
  if (origin === destination) return null;
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const date = dayOffset === 0 ? serviceDate : shiftGtfsDate(serviceDate, dayOffset);
    const floorSec = dayOffset === 0 ? fromSec : 0;
    const trips = planTrip(data, dayOffset === 0 ? overlay : EMPTY_OVERLAY, {
      origin,
      destination,
      serviceDate: date,
      timeSec: floorSec,
      mode: "departAt",
      maxTransfers: 3,
      maxResults: 1,
      searchWindowSec: 24 * 3600,
      includeBus,
      minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
    });
    if (trips[0]) {
      return trips[0].departureSec;
    }
  }
  return null;
}

function planSingleReplacement(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: {
    origin: StationId;
    destination: StationId;
    serviceDate: string;
    timeSec: number;
    fareCategory: FareCategoryKey;
    excludedTripIds?: readonly string[];
    includeBus?: boolean;
    avoidTransferStations?: readonly StationId[];
    avoidElevatorOutages?: boolean;
  },
): TripItinerary | null {
  if (params.origin === params.destination) return null;
  const searchOverlay = overlayWithExcludedTrips(
    overlay,
    params.serviceDate,
    params.excludedTripIds ?? [],
  );
  const trips = planTrip(data, searchOverlay, {
    origin: params.origin,
    destination: params.destination,
    serviceDate: params.serviceDate,
    timeSec: params.timeSec,
    mode: "departAt",
    maxTransfers: 3,
    maxResults: 1,
    fareCategory: params.fareCategory,
    includeBus: params.includeBus ?? true,
    minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
    ...(params.avoidTransferStations ? { avoidTransferStations: params.avoidTransferStations } : {}),
    ...(params.avoidElevatorOutages !== undefined
      ? { avoidElevatorOutages: params.avoidElevatorOutages }
      : {}),
  });
  return trips[0] ?? null;
}

/**
 * Plan a replacement itinerary while keeping an in-transit rider locked onto `boardedTripId`
 * from their current/upcoming non-skipped stop forward (never teleporting to an earlier train).
 */
function planLockedDownstreamItinerary(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: {
    boardedTripId: string;
    originStopIndex: number;
    preferredExitStopIndex: number;
    destination: StationId;
    serviceDate: string;
    clock: ServiceClock;
    fareCategory: FareCategoryKey;
    includeBus?: boolean;
    avoidTransferStations?: readonly StationId[];
    avoidElevatorOutages?: boolean;
  },
): TripItinerary | null {
  const index = getTransitIndex(data);
  const trip = index.tripById.get(params.boardedTripId);
  if (!trip) return null;
  const rt = resolveTripSchedule(trip, index, overlay, params.serviceDate);
  if (rt.canceled) return null;
  const originStop = rt.stops[params.originStopIndex];
  if (!originStop) return null;

  const upcoming = deriveUpcomingStops(data, overlay, params.boardedTripId, params.clock);
  const upcomingIdx = upcoming?.find((s) => !s.skipped)?.stopIndex;
  let minExitStopIndex: number;
  if (upcomingIdx !== undefined) {
    minExitStopIndex = Math.max(params.originStopIndex + 1, upcomingIdx);
  } else {
    const firstAhead = rt.stops.find(
      (s) => !s.skipped && s.stopIndex > params.originStopIndex && s.arrivalSec >= params.clock.timeSec - 30,
    );
    minExitStopIndex = firstAhead
      ? firstAhead.stopIndex
      : Math.max(params.originStopIndex + 1, Math.min(params.preferredExitStopIndex, rt.stops.length - 1));
  }

  let best: TripItinerary | null = null;
  const isBusLocked = rt.route.kind === "bus";

  for (let exitIdx = minExitStopIndex; exitIdx < rt.stops.length; exitIdx++) {
    const exitStop = rt.stops[exitIdx]!;
    if (exitStop.skipped) continue;

    const lockedLeg = buildTripLeg(rt, params.originStopIndex, exitIdx);
    let candidate: TripItinerary | null = null;

    if (exitStop.stationId === params.destination) {
      candidate = assembleItinerary(
        index,
        params.serviceDate,
        originStop.stationId,
        params.destination,
        [lockedLeg],
        params.fareCategory,
        BUS_XFER_OPTS,
      );
    } else {
      const tails = planTrip(data, overlay, {
        origin: exitStop.stationId,
        destination: params.destination,
        serviceDate: params.serviceDate,
        timeSec: exitStop.arrivalSec + (isBusLocked ? MIN_BUS_TRANSFER_BUFFER_SEC : 0),
        mode: "departAt",
        maxTransfers: 2,
        maxResults: 3,
        fareCategory: params.fareCategory,
        includeBus: params.includeBus ?? true,
        minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
        ...(params.avoidTransferStations ? { avoidTransferStations: params.avoidTransferStations } : {}),
        ...(params.avoidElevatorOutages !== undefined
          ? { avoidElevatorOutages: params.avoidElevatorOutages }
          : {}),
      });
      for (const tail of tails) {
        if (tail.legs[0]?.tripId === lockedLeg.tripId) continue;
        const combined = assembleItinerary(
          index,
          params.serviceDate,
          originStop.stationId,
          params.destination,
          [lockedLeg, ...tail.legs],
          params.fareCategory,
          BUS_XFER_OPTS,
        );
        if (combined) {
          candidate = combined;
          break;
        }
      }
    }

    if (!candidate) continue;
    if (
      !best ||
      candidate.arrivalSec < best.arrivalSec ||
      (candidate.arrivalSec === best.arrivalSec &&
        (candidate.transferCount < best.transferCount ||
          (candidate.transferCount === best.transferCount &&
            exitIdx === params.preferredExitStopIndex)))
    ) {
      best = candidate;
    }
  }

  if (!best) return null;
  return {
    ...best,
    legs: annotateLegsLastTrain(index, overlay, params.serviceDate, best.legs),
  };
}

function findCanceledTrainRecoveryStop(
  data: BartStaticData,
  session: ActiveTripSession,
  activeLeg: TripLeg,
  clock: ServiceClock,
): { stationId: StationId; stopIndex: number } {
  const index = getTransitIndex(data);
  const trip = index.tripById.get(activeLeg.tripId);
  if (!trip) {
    return { stationId: activeLeg.originStationId, stopIndex: activeLeg.originStopIndex };
  }

  const fromIdx = Math.max(0, activeLeg.originStopIndex);
  const toIdx = Math.min(trip.stopTimes.length - 1, activeLeg.destinationStopIndex);

  if (session.liveTrainStatus?.nextStationId) {
    for (let k = fromIdx; k <= toIdx; k++) {
      const stnId = index.platformByIndex[trip.stopTimes[k]![0]]?.stationId;
      if (stnId === session.liveTrainStatus.nextStationId) {
        return { stationId: stnId, stopIndex: k };
      }
    }
  }

  if (clock.timeSec <= activeLeg.departureSec) {
    return { stationId: activeLeg.originStationId, stopIndex: fromIdx };
  }

  // First stop at or ahead of current time along the leg (next reachable evacuation station)
  for (let k = fromIdx + 1; k <= toIdx; k++) {
    const tuple = trip.stopTimes[k]!;
    if (tuple[1] >= clock.timeSec) {
      const stnId = index.platformByIndex[tuple[0]]?.stationId ?? activeLeg.originStationId;
      return { stationId: stnId, stopIndex: k };
    }
  }

  // Fallback to last stop strictly before destination (or origin)
  const fallbackIdx = Math.max(fromIdx, toIdx - 1);
  const fallbackStn = index.platformByIndex[trip.stopTimes[fallbackIdx]![0]]?.stationId ?? activeLeg.originStationId;
  return { stationId: fallbackStn, stopIndex: fallbackIdx };
}

function buildCanceledPartialLeg(
  data: BartStaticData,
  activeLeg: TripLeg,
  recoveryStopIndex: number,
  clock: ServiceClock,
): TripLeg | null {
  if (recoveryStopIndex <= activeLeg.originStopIndex) return null;
  const index = getTransitIndex(data);
  const trip = index.tripById.get(activeLeg.tripId);
  if (!trip) return null;
  const staticResolved = resolveTripSchedule(trip, index, EMPTY_OVERLAY, clock.serviceDate);
  if (recoveryStopIndex >= staticResolved.stops.length) return null;
  const partial = buildTripLeg(staticResolved, activeLeg.originStopIndex, recoveryStopIndex);
  return {
    ...partial,
    departureSec: activeLeg.departureSec,
    departureDelaySec: activeLeg.departureDelaySec,
    arrivalSec: Math.max(activeLeg.departureSec, clock.timeSec),
    arrivalDelaySec: Math.max(activeLeg.departureSec, clock.timeSec) - partial.scheduledArrivalSec,
  };
}

function formatShiftSummary(shiftSec: number): string {
  const mins = Math.max(1, Math.round(Math.abs(shiftSec) / 60));
  return shiftSec >= 0 ? `Times shifted +${mins} min` : `Times shifted ${mins} min earlier`;
}

function initialProgressForLeg(leg: TripLeg, legIdx: number, clock: ServiceClock): RiderLegStatus {
  const leadSec = legIdx > 0 ? TRANSFER_LEAD_SEC : BOARDING_LEAD_SEC;
  return clock.timeSec >= leg.departureSec - leadSec ? "BOARDING_PROMPT" : "WAITING";
}

/** Create a fresh client-side `ActiveTripSession` from a planned `TripItinerary`. */
export function createActiveTripSession(params: CreateActiveTripSessionParams): ActiveTripSession {
  const { itinerary, startedAtMs } = params;
  const firstLeg = itinerary.legs[0];
  const lastLeg = itinerary.legs[itinerary.legs.length - 1];
  const clock = params.now ? toServiceClock(params.now) : null;
  const progress: RiderLegStatus =
    firstLeg && clock ? initialProgressForLeg(firstLeg, 0, clock) : "WAITING";

  return {
    id: params.id,
    version: 1,
    serviceDate: itinerary.serviceDate,
    startedAtMs,
    originStationId: itinerary.origin,
    destinationStationId: itinerary.destination,
    fareCategory: params.fareCategory ?? itinerary.fareCategory,
    itinerary,
    initialScheduledArrivalSec: lastLeg?.scheduledArrivalSec ?? itinerary.arrivalSec,
    planStatus: "ON_TRACK",
    lastBreakReason: null,
    lastChangeSummary: null,
    nextServiceSec: null,
    autoAlarmEnabled: params.autoAlarmEnabled ?? true,
    progress,
    activeLegIndex: 0,
    boardedTripId: null,
    departedLegTripId: null,
    previousBoardedTripId: null,
    progressUpdatedAtMs: startedAtMs,
    assumedMissedAtMs: null,
    assumedMissedTripId: null,
    undoDeadlineMs: null,
    quietArrivalSuppressedUntilMs: null,
    skippedTripId: null,
    skippedOriginStationId: null,
    skippedDepartureSec: null,
    missedStopRecovery: null,
    liveTrainStatus: null,
    completedLegs: [],
    standbyItinerary: null,
    rollbackItinerary: null,
    rollbackActiveLegIndex: null,
    savedReceiptId: null,
  };
}

/** Toggle (or explicitly set) auto stop alarm & pre-boarding push alerts for this ride. */
export function toggleActiveTripAutoAlarm(
  session: ActiveTripSession,
  enabled?: boolean,
): ActiveTripSession {
  return {
    ...session,
    autoAlarmEnabled: enabled ?? !session.autoAlarmEnabled,
  };
}

/** Mark the rider as `BOARDED` on the active leg's train. */
export function markActiveTripBoarded(
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  const activeLeg = session.itinerary.legs[session.activeLegIndex];
  if (!activeLeg || session.planStatus === "COMPLETED") return session;

  return {
    ...session,
    progress: "BOARDED",
    boardedTripId: activeLeg.tripId,
    departedLegTripId: null,
    assumedMissedAtMs: null,
    assumedMissedTripId: null,
    standbyItinerary: null,
    rollbackItinerary: null,
    rollbackActiveLegIndex: null,
    skippedTripId: null,
    skippedOriginStationId: null,
    skippedDepartureSec: null,
    missedStopRecovery: null,
    undoDeadlineMs: nowMs + UNDO_WINDOW_MS,
    progressUpdatedAtMs: nowMs,
    planStatus: "ON_TRACK",
    lastBreakReason: null,
    lastChangeSummary: null,
  };
}

/** Revert `"Not on this train?"` within `UNDO_WINDOW_MS`. */
export function undoActiveTripBoarded(
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  if (session.progress !== "BOARDED" && session.progress !== "ARRIVAL_PROMPT") {
    return session;
  }
  if (session.undoDeadlineMs != null && nowMs > session.undoDeadlineMs) {
    return session;
  }
  return {
    ...session,
    progress: "BOARDING_PROMPT",
    boardedTripId: null,
    departedLegTripId: null,
    liveTrainStatus: null,
    undoDeadlineMs: null,
    progressUpdatedAtMs: nowMs,
  };
}

/**
 * Commit a missed train (`"Missed"` / `"Switch to next train"`), preserving a 5-min
 * rollback snapshot so `"I actually made it"` can still restore the original train.
 */
export function markActiveTripMissed(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  now: Date | ServiceClock,
  options?: Pick<
    ReplanActiveTripOptions,
    "nowMs" | "includeBus" | "avoidTransferStations" | "avoidElevatorOutages"
  >,
): ActiveTripSession {
  if (session.planStatus === "COMPLETED") return session;
  const { clock: rawClock, nowMs } = resolveNow(now, options?.nowMs);
  const clock = projectClockToServiceDate(rawClock, session.serviceDate);
  const legIdx = Math.min(Math.max(0, session.activeLegIndex), Math.max(0, session.itinerary.legs.length - 1));
  const activeLeg = session.itinerary.legs[legIdx];
  if (!activeLeg) return session;

  const index = getTransitIndex(data);
  const missedTripId = session.assumedMissedTripId ?? activeLeg.tripId;
  const excluded = [missedTripId];
  if (session.skippedTripId && !excluded.includes(session.skippedTripId)) {
    excluded.push(session.skippedTripId);
  }

  let validatedStandby: TripItinerary | null = null;
  if (session.standbyItinerary) {
    const checked = reevaluateTripItinerary(data, overlay, session.standbyItinerary);
    const standbyLeg0 = checked.itinerary?.legs[0];
    if (
      checked.valid &&
      checked.itinerary &&
      standbyLeg0 &&
      standbyLeg0.departureSec >= clock.timeSec &&
      !excluded.includes(standbyLeg0.tripId)
    ) {
      validatedStandby = checked.itinerary;
    }
  }

  const replacement =
    validatedStandby ??
    planSingleReplacement(data, overlay, {
      origin: activeLeg.originStationId,
      destination: session.destinationStationId,
      serviceDate: session.serviceDate,
      timeSec: clock.timeSec,
      fareCategory: session.fareCategory,
      excludedTripIds: excluded,
      includeBus: options?.includeBus,
      avoidTransferStations: options?.avoidTransferStations,
      avoidElevatorOutages: options?.avoidElevatorOutages,
    });

  const undoDeadlineMs = session.undoDeadlineMs ?? nowMs + UNDO_WINDOW_MS;

  if (!replacement) {
    const nextServiceSec = findNextServiceSec(
      data,
      overlay,
      activeLeg.originStationId,
      session.destinationStationId,
      session.serviceDate,
      clock.timeSec,
      options?.includeBus ?? true,
    );
    return {
      ...session,
      progress: "MISSED",
      boardedTripId: null,
      departedLegTripId: null,
      liveTrainStatus: null,
      assumedMissedTripId: missedTripId,
      standbyItinerary: null,
      rollbackItinerary: session.rollbackItinerary ?? session.itinerary,
      rollbackActiveLegIndex: session.rollbackActiveLegIndex ?? legIdx,
      undoDeadlineMs,
      planStatus: "NO_SERVICE_REMAINING",
      nextServiceSec,
      lastChangeSummary: "Missed train — no remaining trains today",
      progressUpdatedAtMs: nowMs,
    };
  }

  const nextItinerary = spliceRemainingItinerary(
    index,
    session.itinerary,
    legIdx,
    replacement,
    session.fareCategory,
  );
  const newActiveLeg = nextItinerary.legs[legIdx]!;
  return {
    ...session,
    itinerary: nextItinerary,
    progress: initialProgressForLeg(newActiveLeg, legIdx, clock),
    boardedTripId: null,
    departedLegTripId: null,
    liveTrainStatus: null,
    assumedMissedAtMs: null,
    assumedMissedTripId: missedTripId,
    standbyItinerary: null,
    rollbackItinerary: session.rollbackItinerary ?? session.itinerary,
    rollbackActiveLegIndex: session.rollbackActiveLegIndex ?? legIdx,
    undoDeadlineMs,
    planStatus: "ADJUSTED",
    nextServiceSec: null,
    lastChangeSummary: "Switched to next train",
    progressUpdatedAtMs: nowMs,
  };
}

/**
 * `"I actually made it"` — cancels `ASSUMED_MISSED` during grace OR rolls back a standby
 * switch within `UNDO_WINDOW_MS`, locking the rider as `BOARDED` onto the original train.
 */
export function undoActiveTripMissed(
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  const canUndoGrace = session.progress === "ASSUMED_MISSED";
  const canUndoAfterSwitch =
    session.assumedMissedTripId != null &&
    session.rollbackItinerary != null &&
    session.undoDeadlineMs != null &&
    nowMs <= session.undoDeadlineMs;

  if (!canUndoGrace && !canUndoAfterSwitch) {
    return session;
  }
  if (session.undoDeadlineMs != null && nowMs > session.undoDeadlineMs) {
    return session;
  }

  const restoredItinerary = session.rollbackItinerary ?? session.itinerary;
  const restoredLegIdx = session.rollbackActiveLegIndex ?? session.activeLegIndex;
  const restoredLeg = restoredItinerary.legs[restoredLegIdx];
  const boardedTripId = session.assumedMissedTripId ?? restoredLeg?.tripId ?? null;
  if (!boardedTripId) return session;

  return {
    ...session,
    itinerary: restoredItinerary,
    activeLegIndex: restoredLegIdx,
    progress: "BOARDED",
    boardedTripId,
    departedLegTripId: null,
    assumedMissedAtMs: null,
    assumedMissedTripId: null,
    standbyItinerary: null,
    rollbackItinerary: null,
    rollbackActiveLegIndex: null,
    undoDeadlineMs: nowMs + UNDO_WINDOW_MS,
    planStatus: "ON_TRACK",
    lastBreakReason: null,
    lastChangeSummary: null,
    nextServiceSec: null,
    progressUpdatedAtMs: nowMs,
  };
}

/** `"Skip this train"` before `T - 10 min`: excludes current leg's train and picks the next departure. */
export function skipActiveTripTrain(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  now: Date | ServiceClock,
  options?: Pick<
    ReplanActiveTripOptions,
    "nowMs" | "includeBus" | "avoidTransferStations" | "avoidElevatorOutages"
  >,
): ActiveTripSession {
  if (session.planStatus === "COMPLETED") return session;
  const { clock, nowMs } = resolveNow(now, options?.nowMs);
  const legIdx = Math.min(Math.max(0, session.activeLegIndex), Math.max(0, session.itinerary.legs.length - 1));
  const activeLeg = session.itinerary.legs[legIdx];
  if (!activeLeg) return session;

  const index = getTransitIndex(data);
  const replacement = planSingleReplacement(data, overlay, {
    origin: activeLeg.originStationId,
    destination: session.destinationStationId,
    serviceDate: session.serviceDate,
    timeSec: Math.max(clock.timeSec, activeLeg.departureSec),
    fareCategory: session.fareCategory,
    excludedTripIds: [activeLeg.tripId],
    includeBus: options?.includeBus,
    avoidTransferStations: options?.avoidTransferStations,
    avoidElevatorOutages: options?.avoidElevatorOutages,
  });

  if (!replacement) {
    const nextServiceSec = findNextServiceSec(
      data,
      overlay,
      activeLeg.originStationId,
      session.destinationStationId,
      session.serviceDate,
      clock.timeSec,
      options?.includeBus ?? true,
    );
    return {
      ...session,
      skippedTripId: activeLeg.tripId,
      skippedOriginStationId: activeLeg.originStationId,
      skippedDepartureSec: activeLeg.departureSec,
      planStatus: "NO_SERVICE_REMAINING",
      nextServiceSec,
      lastChangeSummary: "No later trains remaining today",
      progressUpdatedAtMs: nowMs,
    };
  }

  const nextItinerary = spliceRemainingItinerary(
    index,
    session.itinerary,
    legIdx,
    replacement,
    session.fareCategory,
  );
  const newActiveLeg = nextItinerary.legs[legIdx]!;
  return {
    ...session,
    itinerary: nextItinerary,
    progress: initialProgressForLeg(newActiveLeg, legIdx, clock),
    skippedTripId: activeLeg.tripId,
    skippedOriginStationId: activeLeg.originStationId,
    skippedDepartureSec: activeLeg.departureSec,
    planStatus: "ON_TRACK",
    nextServiceSec: null,
    lastChangeSummary: null,
    progressUpdatedAtMs: nowMs,
  };
}

/** `"Still on the first train?"` within `UNDO_WINDOW_MS` after a transfer auto-advance. */
export function undoActiveTripTransfer(
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  if (
    session.activeLegIndex <= 0 ||
    !session.previousBoardedTripId ||
    (session.undoDeadlineMs != null && nowMs > session.undoDeadlineMs)
  ) {
    return session;
  }
  const prevIdx = session.activeLegIndex - 1;
  const completedLegs = [...session.completedLegs];
  if (completedLegs[completedLegs.length - 1]?.tripId === session.previousBoardedTripId) {
    completedLegs.pop();
  }
  return {
    ...session,
    activeLegIndex: prevIdx,
    progress: "BOARDED",
    boardedTripId: session.previousBoardedTripId,
    departedLegTripId: session.previousBoardedTripId,
    previousBoardedTripId: null,
    completedLegs,
    undoDeadlineMs: null,
    progressUpdatedAtMs: nowMs,
  };
}

/** Mark the trip as `ARRIVED` / `COMPLETED` and snapshot the final leg into `completedLegs`. */
export function markActiveTripArrived(
  data: BartStaticData,
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  const activeLeg = session.itinerary.legs[session.activeLegIndex];
  const completedLegs = activeLeg
    ? appendCompletedLegIfNew(data, session.completedLegs, activeLeg)
    : [...session.completedLegs];

  return {
    ...session,
    progress: "ARRIVED",
    planStatus: "COMPLETED",
    boardedTripId: null,
    departedLegTripId: null,
    liveTrainStatus: null,
    missedStopRecovery: null,
    standbyItinerary: null,
    rollbackItinerary: null,
    rollbackActiveLegIndex: null,
    undoDeadlineMs: null,
    completedLegs,
    progressUpdatedAtMs: nowMs,
  };
}

/**
 * Trigger overshoot recovery (`"Missed stop"` / `"Oops, missed my stop"`), supporting
 * `ARRIVAL_PROMPT`, `BOARDED`, `LIKELY_ARRIVED` (5-min undo), and post-transfer auto-advance.
 */
export function markActiveTripMissedStop(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  now: Date | ServiceClock,
  nowMsOverride?: number,
): ActiveTripSession {
  const { clock: rawClock, nowMs } = resolveNow(now, nowMsOverride);
  if (session.progress === "ARRIVED") return session;
  if (
    session.progress === "LIKELY_ARRIVED" &&
    session.undoDeadlineMs != null &&
    nowMs > session.undoDeadlineMs
  ) {
    return session;
  }
  const clock = projectClockToServiceDate(rawClock, session.serviceDate);

  // Post-transfer overshoot within undo window: roll back onto previous leg's train
  const rollingBackTransfer =
    session.activeLegIndex > 0 &&
    session.previousBoardedTripId != null &&
    session.progress !== "BOARDED" &&
    session.progress !== "ARRIVAL_PROMPT" &&
    session.progress !== "LIKELY_ARRIVED" &&
    (session.undoDeadlineMs == null || nowMs <= session.undoDeadlineMs);

  const legIdx = rollingBackTransfer
    ? session.activeLegIndex - 1
    : Math.min(Math.max(0, session.activeLegIndex), Math.max(0, session.itinerary.legs.length - 1));
  const targetLeg = session.itinerary.legs[legIdx];
  if (!targetLeg) return session;

  const tripId = rollingBackTransfer
    ? session.previousBoardedTripId!
    : session.boardedTripId ?? session.previousBoardedTripId ?? targetLeg.tripId;
  const recovery = deriveMissedStopRecovery(data, overlay, tripId, targetLeg.destinationStationId, clock);

  const completedLegs = [...session.completedLegs];
  if (
    (rollingBackTransfer || session.progress === "LIKELY_ARRIVED") &&
    completedLegs[completedLegs.length - 1]?.tripId === targetLeg.tripId
  ) {
    completedLegs.pop();
  }

  return {
    ...session,
    activeLegIndex: legIdx,
    progress: "MISSED_STOP",
    planStatus: "ADJUSTED",
    boardedTripId: tripId,
    departedLegTripId: tripId,
    previousBoardedTripId: null,
    missedStopRecovery: recovery,
    completedLegs,
    quietArrivalSuppressedUntilMs: nowMs + UNDO_WINDOW_MS,
    undoDeadlineMs: null,
    lastChangeSummary: recovery
      ? `Missed stop — exit at ${recovery.overshootStationId} for return train`
      : "Missed stop — check next return train",
    progressUpdatedAtMs: nowMs,
  };
}

/** Change the trip's destination mid-ride; locks onto `boardedTripId` if already on a train. */
export function changeActiveTripDestination(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  newDestination: StationId,
  now: Date | ServiceClock,
  options?: Pick<
    ReplanActiveTripOptions,
    "nowMs" | "includeBus" | "avoidTransferStations" | "avoidElevatorOutages"
  >,
): ActiveTripSession {
  if (session.planStatus === "COMPLETED" || newDestination === session.destinationStationId) {
    return session;
  }
  const { clock: rawClock, nowMs } = resolveNow(now, options?.nowMs);
  const clock = projectClockToServiceDate(rawClock, session.serviceDate);
  const index = getTransitIndex(data);
  const legIdx = Math.min(Math.max(0, session.activeLegIndex), Math.max(0, session.itinerary.legs.length - 1));
  const activeLeg = session.itinerary.legs[legIdx];
  if (!activeLeg) return session;

  const isBoarded =
    (session.progress === "BOARDED" || session.progress === "ARRIVAL_PROMPT") &&
    session.boardedTripId != null;

  const replacement = isBoarded
    ? planLockedDownstreamItinerary(data, overlay, {
        boardedTripId: session.boardedTripId!,
        originStopIndex: activeLeg.originStopIndex,
        preferredExitStopIndex: activeLeg.destinationStopIndex,
        destination: newDestination,
        serviceDate: session.serviceDate,
        clock,
        fareCategory: session.fareCategory,
        includeBus: options?.includeBus,
        avoidTransferStations: options?.avoidTransferStations,
        avoidElevatorOutages: options?.avoidElevatorOutages,
      })
    : planSingleReplacement(data, overlay, {
        origin: activeLeg.originStationId,
        destination: newDestination,
        serviceDate: session.serviceDate,
        timeSec: clock.timeSec,
        fareCategory: session.fareCategory,
        includeBus: options?.includeBus,
        avoidTransferStations: options?.avoidTransferStations,
        avoidElevatorOutages: options?.avoidElevatorOutages,
      });

  if (!replacement) {
    const fallbackOrigin = isBoarded ? activeLeg.destinationStationId : activeLeg.originStationId;
    const nextServiceSec = findNextServiceSec(
      data,
      overlay,
      fallbackOrigin,
      newDestination,
      session.serviceDate,
      clock.timeSec,
      options?.includeBus ?? true,
    );
    return {
      ...session,
      destinationStationId: newDestination,
      planStatus: "NO_SERVICE_REMAINING",
      nextServiceSec,
      lastChangeSummary: "No remaining trains to new destination",
      progressUpdatedAtMs: nowMs,
    };
  }

  const nextItinerary = spliceRemainingItinerary(
    index,
    session.itinerary,
    legIdx,
    replacement,
    session.fareCategory,
  );
  const newActiveLeg = nextItinerary.legs[legIdx]!;
  const lastLeg = nextItinerary.legs[nextItinerary.legs.length - 1]!;
  return {
    ...session,
    destinationStationId: newDestination,
    itinerary: nextItinerary,
    initialScheduledArrivalSec: lastLeg.scheduledArrivalSec,
    progress: isBoarded ? session.progress : initialProgressForLeg(newActiveLeg, legIdx, clock),
    planStatus: "ON_TRACK",
    lastBreakReason: null,
    lastChangeSummary: null,
    nextServiceSec: null,
    assumedMissedAtMs: null,
    assumedMissedTripId: null,
    skippedTripId: null,
    skippedOriginStationId: null,
    skippedDepartureSec: null,
    missedStopRecovery: null,
    standbyItinerary: null,
    rollbackItinerary: null,
    rollbackActiveLegIndex: null,
    progressUpdatedAtMs: nowMs,
  };
}

/**
 * Evaluate and continuously replan an `ActiveTripSession` against a fresh `RealtimeOverlay`
 * and clock tick (`docs/ACTIVE-TRIP.md` §2.3 & §5).
 */
export function replanActiveTrip(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  now: Date | ServiceClock,
  options?: ReplanActiveTripOptions,
): ReplanActiveTripResult {
  if (session.planStatus === "COMPLETED") {
    return {
      session,
      changed: false,
      planChanged: false,
      maxTimeShiftSec: 0,
      changedFields: {},
      reasons: [],
    };
  }

  const index = getTransitIndex(data);
  const { clock: rawClock, nowMs } = resolveNow(now, options?.nowMs);
  const clock = projectClockToServiceDate(rawClock, session.serviceDate);
  const feedsFresh = options?.feedsFresh ?? Object.keys(overlay.trips).length > 0;
  const hasLiveEtd = options?.hasLiveEtd ?? Boolean(options?.etdAtOrigin || options?.etdByStation);
  const hysteresisSec = options?.hysteresisSec ?? ACTIVE_TRIP_HYSTERESIS_SEC;
  const timeShiftToleranceSec =
    options?.timeShiftToleranceSec ?? ACTIVE_TRIP_TIME_SHIFT_TOLERANCE_SEC;
  const includeBus = options?.includeBus ?? true;

  const legIdx = Math.min(Math.max(0, session.activeLegIndex), Math.max(0, session.itinerary.legs.length - 1));
  const prefixLegs = session.itinerary.legs.slice(0, legIdx);
  const remainingOldLegs = session.itinerary.legs.slice(legIdx);
  const isBoarded =
    (session.progress === "BOARDED" || session.progress === "ARRIVAL_PROMPT") &&
    session.boardedTripId != null;

  // 1. Re-resolve remaining legs from activeLegIndex onward & check ghost legs
  const reasons: SyncBreakReason[] = [];
  const resolvedRemainingRaw = remainingOldLegs.map((oldLeg, offset) => {
    const legReasons: SyncBreakReason[] = [];
    const resolved = reResolveLeg(
      oldLeg,
      SOLO_RIDER_ID,
      session.serviceDate,
      index,
      overlay,
      legReasons,
    );
    const isBoardedLeg = isBoarded && offset === 0;
    for (const r of legReasons) {
      // Already boarded past origin: a noisy feed flagging the departed origin stop skipped shouldn't break the ride
      if (isBoardedLeg && r.kind === "STOP_SKIPPED" && r.stationId === oldLeg.originStationId) {
        continue;
      }
      reasons.push(r);
    }
    if (!isBoardedLeg) {
      const legEtd =
        options?.etdByStation?.[resolved.originStationId] ??
        (offset === 0 ? options?.etdAtOrigin : undefined);
      if (isGhostUnconfirmedLeg(data, overlay, legEtd, resolved, clock, feedsFresh, hasLiveEtd)) {
        reasons.push({
          riderId: SOLO_RIDER_ID,
          kind: "TRIP_UNCONFIRMED_LIVE",
          stationId: resolved.originStationId,
          tripId: resolved.tripId,
          message: `Scheduled trip ${resolved.tripId} is not confirmed in live feeds`,
        });
      }
    }
    return resolved;
  });

  const resolvedRemaining = annotateLegsLastTrain(
    index,
    overlay,
    session.serviceDate,
    resolvedRemainingRaw,
  );
  const newLegs = [...prefixLegs, ...resolvedRemaining];

  // Recompute active/upcoming transfers (preserving T-35 metadata and MIN_BUS_TRANSFER_BUFFER_SEC)
  const newTransfers: TripTransfer[] = session.itinerary.transfers.slice(0, legIdx);
  for (let i = legIdx; i < newLegs.length - 1; i++) {
    const prev = newLegs[i]!;
    const next = newLegs[i + 1]!;
    const built = buildTripTransfer(index, prev, next, BUS_XFER_OPTS);
    if (built) {
      newTransfers.push(built);
    } else {
      const info = getTransferInfo(
        index,
        prev.destinationPlatformStopId,
        next.originPlatformStopId,
        prev.routeId,
        next.routeId,
        BUS_XFER_OPTS,
      );
      const waitSec = next.departureSec - prev.arrivalSec;
      const marginSec = info === null ? -1 : waitSec - info.minTransferSec;
      reasons.push({
        riderId: SOLO_RIDER_ID,
        kind: "MISSED_TRANSFER",
        stationId: prev.destinationStationId,
        tripId: next.tripId,
        marginSec,
        message: `Missed transfer at ${prev.destinationStationId} onto trip ${next.tripId} (margin ${marginSec}s)`,
      });
      newTransfers.push({
        stationId: prev.destinationStationId,
        fromPlatformStopId: prev.destinationPlatformStopId,
        fromPlatformCode: prev.destinationPlatformCode,
        toPlatformStopId: next.originPlatformStopId,
        toPlatformCode: next.originPlatformCode,
        fromRouteId: prev.routeId,
        toRouteId: next.routeId,
        minTransferSec: info?.minTransferSec ?? 0,
        waitSec,
        marginSec,
        transferMarginSec: marginSec,
        isCrossPlatform: info?.isCrossPlatform ?? false,
        isTimedTransfer: info?.isTimedTransfer ?? false,
        incomingDelaySec: Math.max(0, prev.arrivalDelaySec),
        risk: "at-risk",
      });
    }
  }

  const firstLeg = newLegs[0]!;
  const lastLeg = newLegs[newLegs.length - 1]!;
  const updatedItinerary: TripItinerary = {
    ...session.itinerary,
    legs: newLegs,
    transfers: newTransfers,
    departureSec: firstLeg.departureSec,
    arrivalSec: lastLeg.arrivalSec,
    durationSec: lastLeg.arrivalSec - firstLeg.departureSec,
    transferCount: newTransfers.length,
  };

  let maxTimeShiftSec = 0;
  let signedArrivalShiftSec = updatedItinerary.arrivalSec - session.itinerary.arrivalSec;
  const changedFields: ActiveTripChangedFields = {};
  for (let i = 0; i < remainingOldLegs.length; i++) {
    const o = remainingOldLegs[i]!;
    const n = resolvedRemaining[i]!;
    const depDelta = Math.abs(n.departureSec - o.departureSec);
    const arrDelta = Math.abs(n.arrivalSec - o.arrivalSec);
    maxTimeShiftSec = Math.max(maxTimeShiftSec, depDelta, arrDelta);
    if (depDelta >= timeShiftToleranceSec) changedFields.departureTime = true;
    if (arrDelta >= timeShiftToleranceSec) changedFields.arrivalTime = true;
    if (
      n.originPlatformCode !== o.originPlatformCode ||
      n.destinationPlatformCode !== o.destinationPlatformCode
    ) {
      changedFields.platform = true;
    }
  }

  let workingSession: ActiveTripSession = {
    ...session,
    itinerary: updatedItinerary,
  };
  let planChanged = false;
  const activeLeg = updatedItinerary.legs[legIdx]!;

  // 2. Broken-trip handling
  if (reasons.length > 0) {
    const primaryReason = reasons[0]!;
    const boardedCanceled =
      isBoarded &&
      reasons.some((r) => r.kind === "TRIP_CANCELED" && r.tripId === session.boardedTripId);

    if (boardedCanceled) {
      // Canceled train while BOARDED -> evacuate at last/next reachable station, reset to WAITING, replan
      const recovery = findCanceledTrainRecoveryStop(data, session, activeLeg, clock);
      const partialLeg = buildCanceledPartialLeg(data, activeLeg, recovery.stopIndex, clock);
      const completedLegs = partialLeg
        ? appendCompletedLegIfNew(data, session.completedLegs, partialLeg)
        : [...session.completedLegs];

      const replacement = planSingleReplacement(data, overlay, {
        origin: recovery.stationId,
        destination: session.destinationStationId,
        serviceDate: session.serviceDate,
        timeSec: clock.timeSec,
        fareCategory: session.fareCategory,
        excludedTripIds: [activeLeg.tripId],
        includeBus,
        avoidTransferStations: options?.avoidTransferStations,
        avoidElevatorOutages: options?.avoidElevatorOutages,
      });

      if (replacement) {
        const repLeg0 = replacement.legs[0]!;
        const stationName = index.stationById.get(recovery.stationId)?.name ?? recovery.stationId;
        workingSession = {
          ...workingSession,
          itinerary: replacement,
          activeLegIndex: 0,
          progress: initialProgressForLeg(repLeg0, 0, clock),
          boardedTripId: null,
          departedLegTripId: null,
          liveTrainStatus: null,
          completedLegs,
          planStatus: "ADJUSTED",
          lastBreakReason: "TRIP_CANCELED",
          lastChangeSummary: `Train canceled — rerouted from ${stationName}`,
          nextServiceSec: null,
          progressUpdatedAtMs: nowMs,
        };
        planChanged = true;
        changedFields.route = true;
        changedFields.departureTime = true;
        changedFields.arrivalTime = true;
        changedFields.platform = true;
      } else {
        const nextServiceSec = findNextServiceSec(
          data,
          overlay,
          recovery.stationId,
          session.destinationStationId,
          session.serviceDate,
          clock.timeSec,
          includeBus,
        );
        workingSession = {
          ...workingSession,
          boardedTripId: null,
          departedLegTripId: null,
          liveTrainStatus: null,
          progress: "WAITING",
          completedLegs,
          planStatus: "NO_SERVICE_REMAINING",
          lastBreakReason: "TRIP_CANCELED",
          lastChangeSummary: "Train canceled — no remaining trains today",
          nextServiceSec,
          progressUpdatedAtMs: nowMs,
        };
      }
    } else if (isBoarded) {
      // Already BOARDED on a still-running leg whose downstream transfer/stop broke -> lock current trip & replan downstream
      const replacement = planLockedDownstreamItinerary(data, overlay, {
        boardedTripId: session.boardedTripId!,
        originStopIndex: activeLeg.originStopIndex,
        preferredExitStopIndex: activeLeg.destinationStopIndex,
        destination: session.destinationStationId,
        serviceDate: session.serviceDate,
        clock,
        fareCategory: session.fareCategory,
        includeBus,
        avoidTransferStations: options?.avoidTransferStations,
        avoidElevatorOutages: options?.avoidElevatorOutages,
      });

      if (replacement) {
        const spliced = spliceRemainingItinerary(
          index,
          updatedItinerary,
          legIdx,
          replacement,
          session.fareCategory,
        );
        workingSession = {
          ...workingSession,
          itinerary: spliced,
          planStatus: "ADJUSTED",
          lastBreakReason: primaryReason.kind,
          lastChangeSummary: "Downstream connection updated — stay on current train",
          nextServiceSec: null,
          progressUpdatedAtMs: nowMs,
        };
        planChanged = true;
        changedFields.route = true;
        changedFields.arrivalTime = true;
        changedFields.platform = true;
      } else {
        const nextServiceSec = findNextServiceSec(
          data,
          overlay,
          activeLeg.destinationStationId,
          session.destinationStationId,
          session.serviceDate,
          clock.timeSec,
          includeBus,
        );
        workingSession = {
          ...workingSession,
          planStatus: "NO_SERVICE_REMAINING",
          lastBreakReason: primaryReason.kind,
          lastChangeSummary: "Connection broken — no remaining trains today",
          nextServiceSec,
          progressUpdatedAtMs: nowMs,
        };
      }
    } else {
      // Not boarded -> replan remaining legs from activeLeg.originStationId excluding broken/skipped trips
      const excludedIds = new Set<string>();
      if (session.skippedTripId) excludedIds.add(session.skippedTripId);
      for (const r of reasons) {
        if (
          r.tripId &&
          (r.kind === "TRIP_CANCELED" || r.kind === "TRIP_UNCONFIRMED_LIVE" || r.kind === "STOP_SKIPPED")
        ) {
          excludedIds.add(r.tripId);
        }
      }
      const replacement = planSingleReplacement(data, overlay, {
        origin: activeLeg.originStationId,
        destination: session.destinationStationId,
        serviceDate: session.serviceDate,
        timeSec: clock.timeSec,
        fareCategory: session.fareCategory,
        excludedTripIds: Array.from(excludedIds),
        includeBus,
        avoidTransferStations: options?.avoidTransferStations,
        avoidElevatorOutages: options?.avoidElevatorOutages,
      });

      if (replacement) {
        const spliced = spliceRemainingItinerary(
          index,
          updatedItinerary,
          legIdx,
          replacement,
          session.fareCategory,
        );
        const newActiveLeg = spliced.legs[legIdx]!;
        workingSession = {
          ...workingSession,
          itinerary: spliced,
          progress:
            workingSession.progress === "MISSED"
              ? initialProgressForLeg(newActiveLeg, legIdx, clock)
              : workingSession.progress,
          planStatus: "ADJUSTED",
          lastBreakReason: primaryReason.kind,
          lastChangeSummary: "Rerouted onto next available train",
          nextServiceSec: null,
          progressUpdatedAtMs: nowMs,
        };
        planChanged = true;
        changedFields.route = true;
        changedFields.departureTime = true;
        changedFields.arrivalTime = true;
        changedFields.platform = true;
      } else {
        const nextServiceSec = findNextServiceSec(
          data,
          overlay,
          activeLeg.originStationId,
          session.destinationStationId,
          session.serviceDate,
          clock.timeSec,
          includeBus,
        );
        workingSession = {
          ...workingSession,
          planStatus: "NO_SERVICE_REMAINING",
          lastBreakReason: primaryReason.kind,
          lastChangeSummary: "No remaining trains today",
          nextServiceSec,
          progressUpdatedAtMs: nowMs,
        };
      }
    }
  } else {
    // 3. Not broken -> check rival improvement (>= hysteresisSec) only once a >= tolerance shift occurs
    const onFinalLegBoarded = isBoarded && legIdx >= updatedItinerary.legs.length - 1;
    let rival: TripItinerary | null = null;
    if (
      maxTimeShiftSec >= timeShiftToleranceSec &&
      !onFinalLegBoarded &&
      workingSession.progress !== "MISSED_STOP"
    ) {
      if (isBoarded) {
        rival = planLockedDownstreamItinerary(data, overlay, {
          boardedTripId: session.boardedTripId!,
          originStopIndex: activeLeg.originStopIndex,
          preferredExitStopIndex: activeLeg.destinationStopIndex,
          destination: session.destinationStationId,
          serviceDate: session.serviceDate,
          clock,
          fareCategory: session.fareCategory,
          includeBus,
          avoidTransferStations: options?.avoidTransferStations,
          avoidElevatorOutages: options?.avoidElevatorOutages,
        });
      } else if (workingSession.progress !== "ASSUMED_MISSED") {
        // Respect the rider's chosen departure floor so a minor delay never jumps onto an earlier train
        const rivalMinDepSec = Math.max(clock.timeSec, activeLeg.scheduledDepartureSec);
        rival = planSingleReplacement(data, overlay, {
          origin: activeLeg.originStationId,
          destination: session.destinationStationId,
          serviceDate: session.serviceDate,
          timeSec: rivalMinDepSec,
          fareCategory: session.fareCategory,
          excludedTripIds: session.skippedTripId ? [session.skippedTripId] : undefined,
          includeBus,
          avoidTransferStations: options?.avoidTransferStations,
          avoidElevatorOutages: options?.avoidElevatorOutages,
        });
      }
    }

    const rivalCandidate = rival
      ? spliceRemainingItinerary(index, updatedItinerary, legIdx, rival, session.fareCategory)
      : null;
    const rivalDiffers =
      rivalCandidate !== null &&
      !isSameRemainingPlan(updatedItinerary.legs.slice(legIdx), rivalCandidate.legs.slice(legIdx));
    const rivalLeadSec = rivalCandidate?.legs[legIdx]
      ? rivalCandidate.legs[legIdx]!.departureSec - clock.timeSec
      : Infinity;
    const imminentSwitchBlocked = !isBoarded && rivalLeadSec < IMMINENT_RIVAL_SWITCH_MIN_LEAD_SEC;
    const arrivalGainSec = rivalCandidate ? updatedItinerary.arrivalSec - rivalCandidate.arrivalSec : 0;

    if (rivalCandidate && rivalDiffers && !imminentSwitchBlocked && arrivalGainSec >= hysteresisSec) {
      const savedMin = Math.max(1, Math.round(arrivalGainSec / 60));
      workingSession = {
        ...workingSession,
        itinerary: rivalCandidate,
        planStatus: "ADJUSTED",
        lastBreakReason: null,
        lastChangeSummary: `Switched to faster train · saves ${savedMin} min`,
        nextServiceSec: null,
      };
      planChanged = true;
      changedFields.route = true;
      changedFields.departureTime = true;
      changedFields.arrivalTime = true;
      changedFields.platform = true;
      signedArrivalShiftSec = rivalCandidate.arrivalSec - session.itinerary.arrivalSec;
    } else if (maxTimeShiftSec >= timeShiftToleranceSec) {
      workingSession = {
        ...workingSession,
        planStatus: "ADJUSTED",
        lastBreakReason: null,
        lastChangeSummary: formatShiftSummary(signedArrivalShiftSec || maxTimeShiftSec),
        nextServiceSec: null,
      };
    } else if (
      workingSession.planStatus === "BROKEN" ||
      workingSession.planStatus === "NO_SERVICE_REMAINING"
    ) {
      workingSession = {
        ...workingSession,
        planStatus: "ON_TRACK",
        lastBreakReason: null,
        lastChangeSummary: null,
        nextServiceSec: null,
      };
    }
  }

  // 4. Advance rider progress state machine (shared with sync-progress.ts)
  let finalizedCompletionKind: RideCompletionKind | undefined;
  let progressChanged = false;

  if (workingSession.planStatus !== "NO_SERVICE_REMAINING") {
    const progressLegIdx = Math.min(
      Math.max(0, workingSession.activeLegIndex),
      Math.max(0, workingSession.itinerary.legs.length - 1),
    );
    const currentLeg = workingSession.itinerary.legs[progressLegIdx];
    const progressState: SyncRiderProgressState = {
      id: SOLO_RIDER_ID,
      origin: currentLeg?.originStationId ?? workingSession.originStationId,
      skippedTripId: workingSession.skippedTripId,
      skippedOriginStationId: workingSession.skippedOriginStationId,
      skippedDepartureSec: workingSession.skippedDepartureSec,
      activeLegIndex: progressLegIdx,
      progress: workingSession.progress,
      boardedTripId: workingSession.boardedTripId,
      departedLegTripId: workingSession.departedLegTripId,
      previousBoardedTripId: workingSession.previousBoardedTripId,
      progressUpdatedAtMs: workingSession.progressUpdatedAtMs,
      assumedMissedAtMs: workingSession.assumedMissedAtMs,
      assumedMissedTripId: workingSession.assumedMissedTripId,
      undoDeadlineMs: workingSession.undoDeadlineMs,
      quietArrivalSuppressedUntilMs: workingSession.quietArrivalSuppressedUntilMs,
      missedStopRecovery: workingSession.missedStopRecovery,
      liveTrainStatus: workingSession.liveTrainStatus,
    };

    const tick = evaluateLegProgressTick(
      data,
      overlay,
      workingSession.itinerary.legs,
      progressState,
      {
        nowMs,
        clock,
        etdAtOrigin: options?.etdAtOrigin,
        etdByStation: options?.etdByStation,
        hasLiveEtd,
        feedsFresh,
      },
    );

    if (tick.changed) {
      progressChanged = true;
      const next = tick.next;
      let completedLegs = workingSession.completedLegs;

      // Transfer auto-advance: snapshot the leg that just finished
      if (next.activeLegIndex > progressLegIdx && currentLeg) {
        completedLegs = appendCompletedLegIfNew(data, completedLegs, currentLeg);
      }

      workingSession = {
        ...workingSession,
        activeLegIndex: next.activeLegIndex,
        progress: next.progress,
        boardedTripId: next.boardedTripId,
        departedLegTripId: next.departedLegTripId ?? null,
        previousBoardedTripId: next.previousBoardedTripId ?? null,
        progressUpdatedAtMs: next.progressUpdatedAtMs,
        assumedMissedAtMs: next.assumedMissedAtMs ?? null,
        assumedMissedTripId: next.assumedMissedTripId ?? null,
        undoDeadlineMs: next.undoDeadlineMs ?? null,
        quietArrivalSuppressedUntilMs: next.quietArrivalSuppressedUntilMs ?? null,
        skippedTripId: next.skippedTripId ?? null,
        skippedOriginStationId: next.skippedOriginStationId ?? null,
        skippedDepartureSec: next.skippedDepartureSec ?? null,
        missedStopRecovery: next.missedStopRecovery ?? null,
        liveTrainStatus: next.liveTrainStatus ?? null,
        completedLegs,
        ...(next.activeLegIndex > progressLegIdx
          ? { planStatus: "ON_TRACK" as const, lastBreakReason: null, lastChangeSummary: null }
          : {}),
      };

      // Entering ASSUMED_MISSED -> prepare standby itinerary for 75s grace window
      if (tick.triggerStandby && currentLeg) {
        const standby = planSingleReplacement(data, overlay, {
          origin: currentLeg.originStationId,
          destination: workingSession.destinationStationId,
          serviceDate: workingSession.serviceDate,
          timeSec: tick.triggerStandby.fromSec,
          fareCategory: workingSession.fareCategory,
          excludedTripIds: [tick.triggerStandby.missedTripId],
          includeBus,
          avoidTransferStations: options?.avoidTransferStations,
          avoidElevatorOutages: options?.avoidElevatorOutages,
        });
        workingSession = {
          ...workingSession,
          standbyItinerary: standby,
        };
      }

      // 75s grace expired -> commit standby / replacement itinerary while keeping 5-min rollback
      if (tick.triggerAutoMissCommit) {
        workingSession = markActiveTripMissed(data, overlay, workingSession, clock, {
          nowMs,
          includeBus,
          avoidTransferStations: options?.avoidTransferStations,
          avoidElevatorOutages: options?.avoidElevatorOutages,
        });
        planChanged = true;
        changedFields.route = true;
      }

      // Quiet arrival -> snapshot final leg & finalize session
      if (next.progress === "LIKELY_ARRIVED") {
        const finishedLeg = workingSession.itinerary.legs[next.activeLegIndex];
        const finalLegs = finishedLeg
          ? appendCompletedLegIfNew(data, workingSession.completedLegs, finishedLeg)
          : workingSession.completedLegs;
        workingSession = {
          ...workingSession,
          previousBoardedTripId:
            workingSession.previousBoardedTripId ?? workingSession.boardedTripId ?? finishedLeg?.tripId ?? null,
          boardedTripId: null,
          departedLegTripId: null,
          completedLegs: finalLegs,
          planStatus: "COMPLETED",
        };
        finalizedCompletionKind = "likely-arrived";
      }
    }
  }

  const changed =
    planChanged ||
    progressChanged ||
    maxTimeShiftSec > 0 ||
    workingSession.planStatus !== session.planStatus ||
    workingSession.lastChangeSummary !== session.lastChangeSummary ||
    workingSession.lastBreakReason !== session.lastBreakReason;

  return {
    session: workingSession,
    changed,
    planChanged,
    maxTimeShiftSec,
    changedFields,
    reasons,
    ...(finalizedCompletionKind ? { finalizedCompletionKind } : {}),
  };
}

/**
 * Evaluate whether a hydrated `ActiveTripSession` is stale (> 2 h past final arrival or
 * rolled past the 03:00 AM service-day boundary per `docs/ACTIVE-TRIP.md` §5 #1).
 *
 * - Post-midnight rides (`timeSec >= 86400`) on the same `serviceDate` remain `"active"`.
 * - Stale sessions where the rider was `BOARDED` / `ARRIVAL_PROMPT` on the final leg (or
 *   already had `completedLegs.length > 0`) auto-finalize as `"likely-arrived"` with a receipt.
 * - Unstarted stale sessions return `"discard"`.
 */
export function evaluateStaleActiveTrip(
  data: BartStaticData,
  session: ActiveTripSession,
  now: Date | ServiceClock,
  nowMsOverride?: number,
): StaleActiveTripEvaluation {
  const { clock, nowMs } = resolveNow(now, nowMsOverride);
  const finalLeg = session.itinerary.legs[session.itinerary.legs.length - 1];
  const finalArrSec = finalLeg?.arrivalSec ?? session.itinerary.arrivalSec;

  const rolledPastServiceDay = clock.serviceDate > session.serviceDate;
  const pastTwoHours =
    clock.serviceDate === session.serviceDate &&
    clock.timeSec > finalArrSec + ACTIVE_TRIP_STALE_AFTER_SEC;
  const isStale = rolledPastServiceDay || pastTwoHours;

  if (!isStale) {
    return { status: "active" };
  }
  if (session.planStatus === "COMPLETED") {
    return { status: "discard" };
  }

  const onFinalLeg = session.activeLegIndex >= Math.max(0, session.itinerary.legs.length - 1);
  const ridingFinalLeg =
    onFinalLeg &&
    (session.progress === "BOARDED" ||
      session.progress === "ARRIVAL_PROMPT" ||
      session.progress === "MISSED_STOP");
  const hasCompleted = session.completedLegs.length > 0;

  if (!ridingFinalLeg && !hasCompleted) {
    return { status: "discard" };
  }

  const completedLegs =
    ridingFinalLeg && finalLeg
      ? appendCompletedLegIfNew(data, session.completedLegs, finalLeg)
      : [...session.completedLegs];

  const finalizedBase: ActiveTripSession = {
    ...session,
    progress: "LIKELY_ARRIVED",
    planStatus: "COMPLETED",
    boardedTripId: null,
    departedLegTripId: null,
    liveTrainStatus: null,
    missedStopRecovery: null,
    standbyItinerary: null,
    rollbackItinerary: null,
    rollbackActiveLegIndex: null,
    undoDeadlineMs: null,
    completedLegs,
    progressUpdatedAtMs: nowMs,
  };

  const receipt = buildSoloRideReceipt(data, {
    session: finalizedBase,
    completionKind: "likely-arrived",
    completedAtMs: nowMs,
  });
  if (!receipt) {
    return { status: "discard" };
  }

  return {
    status: "auto-finalize",
    session: {
      ...finalizedBase,
      savedReceiptId: receipt.id,
    },
    receipt,
  };
}
