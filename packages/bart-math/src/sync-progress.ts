import type { StationId } from "@tidebound/bart-data";

import {
  getActiveResolvedTrips,
  getTransitIndex,
  resolveTripSchedule,
  type TransitIndex,
} from "./index-data";
import { planTrip, type TripLeg } from "./planner";
import { deriveTrainPosition, deriveUpcomingStops } from "./positions";
import { normalizeText, resolveDepartures, textMatches, type EtdEstimate } from "./resolve";
import type { SyncItinerary, SyncRiderInput } from "./sync";
import { toServiceClock } from "./time";
import type { BartStaticData, RealtimeOverlay, ServiceClock } from "./types";

export const BOARDING_LEAD_SEC = 10 * 60;
export const READY_TOGGLE_COOLDOWN_MS = 30_000;
export const TRANSFER_LEAD_SEC = 10 * 60;
export const AUTO_MISS_AFTER_SEC = 2 * 60;
export const TRANSFER_AUTO_MISS_AFTER_SEC = 4 * 60;
export const AUTO_MISS_GRACE_MS = 75_000;
export const URGENT_AUTO_MISS_GRACE_MS = 25_000;
export const ARRIVAL_LEAD_SEC = 5 * 60;
export const QUIET_ARRIVAL_AFTER_SEC = 5 * 60;
export const MISSED_STOP_RECOVERY_GRACE_SEC = 3 * 60;
export const UNDO_WINDOW_MS = 5 * 60_000;
export const MANUAL_TRAIN_OVERRIDE_UNDO_MS = 3 * 60_000;
export const MANUAL_TRAIN_OVERRIDE_LOOKBACK_SEC = 15 * 60;
export const MANUAL_TRAIN_OVERRIDE_LOOKAHEAD_SEC = 15 * 60;
export const GHOST_CHECK_HORIZON_SEC = 20 * 60;

export type RiderLegStatus =
  | "WAITING"
  | "BOARDING_PROMPT"
  | "BOARDED"
  | "ASSUMED_MISSED"
  | "MISSED"
  | "ARRIVAL_PROMPT"
  | "ARRIVED"
  | "LIKELY_ARRIVED"
  | "MISSED_STOP";

export type SyncCarPosition =
  | { mode: "zone"; value: "front" | "middle" | "back" }
  | { mode: "car"; car: number; totalCars: number };

export function formatCarPosition(car: SyncCarPosition): string {
  if (car.mode === "car") {
    return `Car ${car.car} of ${car.totalCars}`;
  }
  return car.value === "front" ? "Front car" : car.value === "middle" ? "Middle car" : "Back car";
}

export interface RiderLiveTrainStatus {
  tripId: string;
  lineId: string;
  headsign: string;
  status: "AT_STATION" | "IN_TRANSIT";
  nextStationId: StationId;
  etaNextSec: number;
  delaySec: number;
  stopIndex?: number;
  trainLength?: number;
}

export interface MissedStopRecovery {
  overshootStationId: StationId;
  targetStationId: StationId;
  returnLineId: string;
  returnHeadsign: string;
  returnPlatformCode: string;
  departureSec: number;
  arrivalSec: number;
}

export interface SyncRiderProgressState {
  id: string;
  origin: StationId;
  earliestDepartureSec?: number;
  skippedTripId?: string | null;
  skippedOriginStationId?: StationId | null;
  skippedDepartureSec?: number | null;
  activeLegIndex: number;
  progress: RiderLegStatus;
  boardedTripId: string | null;
  departedLegTripId?: string | null;
  previousBoardedTripId?: string | null;
  progressUpdatedAtMs: number;
  assumedMissedAtMs?: number | null;
  assumedMissedTripId?: string | null;
  undoDeadlineMs?: number | null;
  quietArrivalSuppressedUntilMs?: number | null;
  missedStopRecovery?: MissedStopRecovery | null;
  liveTrainStatus?: RiderLiveTrainStatus | null;
}

export interface OriginEtdEntry {
  minutes: number;
  isLeaving: boolean;
  platformCode: string;
  lineId?: string;
  destinationStationId?: StationId;
  destinationName?: string;
  direction?: string;
  delaySec?: number;
}

export interface EvaluateRiderProgressContext {
  nowMs: number;
  clock: ServiceClock;
  etdAtOrigin?: readonly OriginEtdEntry[];
  etdByStation?: Readonly<Record<StationId, readonly OriginEtdEntry[]>>;
  hasLiveEtd?: boolean;
  feedsFresh: boolean;
  urgentCommit?: boolean;
  graceMs?: number;
  requireTransferConfirmation?: boolean;
}

export interface EvaluateRiderProgressResult {
  next: SyncRiderProgressState;
  changed: boolean;
  triggerStandby?: { missedTripId: string; fromSec: number };
  triggerAutoMissCommit?: { missedTripId: string; fromSec: number };
  pushHint?: "BOARDING_10M" | "TRANSFER_10M";
}

/**
 * True once `leg`'s train has started departing `leg.originStationId` (for switching a boarded
 * rider's map pin from the station onto the train). Uses `resolveDepartures` to match `"Leaving"`
 * strictly to `leg.tripId`, with an origin-terminal fallback (`originStopIndex === 0` within ±5 min)
 * and a live-RT / scheduled-departure fallback when ETD or live feeds are absent.
 */
export function hasLegStartedDeparting(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  etdAtOrigin: readonly OriginEtdEntry[] | undefined,
  leg: Pick<
    TripLeg,
    | "tripId"
    | "lineId"
    | "originStationId"
    | "originPlatformCode"
    | "originStopIndex"
    | "departureSec"
  >,
  ctx: Pick<EvaluateRiderProgressContext, "nowMs" | "clock" | "hasLiveEtd" | "feedsFresh">,
): boolean {
  const index = getTransitIndex(data);
  const staticTrip = index.tripById.get(leg.tripId);
  const resolvedTrip = staticTrip
    ? resolveTripSchedule(staticTrip, index, overlay, ctx.clock.serviceDate)
    : null;
  const resolvedOriginIdx = resolvedTrip?.stops.findIndex(
    (s) => s.stationId === leg.originStationId,
  );
  const effectiveOriginStopIndex =
    resolvedOriginIdx !== undefined && resolvedOriginIdx !== -1
      ? resolvedOriginIdx
      : leg.originStopIndex;
  const liveOriginStop = resolvedTrip?.stops[effectiveOriginStopIndex];
  const liveDepSec = liveOriginStop?.departureSec ?? leg.departureSec;
  const isRealtimeLine = index.lineById.get(leg.lineId)?.realtime !== false;

  if (!ctx.feedsFresh || !isRealtimeLine) {
    return ctx.clock.timeSec >= liveDepSec;
  }

  const hasLiveOverlay = Object.keys(overlay.trips).length > 0;
  if (hasLiveOverlay) {
    const upcoming = deriveUpcomingStops(data, overlay, leg.tripId, ctx.clock);
    const firstUpcoming = upcoming?.find((s) => !s.skipped);
    if (firstUpcoming && firstUpcoming.stopIndex > effectiveOriginStopIndex) {
      return true;
    }
  }

  if (ctx.hasLiveEtd && etdAtOrigin && etdAtOrigin.length > 0) {
    const estimates: EtdEstimate[] = etdAtOrigin.map((e) => ({
      minutes: e.minutes,
      platformCode: e.platformCode,
      ...(e.destinationStationId ? { destinationStationId: e.destinationStationId } : {}),
      ...(e.destinationName ? { destinationName: e.destinationName } : {}),
      ...(e.lineId ? { lineId: e.lineId } : {}),
      ...(e.direction ? { direction: e.direction } : {}),
      ...(e.delaySec !== undefined ? { delaySec: e.delaySec } : {}),
    }));
    const resolved = resolveDepartures(data, overlay, {
      stationId: leg.originStationId,
      estimates,
      now: ctx.clock,
    });
    const lastStop = staticTrip?.stopTimes[staticTrip.stopTimes.length - 1];
    const legTermId = lastStop ? index.platformByIndex[lastStop[0]]?.stationId : undefined;

    const livePos = hasLiveOverlay
      ? deriveTrainPosition(data, overlay, leg.tripId, ctx.clock)
      : null;
    const stillApproachingOrigin =
      livePos !== null &&
      livePos.status === "IN_TRANSIT" &&
      livePos.nextStationId === leg.originStationId &&
      livePos.etaNextSec > 15;

    for (let i = 0; i < etdAtOrigin.length; i++) {
      const entry = etdAtOrigin[i]!;
      if (!entry.isLeaving || stillApproachingOrigin) continue;
      const match = resolved[i];
      if (match?.tripId === leg.tripId) return true;
      if (
        match === null &&
        effectiveOriginStopIndex === 0 &&
        entry.lineId === leg.lineId &&
        (!leg.originPlatformCode ||
          !entry.platformCode ||
          entry.platformCode === leg.originPlatformCode) &&
        (!entry.destinationStationId || !legTermId || entry.destinationStationId === legTermId) &&
        Math.abs(entry.minutes * 60 + ctx.clock.timeSec - liveDepSec) <= 300
      ) {
        return true;
      }
    }
    return false;
  }

  if (hasLiveOverlay) {
    const pos = deriveTrainPosition(data, overlay, leg.tripId, ctx.clock);
    if (
      pos &&
      pos.status === "AT_STATION" &&
      pos.nextStationId === leg.originStationId &&
      ctx.clock.timeSec >= liveDepSec - 15
    ) {
      return true;
    }
  }

  if (!ctx.hasLiveEtd) {
    return ctx.clock.timeSec >= liveDepSec;
  }
  return false;
}

function sameLiveTrain(
  a: RiderLiveTrainStatus | null | undefined,
  b: RiderLiveTrainStatus | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.tripId === b.tripId &&
    a.status === b.status &&
    a.nextStationId === b.nextStationId &&
    a.etaNextSec <= 90 === b.etaNextSec <= 90 &&
    a.delaySec === b.delaySec &&
    a.stopIndex === b.stopIndex &&
    a.trainLength === b.trainLength
  );
}

/** Derive compact live train telemetry for a rider currently on board `tripId`. */
export function deriveRiderLiveTrainStatus(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  tripId: string,
  now: Date | ServiceClock,
): RiderLiveTrainStatus | null {
  const pos = deriveTrainPosition(data, overlay, tripId, now);
  if (!pos) return null;
  const upcoming = deriveUpcomingStops(data, overlay, tripId, now);
  const stopIndex = upcoming?.[0]?.stopIndex;
  return {
    tripId: pos.tripId,
    lineId: pos.lineId,
    headsign: pos.headsign,
    status: pos.status,
    nextStationId: pos.nextStationId,
    etaNextSec: pos.etaNextSec,
    delaySec: pos.delaySec,
    ...(stopIndex !== undefined ? { stopIndex } : {}),
  };
}

/** Find the next non-skipped stop ahead and a quick return train back to `targetStationId`. */
export function deriveMissedStopRecovery(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  tripId: string,
  targetStationId: StationId,
  now: Date | ServiceClock,
): MissedStopRecovery | null {
  const upcoming = deriveUpcomingStops(data, overlay, tripId, now);
  if (!upcoming || upcoming.length === 0) return null;
  const targetIdx = upcoming.findIndex((s) => !s.skipped && s.stationId === targetStationId);
  const searchStops = targetIdx >= 0 ? upcoming.slice(targetIdx + 1) : upcoming;
  const overshoot = searchStops.find((s) => !s.skipped && s.stationId !== targetStationId);
  if (!overshoot) return null;
  const clock = toServiceClock(now);
  const trips = planTrip(data, overlay, {
    origin: overshoot.stationId,
    destination: targetStationId,
    serviceDate: clock.serviceDate,
    timeSec: overshoot.arrivalSec + 60,
    mode: "departAt",
    maxTransfers: 1,
    maxResults: 1,
    searchWindowSec: 3600,
    includeBus: true,
  });
  const firstLeg = trips[0]?.legs[0];
  if (!firstLeg) return null;
  return {
    overshootStationId: overshoot.stationId,
    targetStationId,
    returnLineId: firstLeg.lineId,
    returnHeadsign: firstLeg.headsign,
    returnPlatformCode: firstLeg.originPlatformCode,
    departureSec: firstLeg.departureSec,
    arrivalSec: firstLeg.arrivalSec,
  };
}

function isEtdCompatibleWithLeg(
  e: OriginEtdEntry,
  leg: TripLeg,
  index: TransitIndex,
): boolean {
  if (!e.lineId || e.lineId.toLowerCase() !== leg.lineId.toLowerCase()) {
    return false;
  }

  const staticTrip = index.tripById.get(leg.tripId);
  const route = index.routeById.get(leg.routeId);
  const routeDest = normalizeText(route?.longName.split(" to ")[1] ?? "");
  const destStationId = e.destinationStationId?.trim() || undefined;
  const destName = e.destinationName?.trim() || undefined;

  if (destStationId || destName) {
    const downstreamStationIds: StationId[] = staticTrip
      ? staticTrip.stopTimes
          .slice(leg.originStopIndex + 1)
          .map(([pi]) => index.platformByIndex[pi]?.stationId)
          .filter((sid): sid is StationId => Boolean(sid))
      : [leg.destinationStationId];
    const terminusId =
      downstreamStationIds[downstreamStationIds.length - 1] ?? leg.destinationStationId;
    const terminusName = index.stationById.get(terminusId)?.name ?? "";

    if (destStationId) {
      if (downstreamStationIds.includes(destStationId)) {
        return true;
      }
      const estDestName = normalizeText(index.stationById.get(destStationId)?.name ?? "");
      const termNorm = normalizeText(terminusName);
      return Boolean(
        routeDest &&
          estDestName &&
          textMatches(estDestName, routeDest) &&
          termNorm.split(" ").some((t) => t.length >= 4 && routeDest.includes(t)),
      );
    }

    const queryNorm = normalizeText(destName!);
    if (
      textMatches(queryNorm, leg.headsign) ||
      (staticTrip && textMatches(queryNorm, staticTrip.headsign)) ||
      (routeDest && textMatches(queryNorm, `${terminusName} ${routeDest}`))
    ) {
      return true;
    }
    return downstreamStationIds.some((sid) =>
      textMatches(queryNorm, index.stationById.get(sid)?.name ?? ""),
    );
  }

  if (e.direction && route?.direction) {
    return e.direction.toLowerCase() === route.direction.toLowerCase();
  }

  return Boolean(
    e.platformCode && leg.originPlatformCode && e.platformCode === leg.originPlatformCode,
  );
}

/**
 * Detect unconfirmed ("ghost") scheduled trips on realtime lines within 20 min of departure:
 * absent from `overlay.trips` AND absent from matching live ETD predictions at the origin.
 */
export function isGhostUnconfirmedLeg(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  etdAtOrigin: readonly OriginEtdEntry[] | undefined,
  leg: TripLeg,
  clock: ServiceClock,
  feedsFresh: boolean,
  hasLiveEtd = false,
): boolean {
  if (!feedsFresh || Object.keys(overlay.trips).length === 0) {
    return false;
  }
  const index = getTransitIndex(data);
  if (index.lineById.get(leg.lineId)?.realtime === false) {
    return false;
  }
  const leadSec = leg.departureSec - clock.timeSec;
  if (leadSec > GHOST_CHECK_HORIZON_SEC || leadSec < -AUTO_MISS_AFTER_SEC) {
    return false;
  }
  if (overlay.trips[leg.tripId]) {
    return false;
  }
  if (!hasLiveEtd || !etdAtOrigin) {
    return false;
  }
  const hasMatchingEtd = etdAtOrigin.some((e) => {
    const predDepSec = clock.timeSec + e.minutes * 60;
    if (Math.abs(predDepSec - leg.departureSec) > 360) return false;
    return isEtdCompatibleWithLeg(e, leg, index);
  });
  return !hasMatchingEtd;
}

/** Convert any `BOARDED` / `ARRIVAL_PROMPT` riders into locked `SyncRiderInput` entries. */
export function buildLockedTripsForRiders(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  riders: ReadonlyArray<{
    id: string;
    origin: StationId;
    boardingStationId?: StationId;
    earliestDepartureSec?: number;
    skippedTripId?: string | null;
    boardedTripId?: string | null;
    progress?: RiderLegStatus;
  }>,
  now: Date | ServiceClock,
): SyncRiderInput[] {
  const index = getTransitIndex(data);
  const clock = toServiceClock(now);
  return riders.map((r) => {
    // Discard post-midnight (>= 24:00) earliestDepartureSec once the service day rolls past 03:00 AM.
    const effectiveEarliest =
      r.earliestDepartureSec !== undefined &&
      !(r.earliestDepartureSec >= 86400 && clock.timeSec < 43200)
        ? r.earliestDepartureSec
        : undefined;
    const isOnTrain = r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT";
    const excluded = r.skippedTripId ? [r.skippedTripId] : undefined;
    if (!isOnTrain || !r.boardedTripId) {
      return {
        id: r.id,
        origin: r.boardingStationId ?? r.origin,
        ...(effectiveEarliest !== undefined ? { earliestDepartureSec: effectiveEarliest } : {}),
        ...(excluded ? { excludedTripIds: excluded } : {}),
      };
    }
    const upcoming = deriveUpcomingStops(data, overlay, r.boardedTripId, clock);
    const upcomingIdx = upcoming?.find((s) => !s.skipped)?.stopIndex;
    const trip = index.tripById.get(r.boardedTripId);
    const startStationId = r.boardingStationId ?? r.origin;
    const originStopIndex =
      trip?.stopTimes.findIndex(
        ([pi]) => index.platformByIndex[pi]?.stationId === startStationId,
      ) ?? -1;
    let stopIndex =
      originStopIndex !== -1
        ? Math.max(upcomingIdx ?? originStopIndex, originStopIndex)
        : upcomingIdx;
    if (stopIndex === undefined && trip && trip.stopTimes.length > 0) {
      stopIndex = 0;
    }
    return {
      id: r.id,
      origin: r.origin,
      ...(effectiveEarliest !== undefined ? { earliestDepartureSec: effectiveEarliest } : {}),
      ...(stopIndex !== undefined
        ? { lockedTrip: { tripId: r.boardedTripId, currentStopIndex: stopIndex } }
        : {}),
    };
  });
}

function legDepartedStop(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  leg: TripLeg,
  ctx: EvaluateRiderProgressContext,
  autoMissAfterSec: number = AUTO_MISS_AFTER_SEC,
): boolean {
  if (ctx.clock.timeSec < leg.departureSec + autoMissAfterSec) {
    return false;
  }
  const index = getTransitIndex(data);
  const isRealtimeLine = index.lineById.get(leg.lineId)?.realtime !== false;
  if (!ctx.feedsFresh || !isRealtimeLine || Object.keys(overlay.trips).length === 0) {
    return true;
  }
  const upcoming = deriveUpcomingStops(data, overlay, leg.tripId, ctx.clock);
  if (upcoming) {
    const stillAtOrigin = upcoming.some(
      (s) =>
        !s.skipped && s.stopIndex <= leg.originStopIndex && s.arrivalSec > ctx.clock.timeSec - 60,
    );
    if (stillAtOrigin) return false;
  }
  const originEtd = ctx.etdByStation?.[leg.originStationId] ?? ctx.etdAtOrigin;
  if (ctx.hasLiveEtd && originEtd) {
    const imminentEtd = originEtd.some(
      (e) =>
        (e.lineId === leg.lineId || e.platformCode === leg.originPlatformCode) &&
        (e.isLeaving || e.minutes <= 1),
    );
    if (imminentEtd) return false;
  }
  return true;
}

function clearSkipState(state: SyncRiderProgressState): SyncRiderProgressState {
  return {
    ...state,
    earliestDepartureSec: undefined,
    skippedTripId: null,
    skippedOriginStationId: null,
    skippedDepartureSec: null,
  };
}

/**
 * True once a skipped trip has actually departed `originStationId` in live data (delayed trains
 * wait for their delayed departure rather than clearing strictly at scheduled time).
 */
export function hasSkippedTripDeparted(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  skippedTripId: string,
  originStationId: StationId,
  skippedDepartureSec: number | null | undefined,
  ctx: EvaluateRiderProgressContext,
): boolean {
  const index = getTransitIndex(data);
  const trip = index.tripById.get(skippedTripId);
  const rawUpdate = overlay.trips[skippedTripId];
  const tripUpdate =
    rawUpdate &&
    (rawUpdate.serviceDate === undefined || rawUpdate.serviceDate === ctx.clock.serviceDate)
      ? rawUpdate
      : undefined;

  if (tripUpdate?.canceled) {
    return true;
  }

  let originStopIndex = -1;
  let platformCode: string | undefined;
  let liveDepSec: number | null = null;
  let lineId: string | undefined;

  if (trip) {
    const resolved = resolveTripSchedule(trip, index, overlay, ctx.clock.serviceDate);
    lineId = resolved.route.lineId;
    if (resolved.canceled) return true;
    const stop = resolved.stops.find((s) => s.stationId === originStationId);
    if (stop) {
      if (stop.skipped) return true;
      originStopIndex = stop.stopIndex;
      platformCode = stop.platformCode;
      liveDepSec = stop.departureSec;
    }
  }

  if (liveDepSec === null) {
    if (skippedDepartureSec == null) return true;
    liveDepSec = skippedDepartureSec + (tripUpdate?.delaySec ?? 0);
  }

  if (ctx.clock.timeSec < liveDepSec + AUTO_MISS_AFTER_SEC) {
    return false;
  }

  const isRealtimeLine = lineId ? index.lineById.get(lineId)?.realtime !== false : true;
  if (ctx.feedsFresh && Object.keys(overlay.trips).length > 0 && trip && isRealtimeLine) {
    const upcoming = deriveUpcomingStops(data, overlay, skippedTripId, ctx.clock);
    if (upcoming && originStopIndex >= 0) {
      const stillAtOrigin = upcoming.some(
        (s) =>
          !s.skipped && s.stopIndex <= originStopIndex && s.arrivalSec > ctx.clock.timeSec - 60,
      );
      if (stillAtOrigin) return false;
    }
    const originEtd = ctx.etdByStation?.[originStationId] ?? ctx.etdAtOrigin;
    if (
      ctx.hasLiveEtd &&
      originEtd &&
      originStopIndex >= 0 &&
      ctx.clock.timeSec < liveDepSec + 300
    ) {
      const imminentEtd = originEtd.some(
        (e) =>
          (e.lineId === lineId || e.platformCode === platformCode) &&
          (e.isLeaving || e.minutes <= 1),
      );
      if (imminentEtd) return false;
    }
  }

  return true;
}

export interface OverrideTrainCandidate {
  tripId: string;
  lineId: string;
  headsign: string;
  platformCode: string;
  departureSec: number;
  scheduledDepartureSec: number;
  delaySec: number;
  deltaSec: number;
  stopIndex: number;
  nextStationId: StationId;
  trainStatus: "AT_STATION" | "IN_TRANSIT" | "SCHEDULED";
  isPlannedLeg: boolean;
}

export interface FindOverrideTrainCandidatesParams {
  stationId: StationId;
  clock: ServiceClock;
  lookbackSec?: number;
  lookaheadSec?: number;
  plannedTripId?: string | null;
  includeBus?: boolean;
}

/**
 * List active trains serving `stationId` within `[-lookbackSec, +lookaheadSec]` of `clock.timeSec`
 * (default ±15 min) so a rider can lock Train Sync onto the train they actually boarded.
 */
export function findOverrideTrainCandidates(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: FindOverrideTrainCandidatesParams,
): OverrideTrainCandidate[] {
  const index = getTransitIndex(data);
  const lookbackSec = params.lookbackSec ?? MANUAL_TRAIN_OVERRIDE_LOOKBACK_SEC;
  const lookaheadSec = params.lookaheadSec ?? MANUAL_TRAIN_OVERRIDE_LOOKAHEAD_SEC;
  const activeTrips = getActiveResolvedTrips(index, overlay, params.clock.serviceDate, {
    includeBus: params.includeBus ?? true,
  });

  const results: OverrideTrainCandidate[] = [];
  for (const rt of activeTrips) {
    if (rt.canceled) continue;
    const activeStops = rt.stops.filter((s) => !s.skipped);
    if (activeStops.length < 2) continue;

    const posInActive = activeStops.findIndex((s) => s.stationId === params.stationId);
    if (posInActive === -1 || posInActive >= activeStops.length - 1) continue;

    const stop = activeStops[posInActive]!;
    const deltaSec = stop.departureSec - params.clock.timeSec;
    if (deltaSec < -lookbackSec || deltaSec > lookaheadSec) continue;

    const lastStop = activeStops[activeStops.length - 1]!;
    if (lastStop.arrivalSec < params.clock.timeSec - 60) continue;

    if (deltaSec < 0) {
      const upcoming = deriveUpcomingStops(data, overlay, rt.trip.id, params.clock);
      if (!upcoming || !upcoming.some((s) => !s.skipped && s.stopIndex > stop.stopIndex)) {
        continue;
      }
    }

    const pos = deriveTrainPosition(data, overlay, rt.trip.id, params.clock);
    const scheduledDepartureSec = rt.trip.stopTimes[stop.stopIndex]?.[2] ?? stop.departureSec;
    const delaySec = stop.departureSec - scheduledDepartureSec;
    results.push({
      tripId: rt.trip.id,
      lineId: rt.route.lineId,
      headsign: rt.destinationName,
      platformCode: stop.platformCode,
      departureSec: stop.departureSec,
      scheduledDepartureSec,
      delaySec,
      deltaSec,
      stopIndex: stop.stopIndex,
      nextStationId: pos?.nextStationId ?? activeStops[posInActive + 1]!.stationId,
      trainStatus: pos?.status ?? "SCHEDULED",
      isPlannedLeg: Boolean(params.plannedTripId && rt.trip.id === params.plannedTripId),
    });
  }

  results.sort(
    (a, b) =>
      Math.abs(a.deltaSec) - Math.abs(b.deltaSec) ||
      a.departureSec - b.departureSec ||
      a.tripId.localeCompare(b.tripId),
  );
  return results;
}

/** Advance a single rider's live check-in state deterministically on the backend tick. */
export function evaluateRiderProgressTick(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  itinerary: SyncItinerary,
  state: SyncRiderProgressState,
  ctx: EvaluateRiderProgressContext,
): EvaluateRiderProgressResult {
  const riderPlan = itinerary.riders.find((r) => r.riderId === state.id);
  if (!riderPlan) {
    return { next: state, changed: false };
  }

  if (
    riderPlan.legs.length === 0 &&
    state.progress !== "ARRIVED" &&
    state.progress !== "MISSED" &&
    state.progress !== "MISSED_STOP"
  ) {
    // Stationary rider already at destination/meet station
    if (state.progress === "WAITING" || state.progress === "BOARDING_PROMPT") {
      if (ctx.clock.timeSec >= itinerary.meetTimeSec - ARRIVAL_LEAD_SEC) {
        return {
          changed: true,
          next: {
            ...(state.skippedTripId ? clearSkipState(state) : state),
            progress: "ARRIVAL_PROMPT",
            progressUpdatedAtMs: ctx.nowMs,
          },
        };
      }
      if (state.skippedTripId) {
        return { next: clearSkipState(state), changed: true };
      }
    } else if (
      state.progress === "ARRIVAL_PROMPT" &&
      !(
        state.quietArrivalSuppressedUntilMs != null &&
        ctx.nowMs < state.quietArrivalSuppressedUntilMs
      ) &&
      ctx.clock.timeSec >= itinerary.meetTimeSec + QUIET_ARRIVAL_AFTER_SEC
    ) {
      return {
        changed: true,
        next: {
          ...state,
          progress: "LIKELY_ARRIVED",
          undoDeadlineMs: ctx.nowMs + UNDO_WINDOW_MS,
          progressUpdatedAtMs: ctx.nowMs,
        },
      };
    }
    return { next: state, changed: false };
  }

  return evaluateLegProgressTick(data, overlay, riderPlan.legs, state, ctx);
}

/**
 * Advance a single rider's live leg check-in state across an ordered list of `TripLeg`s.
 * Shared by both Train Sync (`evaluateRiderProgressTick`) and solo Active Trips (`replanActiveTrip`).
 */
export function evaluateLegProgressTick(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  legs: readonly TripLeg[],
  state: SyncRiderProgressState,
  ctx: EvaluateRiderProgressContext,
): EvaluateRiderProgressResult {
  if (state.progress === "ARRIVED" || state.progress === "MISSED") {
    if (state.skippedTripId) {
      return { next: clearSkipState(state), changed: true };
    }
    return { next: state, changed: false };
  }

  if (state.progress === "MISSED_STOP") {
    const cleaned = state.skippedTripId ? clearSkipState(state) : state;
    const derivedStatus = state.boardedTripId
      ? deriveRiderLiveTrainStatus(data, overlay, state.boardedTripId, ctx.clock)
      : null;
    const liveTrainStatus = derivedStatus
      ? {
          ...derivedStatus,
          ...(state.liveTrainStatus?.trainLength !== undefined
            ? { trainLength: state.liveTrainStatus.trainLength }
            : {}),
        }
      : null;
    const recoveryTimedOut = Boolean(
      state.missedStopRecovery &&
        ctx.clock.timeSec >= state.missedStopRecovery.arrivalSec + MISSED_STOP_RECOVERY_GRACE_SEC,
    );
    const noRecoveryTimedOut =
      !state.missedStopRecovery &&
      liveTrainStatus === null &&
      ctx.nowMs - state.progressUpdatedAtMs >= QUIET_ARRIVAL_AFTER_SEC * 1000;

    if (recoveryTimedOut || noRecoveryTimedOut) {
      const legIdx =
        legs.length > 0 ? Math.min(Math.max(0, state.activeLegIndex), legs.length - 1) : 0;
      const isFinalLeg = legs.length === 0 || legIdx >= legs.length - 1;
      if (isFinalLeg) {
        return {
          changed: true,
          next: {
            ...cleaned,
            progress: "LIKELY_ARRIVED",
            boardedTripId: null,
            departedLegTripId: null,
            previousBoardedTripId: state.boardedTripId,
            missedStopRecovery: null,
            liveTrainStatus: null,
            undoDeadlineMs: ctx.nowMs + UNDO_WINDOW_MS,
            progressUpdatedAtMs: ctx.nowMs,
          },
        };
      }
      const nextIdx = legIdx + 1;
      const nextLeg = legs[nextIdx]!;
      const targetOrigin = state.missedStopRecovery?.targetStationId ?? nextLeg.originStationId;
      const withinTransferPromptWindow =
        ctx.clock.timeSec >= nextLeg.departureSec - TRANSFER_LEAD_SEC &&
        ctx.clock.timeSec < nextLeg.departureSec;
      return {
        changed: true,
        ...(withinTransferPromptWindow ? { pushHint: "TRANSFER_10M" as const } : {}),
        next: {
          ...cleaned,
          origin: targetOrigin,
          earliestDepartureSec: Math.max(
            state.missedStopRecovery?.arrivalSec ?? ctx.clock.timeSec,
            ctx.clock.timeSec,
          ),
          activeLegIndex: nextIdx,
          progress: withinTransferPromptWindow ? "BOARDING_PROMPT" : "WAITING",
          boardedTripId: null,
          departedLegTripId: null,
          previousBoardedTripId: null,
          missedStopRecovery: null,
          liveTrainStatus: null,
          undoDeadlineMs: null,
          progressUpdatedAtMs: ctx.nowMs,
        },
      };
    }

    if (!sameLiveTrain(state.liveTrainStatus, liveTrainStatus) || state.skippedTripId) {
      return {
        changed: true,
        next: {
          ...cleaned,
          liveTrainStatus,
        },
      };
    }
    return { next: state, changed: false };
  }

  if (legs.length === 0) {
    return { next: state, changed: false };
  }

  const legIdx = Math.min(Math.max(0, state.activeLegIndex), legs.length - 1);
  const leg = legs[legIdx]!;
  const isFinalLeg = legIdx === legs.length - 1;

  if (state.progress === "WAITING" || state.progress === "BOARDING_PROMPT") {
    const previousExpired =
      state.previousBoardedTripId != null &&
      state.undoDeadlineMs != null &&
      ctx.nowMs > state.undoDeadlineMs;
    const autoMissAfterSec = legIdx > 0 ? TRANSFER_AUTO_MISS_AFTER_SEC : AUTO_MISS_AFTER_SEC;
    if (legDepartedStop(data, overlay, leg, ctx, autoMissAfterSec)) {
      return {
        changed: true,
        triggerStandby: { missedTripId: leg.tripId, fromSec: ctx.clock.timeSec },
        next: {
          ...(state.skippedTripId ? clearSkipState(state) : state),
          activeLegIndex: legIdx,
          progress: "ASSUMED_MISSED",
          boardedTripId: null,
          departedLegTripId: null,
          previousBoardedTripId: null,
          assumedMissedAtMs: ctx.nowMs,
          assumedMissedTripId: leg.tripId,
          undoDeadlineMs: ctx.nowMs + UNDO_WINDOW_MS,
          liveTrainStatus: null,
          progressUpdatedAtMs: ctx.nowMs,
        },
      };
    }
    const leadSec = legIdx > 0 ? TRANSFER_LEAD_SEC : BOARDING_LEAD_SEC;
    if (
      state.progress === "BOARDING_PROMPT" &&
      ctx.clock.timeSec < leg.departureSec - leadSec - 60
    ) {
      return {
        changed: true,
        next: {
          ...state,
          ...(previousExpired ? { previousBoardedTripId: null } : {}),
          activeLegIndex: legIdx,
          progress: "WAITING",
          progressUpdatedAtMs: ctx.nowMs,
        },
      };
    }
    if (state.progress === "WAITING" && ctx.clock.timeSec >= leg.departureSec - leadSec) {
      const clearSkip =
        Boolean(state.skippedTripId) &&
        hasSkippedTripDeparted(
          data,
          overlay,
          state.skippedTripId!,
          state.skippedOriginStationId ?? state.origin,
          state.skippedDepartureSec,
          ctx,
        );
      return {
        changed: true,
        pushHint: legIdx > 0 ? "TRANSFER_10M" : "BOARDING_10M",
        next: {
          ...(clearSkip ? clearSkipState(state) : state),
          ...(previousExpired ? { previousBoardedTripId: null } : {}),
          activeLegIndex: legIdx,
          progress: "BOARDING_PROMPT",
          progressUpdatedAtMs: ctx.nowMs,
        },
      };
    }
    if (
      state.skippedTripId &&
      hasSkippedTripDeparted(
        data,
        overlay,
        state.skippedTripId,
        state.skippedOriginStationId ?? state.origin,
        state.skippedDepartureSec,
        ctx,
      )
    ) {
      return {
        changed: true,
        next: {
          ...clearSkipState(state),
          ...(previousExpired ? { previousBoardedTripId: null } : {}),
        },
      };
    }
    if (previousExpired) {
      return {
        changed: true,
        next: {
          ...state,
          previousBoardedTripId: null,
        },
      };
    }
    return { next: state, changed: false };
  }

  if (state.progress === "ASSUMED_MISSED") {
    const graceMs =
      ctx.graceMs ?? (ctx.urgentCommit ? URGENT_AUTO_MISS_GRACE_MS : AUTO_MISS_GRACE_MS);
    const elapsed = state.assumedMissedAtMs != null ? ctx.nowMs - state.assumedMissedAtMs : graceMs;
    if (elapsed >= graceMs) {
      return {
        changed: true,
        triggerAutoMissCommit: {
          missedTripId: state.assumedMissedTripId ?? leg.tripId,
          fromSec: ctx.clock.timeSec,
        },
        next: {
          ...state,
          progress: "MISSED",
          boardedTripId: null,
          departedLegTripId: null,
          previousBoardedTripId: null,
          liveTrainStatus: null,
          progressUpdatedAtMs: ctx.nowMs,
        },
      };
    }
    return { next: state, changed: false };
  }

  if (state.progress === "BOARDED" || state.progress === "ARRIVAL_PROMPT") {
    const activeTripId = state.boardedTripId ?? leg.tripId;
    const originEtd = ctx.etdByStation?.[leg.originStationId] ?? ctx.etdAtOrigin;
    const alreadyDeparted = state.departedLegTripId === activeTripId;
    const activeLegForDeparture: TripLeg =
      activeTripId === leg.tripId ? leg : { ...leg, tripId: activeTripId };
    const startedDeparting =
      alreadyDeparted ||
      hasLegStartedDeparting(data, overlay, originEtd, activeLegForDeparture, ctx);
    const nextDepartedLegTripId = startedDeparting ? activeTripId : null;
    const departedChanged = (state.departedLegTripId ?? null) !== nextDepartedLegTripId;

    const derivedStatus = deriveRiderLiveTrainStatus(data, overlay, activeTripId, ctx.clock);
    const liveTrainStatus = derivedStatus
      ? {
          ...derivedStatus,
          ...(state.liveTrainStatus?.trainLength !== undefined
            ? { trainLength: state.liveTrainStatus.trainLength }
            : {}),
        }
      : null;

    if (!isFinalLeg) {
      const nextIdx = legIdx + 1;
      const nextLeg = legs[nextIdx]!;
      const withinTransferPromptWindow =
        ctx.clock.timeSec >= nextLeg.departureSec - TRANSFER_LEAD_SEC;
      const reachedTransfer =
        (liveTrainStatus?.stopIndex !== undefined &&
          liveTrainStatus.stopIndex > leg.destinationStopIndex) ||
        (liveTrainStatus?.status === "AT_STATION" &&
          liveTrainStatus.nextStationId === leg.destinationStationId &&
          ctx.clock.timeSec >= leg.arrivalSec - 30) ||
        ctx.clock.timeSec >= leg.arrivalSec + 30;

      const index = getTransitIndex(data);
      const activeTrip = index.tripById.get(activeTripId);
      const isSameLineWaitTransfer =
        leg.lineId === nextLeg.lineId &&
        Boolean(
          activeTrip?.stopTimes.some(
            ([pi], idx) =>
              idx > leg.destinationStopIndex &&
              index.platformByIndex[pi]?.stationId === nextLeg.destinationStationId,
          ),
        );
      const requireConfirm = Boolean(ctx.requireTransferConfirmation) || isSameLineWaitTransfer;

      if (requireConfirm) {
        const leftOriginStation = liveTrainStatus
          ? liveTrainStatus.nextStationId !== leg.originStationId &&
            (liveTrainStatus.stopIndex === undefined ||
              liveTrainStatus.stopIndex > leg.originStopIndex)
          : true;
        if (
          state.progress === "BOARDED" &&
          (reachedTransfer ||
            (startedDeparting &&
              leftOriginStation &&
              ctx.clock.timeSec >= leg.arrivalSec - ARRIVAL_LEAD_SEC))
        ) {
          return {
            changed: true,
            next: {
              ...state,
              progress: "ARRIVAL_PROMPT",
              departedLegTripId: nextDepartedLegTripId,
              liveTrainStatus,
              progressUpdatedAtMs: ctx.nowMs,
            },
          };
        }
      } else if (reachedTransfer) {
        const nextProgress: RiderLegStatus = withinTransferPromptWindow
          ? "BOARDING_PROMPT"
          : "WAITING";
        return {
          changed: true,
          ...(withinTransferPromptWindow ? { pushHint: "TRANSFER_10M" as const } : {}),
          next: {
            ...state,
            origin: nextLeg.originStationId,
            activeLegIndex: nextIdx,
            progress: nextProgress,
            boardedTripId: null,
            departedLegTripId: null,
            previousBoardedTripId: activeTripId,
            liveTrainStatus: null,
            undoDeadlineMs: ctx.nowMs + UNDO_WINDOW_MS,
            progressUpdatedAtMs: ctx.nowMs,
          },
        };
      }
    } else {
      const leftOriginStation = liveTrainStatus
        ? liveTrainStatus.nextStationId !== leg.originStationId &&
          (liveTrainStatus.stopIndex === undefined ||
            liveTrainStatus.stopIndex > leg.originStopIndex)
        : true;
      if (
        state.progress === "BOARDED" &&
        startedDeparting &&
        leftOriginStation &&
        ctx.clock.timeSec >= leg.arrivalSec - ARRIVAL_LEAD_SEC
      ) {
        return {
          changed: true,
          next: {
            ...state,
            progress: "ARRIVAL_PROMPT",
            departedLegTripId: nextDepartedLegTripId,
            liveTrainStatus,
            progressUpdatedAtMs: ctx.nowMs,
          },
        };
      }
      if (
        state.progress === "ARRIVAL_PROMPT" &&
        !(
          state.quietArrivalSuppressedUntilMs != null &&
          ctx.nowMs < state.quietArrivalSuppressedUntilMs
        ) &&
        ctx.clock.timeSec >= leg.arrivalSec + QUIET_ARRIVAL_AFTER_SEC
      ) {
        return {
          changed: true,
          next: {
            ...state,
            progress: "LIKELY_ARRIVED",
            departedLegTripId: nextDepartedLegTripId,
            liveTrainStatus: null,
            undoDeadlineMs: ctx.nowMs + UNDO_WINDOW_MS,
            progressUpdatedAtMs: ctx.nowMs,
          },
        };
      }
    }

    if (!sameLiveTrain(state.liveTrainStatus, liveTrainStatus) || departedChanged) {
      return {
        changed: true,
        next: {
          ...state,
          departedLegTripId: nextDepartedLegTripId,
          liveTrainStatus,
          ...(departedChanged ? { progressUpdatedAtMs: ctx.nowMs } : {}),
        },
      };
    }
  }

  return { next: state, changed: false };
}
