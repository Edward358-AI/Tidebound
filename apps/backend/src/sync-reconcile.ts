import type { StationId } from "@tidebound/bart-data";
import {
  BOARDING_LEAD_SEC,
  TRANSFER_LEAD_SEC,
  type RiderLiveTrainStatus,
  type SyncItinerary,
} from "@tidebound/bart-math";

import type { SyncSessionRider } from "./stores/types";

/**
 * Resolve each rider's active departure/anchor station for `buildLockedTripsForRiders`:
 * - Arrived riders anchor at the meet/destination station.
 * - Boarded or mid-transfer (`activeLegIndex > 0`) riders anchor at their current leg's origin.
 * - Unboarded Leg-0 riders anchor at `r.origin` so explicit station edits take effect immediately.
 */
export function withLockOrigins(
  riders: readonly SyncSessionRider[],
  itinerary: SyncItinerary | null | undefined,
  destination?: StationId,
): Array<SyncSessionRider & { boardingStationId: StationId }> {
  return riders.map((r) => {
    if (r.progress === "ARRIVED" || r.progress === "LIKELY_ARRIVED") {
      return {
        ...r,
        boardingStationId:
          destination ?? itinerary?.destination ?? itinerary?.meetStationId ?? r.origin,
      };
    }
    const isBoardedOrTransferring =
      r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT" || (r.activeLegIndex ?? 0) > 0;
    const rp = itinerary?.riders.find((item) => item.riderId === r.id);
    const legOrigin = rp?.legs[r.activeLegIndex ?? 0]?.originStationId;
    return {
      ...r,
      boardingStationId: isBoardedOrTransferring ? (legOrigin ?? r.origin) : r.origin,
    };
  });
}

export interface ReconcileRidersOptions {
  keepUndoRiderIds?: ReadonlySet<string>;
  prevItinerary?: SyncItinerary | null;
  refreshLiveStatus?: (
    rider: SyncSessionRider,
    prevLegOrigin: StationId,
  ) => RiderLiveTrainStatus | null;
}

/**
 * Reconcile rider progress states against a newly planned itinerary while preserving
 * finished riders (`ARRIVED`, `LIKELY_ARRIVED`, `MISSED_STOP`), boarded riders still on
 * a matching leg, and transfer-station origins for waiting leg > 0 riders.
 */
export function reconcileRidersWithPlan(
  riders: readonly SyncSessionRider[],
  itinerary: SyncItinerary | null,
  clock: { timeSec: number },
  now: number,
  opts?: ReconcileRidersOptions,
): SyncSessionRider[] {
  return riders.map((r) => {
    const keepUndo = opts?.keepUndoRiderIds?.has(r.id) ?? false;

    if (
      r.progress === "ARRIVED" ||
      r.progress === "LIKELY_ARRIVED" ||
      r.progress === "MISSED_STOP"
    ) {
      return r;
    }

    if (r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT") {
      if (!itinerary) {
        return r;
      }
      const nextRiderPlan = itinerary.riders.find((rp) => rp.riderId === r.id);
      const matchIdx = r.boardedTripId
        ? (nextRiderPlan?.legs.findIndex((l) => l.tripId === r.boardedTripId) ?? -1)
        : -1;
      if (matchIdx >= 0) {
        const prevLegOrigin =
          opts?.prevItinerary?.riders.find((item) => item.riderId === r.id)?.legs[
            r.activeLegIndex ?? 0
          ]?.originStationId ?? r.origin;
        return {
          ...r,
          activeLegIndex: matchIdx,
          departedLegTripId: r.departedLegTripId ?? null,
          previousBoardedTripId: null,
          ...(opts?.refreshLiveStatus && r.boardedTripId
            ? { liveTrainStatus: opts.refreshLiveStatus(r, prevLegOrigin) }
            : {}),
          assumedMissedAtMs: null,
          assumedMissedTripId: keepUndo ? (r.assumedMissedTripId ?? null) : null,
          undoDeadlineMs: keepUndo ? (r.undoDeadlineMs ?? null) : null,
          missedStopRecovery: null,
        };
      }
      const firstLeg = nextRiderPlan?.legs[0];
      const nextProgress =
        firstLeg && clock.timeSec >= firstLeg.departureSec - TRANSFER_LEAD_SEC
          ? ("BOARDING_PROMPT" as const)
          : ("WAITING" as const);
      return {
        ...r,
        activeLegIndex: 0,
        progress: nextProgress,
        boardedTripId: null,
        departedLegTripId: null,
        previousBoardedTripId: null,
        carPosition: null,
        manualOverride: false,
        manualOverrideUndoDeadlineMs: null,
        liveTrainStatus: null,
        assumedMissedAtMs: null,
        assumedMissedTripId: keepUndo ? (r.assumedMissedTripId ?? null) : null,
        undoDeadlineMs: keepUndo ? (r.undoDeadlineMs ?? null) : null,
        missedStopRecovery: null,
        quietArrivalSuppressedUntilMs: null,
        progressUpdatedAtMs: now,
      };
    }

    const nextRiderPlan = itinerary?.riders.find((rp) => rp.riderId === r.id);
    const anchoredOrigin =
      itinerary && (r.activeLegIndex ?? 0) > 0 && nextRiderPlan ? nextRiderPlan.origin : r.origin;
    const firstLeg = nextRiderPlan?.legs[0];
    const nextProgress =
      r.progress === "BOARDING_PROMPT" &&
      firstLeg &&
      clock.timeSec >= firstLeg.departureSec - BOARDING_LEAD_SEC
        ? ("BOARDING_PROMPT" as const)
        : ("WAITING" as const);

    return {
      ...r,
      origin: anchoredOrigin,
      activeLegIndex: 0,
      progress: nextProgress,
      boardedTripId: null,
      departedLegTripId: null,
      previousBoardedTripId: null,
      carPosition: null,
      manualOverride: false,
      manualOverrideUndoDeadlineMs: null,
      liveTrainStatus: null,
      assumedMissedAtMs: null,
      assumedMissedTripId: keepUndo ? (r.assumedMissedTripId ?? null) : null,
      undoDeadlineMs: keepUndo ? (r.undoDeadlineMs ?? null) : null,
      missedStopRecovery: null,
      quietArrivalSuppressedUntilMs: null,
      progressUpdatedAtMs: now,
    };
  });
}
