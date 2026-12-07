import type { StationId } from "@tidebound/bart-data";
import {
  ARRIVAL_LEAD_SEC,
  type SyncBreakReason,
  type SyncItinerary,
  type TripLeg,
} from "@tidebound/bart-math";

import type { SyncChangedFields, SyncSession, SyncSessionRider } from "./types";

export type LocalRiderPlan = SyncItinerary["riders"][number];

/** Picks the rider plan matching `myRiderId` (falling back to the first rider). */
export function pickLocalRiderPlan(
  itinerary: SyncItinerary | null | undefined,
  myRiderId: string | null | undefined,
): LocalRiderPlan | null {
  const riders = itinerary?.riders;
  if (!riders || riders.length === 0) return null;
  if (myRiderId) {
    return riders.find((r) => r.riderId === myRiderId) ?? riders[0]!;
  }
  return riders[0]!;
}

/** Computes field-level diff highlights relative to `myRiderId`'s leg. */
export function diffItineraryFields(
  prev: SyncItinerary | null | undefined,
  next: SyncItinerary | null | undefined,
  myRiderId?: string | null,
): SyncChangedFields | undefined {
  if (!prev || !next) return undefined;
  const changed: SyncChangedFields = {};
  const pLocal = pickLocalRiderPlan(prev, myRiderId);
  const nLocal = pickLocalRiderPlan(next, myRiderId);
  if (pLocal && nLocal) {
    if (pLocal.departureSec !== nLocal.departureSec) changed.departureTime = true;
  }
  if (prev.meetTimeSec !== next.meetTimeSec) changed.meetTime = true;
  if (pLocal && nLocal && pLocal.finalArrivalSec !== nLocal.finalArrivalSec) {
    changed.arrivalTime = true;
  }
  return Object.keys(changed).length > 0 ? changed : undefined;
}

/** True when the local rider's trip IDs, boarding stations, or platforms changed between plans. */
export function didLocalTrainChange(
  prev: SyncItinerary | null | undefined,
  next: SyncItinerary | null | undefined,
  myRiderId: string | null | undefined,
): boolean {
  if (!prev || !next) return true;
  const pLocal = pickLocalRiderPlan(prev, myRiderId);
  const nLocal = pickLocalRiderPlan(next, myRiderId);
  if (!pLocal || !nLocal || nLocal.legs.length === 0) return true;
  if (nLocal.legs.length > pLocal.legs.length) return true;
  // Compare against trailing suffix when completed prior legs were trimmed (e.g. after transfer).
  const offset = pLocal.legs.length - nLocal.legs.length;
  return nLocal.legs.some((leg, i) => {
    const prevLeg = pLocal.legs[offset + i]!;
    return (
      leg.tripId !== prevLeg.tripId ||
      leg.originStationId !== prevLeg.originStationId ||
      leg.originPlatformCode !== prevLeg.originPlatformCode
    );
  });
}

/** Resolves `isSelf` and `friendLabel` for `formatSyncBreakReason` relative to `myRiderId`. */
export function resolveBreakBannerActor(
  session: Pick<SyncSession, "riders">,
  myRiderId: string | null | undefined,
  reason: SyncBreakReason,
): { isSelf: boolean; friendLabel?: string } {
  const selfId = myRiderId ?? session.riders[0]?.id;
  const isSelf = selfId ? reason.riderId === selfId : false;
  const actor =
    session.riders.find((r) => r.id === reason.riderId) ??
    session.riders.find((r) => r.id !== selfId);
  const friendLabel = isSelf ? session.riders.find((r) => r.id !== selfId)?.label : actor?.label;
  return {
    isSelf,
    friendLabel: friendLabel && friendLabel !== "You" ? friendLabel : undefined,
  };
}

/**
 * Only offer "Missed stop" once the boarded train is heading to (or past) this leg's
 * actual exit station (transfer stop or final destination), rather than stops ahead.
 */
export function canShowMissedStop(
  rider: Pick<
    SyncSessionRider,
    | "progress"
    | "boardedTripId"
    | "departedLegTripId"
    | "previousBoardedTripId"
    | "activeLegIndex"
    | "undoDeadlineMs"
    | "liveTrainStatus"
  >,
  activeLeg:
    | Pick<TripLeg, "destinationStationId" | "destinationStopIndex" | "departureSec" | "arrivalSec">
    | undefined,
  nowSec: number | null,
  nowMs?: number | null,
): boolean {
  if (
    (rider.progress === "WAITING" || rider.progress === "BOARDING_PROMPT") &&
    (rider.activeLegIndex ?? 0) > 0 &&
    Boolean(rider.previousBoardedTripId) &&
    rider.undoDeadlineMs != null
  ) {
    return nowMs != null && nowMs > 0 && nowMs <= rider.undoDeadlineMs;
  }

  if (!rider.boardedTripId || !activeLeg) return false;
  if (rider.progress !== "BOARDED" && rider.progress !== "ARRIVAL_PROMPT") return false;
  if (rider.departedLegTripId === null) return false;

  const live = rider.liveTrainStatus;
  if (live) {
    if (live.stopIndex !== undefined && live.stopIndex > activeLeg.destinationStopIndex) {
      return true;
    }
    if (live.nextStationId === activeLeg.destinationStationId) {
      return (
        live.status === "AT_STATION" ||
        live.etaNextSec <= 90 ||
        (rider.departedLegTripId === rider.boardedTripId &&
          nowSec !== null &&
          nowSec >= activeLeg.arrivalSec - 90)
      );
    }
    return (
      nowSec !== null &&
      nowSec >= activeLeg.arrivalSec - 60 &&
      (rider.departedLegTripId !== null || nowSec >= activeLeg.departureSec)
    );
  }

  if (rider.progress === "ARRIVAL_PROMPT") return true;
  return (
    nowSec !== null &&
    nowSec >= activeLeg.departureSec &&
    nowSec >= activeLeg.arrivalSec - ARRIVAL_LEAD_SEC
  );
}

export interface RiderActiveLocation {
  /** Station shown inline on the rider's top row while waiting/transferring; null once boarded or arrived. */
  stationId: StationId | null;
  /** Active train trip ID when the rider is on a train. */
  boardedTripId: string | null;
  /** Station to focus on `/map` when not tracking a boarded train. */
  mapStationId: StationId;
  /** True when the rider has reached their destination. */
  arrived: boolean;
}

/**
 * Resolves the rider's current active location so Train Sync stops showing
 * a stale starting station once they've boarded, transferred, or arrived.
 */
export function resolveRiderActiveLocation(
  rider: Pick<
    SyncSessionRider,
    "id" | "origin" | "progress" | "boardedTripId" | "departedLegTripId" | "activeLegIndex"
  >,
  session: Pick<SyncSession, "itinerary" | "destination">,
): RiderActiveLocation {
  const riderPlan = session.itinerary?.riders.find((rp) => rp.riderId === rider.id);
  const waitStationId = riderPlan?.legs[rider.activeLegIndex ?? 0]?.originStationId ?? rider.origin;

  const isOnTrain =
    Boolean(rider.boardedTripId) &&
    (rider.progress === "BOARDED" ||
      rider.progress === "ARRIVAL_PROMPT" ||
      rider.progress === "MISSED_STOP") &&
    (rider.departedLegTripId === undefined || rider.departedLegTripId === rider.boardedTripId);
  const arrived = rider.progress === "ARRIVED" || rider.progress === "LIKELY_ARRIVED";
  const boardedTripId = isOnTrain && rider.boardedTripId ? rider.boardedTripId : null;
  const destinationId =
    session.destination ??
    session.itinerary?.destination ??
    session.itinerary?.meetStationId ??
    waitStationId;

  if (arrived) {
    return {
      stationId: null,
      boardedTripId: null,
      mapStationId: destinationId,
      arrived: true,
    };
  }

  if (isOnTrain) {
    return {
      stationId: null,
      boardedTripId,
      mapStationId: waitStationId,
      arrived: false,
    };
  }

  return {
    stationId: waitStationId,
    boardedTripId: null,
    mapStationId: waitStationId,
    arrived: false,
  };
}

export function formatArrivalCountdown(etaMin: number | null): {
  headline: string;
  detail: string | null;
} {
  if (etaMin !== null && etaMin >= 1) {
    return { headline: "Arriving", detail: `~${etaMin} min` };
  }
  return { headline: "Arriving now", detail: null };
}

export function formatBoardingCountdown(
  departureSec: number,
  nowSec: number,
  isTransfer: boolean,
): {
  label: string;
  minutes: number | null;
  headlineOverride: string | undefined;
  titleText: string;
} {
  const label = isTransfer ? "Transfer in" : "Board in";
  const deltaSec = departureSec - nowSec;
  if (deltaSec <= -30) {
    return {
      label,
      minutes: null,
      headlineOverride: "Train departed",
      titleText: "Train departed",
    };
  }
  if (deltaSec <= 30) {
    return { label, minutes: null, headlineOverride: "Departing now", titleText: "Departing now" };
  }
  const minutes = Math.max(1, Math.round(deltaSec / 60));
  return {
    label,
    minutes,
    headlineOverride: undefined,
    titleText: `${label} ${minutes} min`,
  };
}
