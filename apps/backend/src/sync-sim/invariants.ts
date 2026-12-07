import {
  getTransitIndex,
  resolveTripSchedule,
  toServiceClock,
  type BartStaticData,
  type RealtimeOverlay,
} from "@tidebound/bart-math";

import type { SyncSession, SyncSessionRider } from "../stores/types";

export type SimActionKind =
  | "createRoom"
  | "join"
  | "board"
  | "undoBoard"
  | "miss"
  | "madeIt"
  | "missedStop"
  | "arrived"
  | "catchNext"
  | "onTime"
  | "setCar"
  | "overrideTrain"
  | "undoOverride"
  | "editOrigin"
  | "suggestDestination"
  | "resolveRequest"
  | "transferHost"
  | "kick"
  | "lockRoom"
  | "plan"
  | "advance"
  | "recordedTick";

export interface InvariantContext {
  action: SimActionKind;
  actorRiderId?: string;
  nowMs: number;
  overlay: RealtimeOverlay;
  staticData: BartStaticData;
  /** Live departure threshold check can pass explicit HTTP expectation flag for strict override expiry. */
  stepIndex?: number;
}

const TRANSITIONAL_BOARDING_ACTIONS = new Set<SimActionKind>([
  "undoBoard",
  "undoOverride",
  "overrideTrain",
  "arrived",
  "missedStop",
  "editOrigin",
]);

function riderTripSignature(session: SyncSession | null): string {
  if (!session?.itinerary) return "none";
  return session.itinerary.riders
    .map(
      (rp) =>
        `${rp.riderId}:${rp.legs.map((l) => `${l.tripId}@${l.originStationId}->${l.destinationStationId}`).join(",")}`,
    )
    .join("|");
}

function isTripCanceledOrShortTurnedForLeg(
  staticData: BartStaticData,
  overlay: RealtimeOverlay,
  tripId: string,
  serviceDate: string,
  destinationStationId: string | undefined,
): boolean {
  const tu = overlay.trips[tripId];
  if (!tu) return false;
  if (tu.canceled) return true;
  if (!destinationStationId) return false;
  const index = getTransitIndex(staticData);
  const rawTrip = index.tripById.get(tripId);
  if (!rawTrip) return true;
  const resolved = resolveTripSchedule(rawTrip, index, overlay, serviceDate);
  if (resolved.canceled) return true;
  const destStop = resolved.stops.find((s) => s.stationId === destinationStationId);
  return destStop ? destStop.skipped : true;
}

function fail(name: string, detail: string, ctx: InvariantContext): never {
  throw new Error(
    `[Invariant ${name}] step=${ctx.stepIndex ?? "?"} action=${ctx.action} now=${ctx.nowMs}: ${detail}`,
  );
}

/**
 * Checks all 9 Layer-0 backend invariants across every session state transition (`prev -> next`).
 */
export function assertBackendInvariants(
  prev: SyncSession | null,
  next: SyncSession | null,
  ctx: InvariantContext,
): void {
  if (!next) return;

  // #9 Room & revision integrity
  if (next.riders.length > 4) {
    fail("#9", `riders.length=${next.riders.length} exceeds cap 4`, ctx);
  }
  if (prev && next.revision < prev.revision) {
    fail("#9", `revision regressed ${prev.revision} -> ${next.revision}`, ctx);
  }
  if (next.itinerary) {
    if (!Number.isFinite(next.itinerary.meetTimeSec) || !Number.isFinite(next.itinerary.scoreSec)) {
      fail("#9", `non-finite itinerary timing meetTime=${next.itinerary.meetTimeSec}`, ctx);
    }
    for (const rp of next.itinerary.riders) {
      for (const leg of rp.legs) {
        if (
          !Number.isFinite(leg.departureSec) ||
          !Number.isFinite(leg.arrivalSec) ||
          leg.arrivalSec < leg.departureSec
        ) {
          fail(
            "#9",
            `invalid leg times on rider ${rp.riderId} trip ${leg.tripId}: ${leg.departureSec} -> ${leg.arrivalSec}`,
            ctx,
          );
        }
      }
      for (const xfer of rp.transfers) {
        if (!Number.isFinite(xfer.waitSec) || xfer.waitSec < 0) {
          fail("#9", `negative/NaN transfer waitSec=${xfer.waitSec} on ${rp.riderId}`, ctx);
        }
      }
    }
  }

  // #3 No self-canceling backtrack unless nexusHint explicitly forces one
  if (next.itinerary && !next.nexusHint) {
    for (const rp of next.itinerary.riders) {
      if (rp.legs.length === 0) continue;
      const visited = [rp.legs[0]!.originStationId, ...rp.legs.map((l) => l.destinationStationId)];
      const seen = new Set<string>();
      for (const stn of visited) {
        if (seen.has(stn)) {
          fail("#3", `backtracking repeat station ${stn} in legs [${visited.join("->")}]`, ctx);
        }
        seen.add(stn);
      }
    }
  }

  // #2 No destination boomerang once all riders are boarded on final leg to destination
  if (prev && next.destination && next.itinerary && prev.itinerary) {
    const dest = next.destination;
    const allPrevOnFinalToDest =
      prev.riders.length >= 2 &&
      prev.riders.every((r) => {
        if (r.progress !== "BOARDED" && r.progress !== "ARRIVAL_PROMPT") return false;
        const rp = prev.itinerary!.riders.find((p) => p.riderId === r.id);
        const legIdx = r.activeLegIndex ?? 0;
        return Boolean(
          rp && legIdx === rp.legs.length - 1 && rp.legs[legIdx]?.destinationStationId === dest,
        );
      });
    if (allPrevOnFinalToDest) {
      for (const rp of next.itinerary.riders) {
        const destHits = rp.legs.filter((l) => l.destinationStationId === dest);
        if (rp.legs.some((l) => l.originStationId === dest) || destHits.length > 1) {
          fail(
            "#2",
            `destination boomerang for rider ${rp.riderId}: legs=${rp.legs.map((l) => `${l.originStationId}->${l.destinationStationId}`).join(",")}`,
            ctx,
          );
        }
      }
    }
  }

  const prevById = new Map<string, SyncSessionRider>((prev?.riders ?? []).map((r) => [r.id, r]));
  const clock = toServiceClock(new Date(ctx.nowMs));

  for (const nr of next.riders) {
    const pr = prevById.get(nr.id);
    if (!pr) continue;

    // #1 No mid-transfer teleport back to earlier join station at activeLegIndex 0
    const prevLegIdx = pr.activeLegIndex ?? 0;
    const nextLegIdx = nr.activeLegIndex ?? 0;
    const prevWaitingAtTransfer =
      prevLegIdx > 0 && (pr.progress === "WAITING" || pr.progress === "BOARDING_PROMPT");
    const explicitResetAction = ctx.action === "editOrigin" && ctx.actorRiderId === nr.id;
    if (
      prevWaitingAtTransfer &&
      !explicitResetAction &&
      nr.progress !== "MISSED_STOP" &&
      nr.progress !== "ARRIVED" &&
      nr.progress !== "LIKELY_ARRIVED" &&
      nextLegIdx === 0 &&
      pr.initialOrigin &&
      nr.origin === pr.initialOrigin &&
      pr.origin !== pr.initialOrigin
    ) {
      fail(
        "#1",
        `mid-transfer teleport on rider ${nr.id}: legIndex ${prevLegIdx} -> 0, origin ${pr.origin} -> ${nr.origin}`,
        ctx,
      );
    }

    // #4 Boarded riders never silently dropped
    if (
      pr.progress === "BOARDED" &&
      pr.boardedTripId &&
      next.status !== "PAUSED" &&
      !(
        TRANSITIONAL_BOARDING_ACTIONS.has(ctx.action) &&
        (!ctx.actorRiderId || ctx.actorRiderId === nr.id)
      )
    ) {
      const keptTrip = nr.boardedTripId === pr.boardedTripId;
      const reachedTransfer = nr.previousBoardedTripId === pr.boardedTripId;
      const completedLeg = nr.progress === "ARRIVED" || nr.progress === "LIKELY_ARRIVED";
      const prevPlan = prev?.itinerary?.riders.find((p) => p.riderId === nr.id);
      const prevLegDest = prevPlan?.legs[pr.activeLegIndex ?? 0]?.destinationStationId;
      const tripBrokenInOverlay = isTripCanceledOrShortTurnedForLeg(
        ctx.staticData,
        ctx.overlay,
        pr.boardedTripId,
        next.itinerary?.serviceDate ?? clock.serviceDate,
        prevLegDest,
      );
      if (!keptTrip && !reachedTransfer && !completedLeg && !tripBrokenInOverlay) {
        fail(
          "#4",
          `boarded rider ${nr.id} silently dropped boardedTripId=${pr.boardedTripId} (now progress=${nr.progress}, boardedTripId=${nr.boardedTripId ?? "null"})`,
          ctx,
        );
      }
    }

    // #5 Catch next sticks across delays
    const skipUnchanged =
      pr.skippedTripId &&
      nr.skippedTripId === pr.skippedTripId &&
      ctx.action !== "onTime" &&
      ctx.action !== "arrived";
    if (skipUnchanged && next.itinerary) {
      const nrPlan = next.itinerary.riders.find((p) => p.riderId === nr.id);
      const activePlannedTrip = nrPlan?.legs[nr.activeLegIndex ?? 0]?.tripId;
      if (activePlannedTrip === nr.skippedTripId) {
        fail("#5", `rider ${nr.id} snapped back onto skippedTripId=${nr.skippedTripId}`, ctx);
      }
    }

    // #6 Minimum ASSUMED_MISSED grace (>= 15 s) & no pre-departure auto-miss
    if (pr.progress !== "ASSUMED_MISSED" && nr.progress === "ASSUMED_MISSED" && prev?.itinerary) {
      const prevPlan = prev.itinerary.riders.find((p) => p.riderId === nr.id);
      const leg = prevPlan?.legs[pr.activeLegIndex ?? 0];
      if (leg && clock.timeSec < leg.departureSec) {
        fail(
          "#6",
          `rider ${nr.id} entered ASSUMED_MISSED before departure (${clock.timeSec} < ${leg.departureSec})`,
          ctx,
        );
      }
    }
    if (
      pr.progress === "ASSUMED_MISSED" &&
      nr.progress === "MISSED" &&
      ctx.action !== "miss" &&
      pr.assumedMissedAtMs != null
    ) {
      const graceElapsed = ctx.nowMs - pr.assumedMissedAtMs;
      if (graceElapsed < 15_000) {
        fail(
          "#6",
          `rider ${nr.id} auto-committed MISSED too fast (${graceElapsed}ms < 15000ms)`,
          ctx,
        );
      }
    }

    // #7 Locked manualOverride stays on legs[0].tripId unless canceled/short-turned or reverted
    if (
      nr.manualOverride &&
      nr.boardedTripId &&
      next.itinerary &&
      ctx.action !== "undoOverride" &&
      (nr.activeLegIndex ?? 0) === 0
    ) {
      const nrPlan = next.itinerary.riders.find((p) => p.riderId === nr.id);
      const firstTrip = nrPlan?.legs[0]?.tripId;
      if (
        firstTrip &&
        firstTrip !== nr.boardedTripId &&
        !isTripCanceledOrShortTurnedForLeg(
          ctx.staticData,
          ctx.overlay,
          nr.boardedTripId,
          next.itinerary.serviceDate,
          nrPlan?.legs[0]?.destinationStationId,
        )
      ) {
        fail(
          "#7",
          `locked manualOverride rider ${nr.id} drifted off ${nr.boardedTripId} onto ${firstTrip}`,
          ctx,
        );
      }
    }
  }

  // #8 Stale lastChangeSummary check when automatic planChanged shifts trips & no quiet rev churn
  if (prev && (ctx.action === "advance" || ctx.action === "recordedTick")) {
    const prevSig = riderTripSignature(prev);
    const nextSig = riderTripSignature(next);
    if (prevSig !== nextSig && next.status === "ADJUSTED") {
      if (
        next.lastChangeSummary &&
        /joined from|changed starting station|left the sync|removed by/i.test(
          next.lastChangeSummary,
        )
      ) {
        fail(
          "#8",
          `stale lastChangeSummary kept after plan change: "${next.lastChangeSummary}"`,
          ctx,
        );
      }
    }
  }
}
