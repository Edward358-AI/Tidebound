import {
  BOARDING_LEAD_SEC,
  deriveMissedStopRecovery,
  deriveTrainPosition,
  deriveUpcomingStops,
  findOverrideTrainCandidates,
  hasLegStartedDeparting,
  MANUAL_TRAIN_OVERRIDE_UNDO_MS,
  QUIET_ARRIVAL_AFTER_SEC,
  resolveTripSchedule,
  TRANSFER_LEAD_SEC,
  UNDO_WINDOW_MS,
  type SyncItinerary,
  type TripLeg,
} from "@tidebound/bart-math";
import { Router } from "express";

import { resolveSessionExpiresAtMs } from "../stores/session-store";
import { buildSnapshotMeta } from "../stores/snapshot-store";
import type { SyncSession } from "../stores/types";
import type { V1Context } from "./v1-context";
import { progressBodySchema, resolveClockInput } from "./v1-schemas";

export function createSyncProgressRouter(ctx: V1Context): Router {
  const router = Router();
  const {
    deps,
    staticData,
    snapshotStore,
    sessionStore,
    sessionTtlMs,
    nowMs,
    index,
    syncLookupIpLimiter,
    syncMutationRiderLimiter,
    enforceRateLimit,
    stationLabel,
    requireSelf,
    resolveLiveTrainStatusWithLength,
    recomputeSyncFields,
  } = ctx;

  // GET /v1/sync/:code/riders/:riderId/override-trains (Self-only ±15 min trains at rider's active station)
  router.get("/sync/:code/riders/:riderId/override-trains", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const targetRiderId = String(req.params.riderId ?? "").trim();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = requireSelf(res, session, targetRiderId, req);
    if (!actorId) return;
    if (
      !enforceRateLimit(
        res,
        syncLookupIpLimiter,
        `${code}:${actorId}`,
        now,
        "Too many train lookups. Wait a moment and try again.",
      )
    ) {
      return;
    }

    const rider = session.riders.find((r) => r.id === targetRiderId);
    if (!rider) {
      res.status(404).json({ error: `Rider "${targetRiderId}" not found in sync` });
      return;
    }
    if (
      session.status === "COMPLETED" ||
      rider.progress === "BOARDED" ||
      rider.progress === "ARRIVAL_PROMPT" ||
      rider.progress === "ARRIVED" ||
      rider.progress === "LIKELY_ARRIVED" ||
      rider.progress === "MISSED_STOP"
    ) {
      res.status(409).json({ error: "Train override is only available before boarding." });
      return;
    }

    const activeItinerary =
      session.status === "BROKEN" && session.brokenReplacementItinerary
        ? session.brokenReplacementItinerary
        : session.itinerary;
    const riderPlan = activeItinerary?.riders.find((rp) => rp.riderId === rider.id);
    const legIdx = rider.activeLegIndex ?? 0;
    const riderLeg = riderPlan?.legs[legIdx];
    const stationId = riderLeg?.originStationId ?? rider.origin;

    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const trains = findOverrideTrainCandidates(staticData, snapshot.overlay, {
      stationId,
      clock,
      plannedTripId: riderLeg?.tripId ?? null,
    });

    res.json({
      stationId,
      trains,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // POST /v1/sync/:code/riders/:riderId/progress (Self-only rider check-in / miss / recovery)
  router.post("/sync/:code/riders/:riderId/progress", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const targetRiderId = String(req.params.riderId ?? "").trim();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = requireSelf(res, session, targetRiderId, req);
    if (!actorId) return;
    if (
      !enforceRateLimit(
        res,
        syncMutationRiderLimiter,
        `${code}:${actorId}`,
        now,
        "Too many room updates. Wait a moment and try again.",
      )
    ) {
      return;
    }

    const parsed = progressBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid progress payload", details: parsed.error.issues });
      return;
    }

    const rider = session.riders.find((r) => r.id === targetRiderId);
    if (!rider) {
      res.status(404).json({ error: `Rider "${targetRiderId}" not found in sync` });
      return;
    }

    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const evalDate = new Date(now);
    const feedsFresh = !buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs).stale;
    const hasLiveEtd = Object.keys(snapshot.etdByStation).length > 0;
    const resolveDepartedLegTripId = (
      tripId: string,
      leg:
        | Pick<
            TripLeg,
            | "tripId"
            | "lineId"
            | "originStationId"
            | "originPlatformCode"
            | "originStopIndex"
            | "departureSec"
          >
        | undefined,
      originStationId: typeof rider.origin,
    ): string | null => {
      const tripLineId =
        leg?.lineId ?? index.routeById.get(index.tripById.get(tripId)?.routeId ?? "")?.lineId ?? "";
      const targetLeg =
        leg && leg.tripId === tripId
          ? leg
          : {
              tripId,
              lineId: tripLineId,
              originStationId,
              originPlatformCode: leg?.originPlatformCode ?? "",
              originStopIndex: 0,
              departureSec: leg?.departureSec ?? clock.timeSec,
            };
      return hasLegStartedDeparting(
        staticData,
        snapshot.overlay,
        snapshot.etdByStation[originStationId],
        targetLeg,
        { nowMs: now, clock, hasLiveEtd, feedsFresh },
      )
        ? tripId
        : null;
    };
    const activeItinerary =
      session.status === "BROKEN" && session.brokenReplacementItinerary
        ? session.brokenReplacementItinerary
        : session.itinerary;
    const riderPlan = activeItinerary?.riders.find((rp) => rp.riderId === rider.id);
    const legIdx = rider.activeLegIndex ?? 0;
    const riderLeg = riderPlan?.legs[legIdx];

    const computeMinNextDepSec = (missedTripId: string | null): number => {
      const missedTripObj = missedTripId ? index.tripById.get(missedTripId) : undefined;
      const waitStationId = riderLeg?.originStationId ?? rider.origin;
      const missedOriginDepRaw = missedTripObj?.stopTimes.find(
        ([pi]) => index.platformByIndex[pi]?.stationId === waitStationId,
      )?.[2];
      const missedOriginDepSec =
        missedOriginDepRaw !== undefined && missedTripId
          ? missedOriginDepRaw + (snapshot.overlay.trips[missedTripId]?.delaySec ?? 0)
          : undefined;
      return riderLeg
        ? Math.max(
            rider.earliestDepartureSec ?? 0,
            riderLeg.departureSec + 1,
            (missedOriginDepSec ?? 0) + 1,
          )
        : Math.max(rider.earliestDepartureSec ?? clock.timeSec, clock.timeSec) + 60;
    };

    const preserveBoardedItinerary = (
      riders: SyncSession["riders"],
    ): SyncItinerary | null => {
      const hasBoardedRider = riders.some(
        (r) => r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT",
      );
      if (!hasBoardedRider || !session.itinerary) return null;
      return {
        ...session.itinerary,
        riders: session.itinerary.riders.map((rp) => {
          const st = riders.find((r) => r.id === rp.riderId);
          if (st && (st.progress === "BOARDED" || st.progress === "ARRIVAL_PROMPT")) {
            return rp;
          }
          return {
            ...rp,
            legs: [],
            transfers: [],
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: null,
            instructions: [],
          };
        }),
      };
    };

    const buildMissReplan = (missedTripId: string | null, minNextDepSec: number): SyncSession => {
      const nextOrigin = legIdx > 0 && riderLeg ? riderLeg.originStationId : rider.origin;
      const bumpedRiders = session.riders.map((r) =>
        r.id === rider.id
          ? {
              ...r,
              origin: nextOrigin,
              earliestDepartureSec: minNextDepSec,
              skippedTripId: null,
              skippedOriginStationId: null,
              skippedDepartureSec: null,
              activeLegIndex: 0,
              progress: "WAITING" as const,
              boardedTripId: null,
              departedLegTripId: null,
              previousBoardedTripId: null,
              carPosition: null,
              progressUpdatedAtMs: now,
              assumedMissedAtMs: null,
              assumedMissedTripId: missedTripId,
              undoDeadlineMs: now + UNDO_WINDOW_MS,
              missedStopRecovery: null,
              liveTrainStatus: null,
            }
          : r,
      );
      const base: SyncSession = {
        ...session,
        updatedAtMs: now,
        revision: (session.revision ?? 1) + 1,
        riders: bumpedRiders,
      };
      const fields = recomputeSyncFields(base, snapshot, clock, {
        clockMs: now,
        keepUndoRiderId: rider.id,
      });
      if (!fields.itinerary) {
        return {
          ...base,
          ...fields,
          itinerary: preserveBoardedItinerary(fields.riders),
          status: "NO_SERVICE_REMAINING",
          lastChangeSummary: `${rider.label} missed the last train for today`,
        };
      }
      return {
        ...base,
        ...fields,
        lastChangeSummary: `${rider.label} missed their train — updated sync plan`,
      };
    };

    const buildRevertOverride = (): { updated: SyncSession; changeSummary: string } => {
      const revertedBase: SyncSession = {
        ...session,
        updatedAtMs: now,
        revision: (session.revision ?? 1) + 1,
        riders: session.riders.map((r) =>
          r.id === rider.id
            ? {
                ...r,
                progress: "WAITING" as const,
                boardedTripId: null,
                departedLegTripId: null,
                previousBoardedTripId: null,
                carPosition: null,
                manualOverride: false,
                manualOverrideUndoDeadlineMs: null,
                progressUpdatedAtMs: now,
                liveTrainStatus: null,
              }
            : r,
        ),
      };
      if (revertedBase.riders.length < 2) {
        const summary = `${rider.label} reverted their train override`;
        return {
          changeSummary: summary,
          updated: { ...revertedBase, lastChangeSummary: summary },
        };
      }
      const fields = recomputeSyncFields(revertedBase, snapshot, clock, { clockMs: now });
      const summary = `${rider.label} reverted their train override — updated sync plan`;
      return {
        changeSummary: summary,
        updated: { ...revertedBase, ...fields, lastChangeSummary: summary },
      };
    };

    let updated: SyncSession;
    let broadcastKind: "RIDER_PROGRESS" | "NO_SERVICE_REMAINING" | "COMPLETED" = "RIDER_PROGRESS";
    let didReplanUndoTransfer = false;
    let changeSummary = "";

    switch (parsed.data.action) {
      case "BOARDED": {
        if (rider.progress === "ARRIVED" || rider.progress === "LIKELY_ARRIVED") {
          res.status(409).json({ error: "Rider has already arrived." });
          return;
        }
        const tripId = parsed.data.tripId ?? riderLeg?.tripId ?? rider.boardedTripId ?? null;
        if (!tripId) {
          res.status(400).json({ error: "No active train leg to board." });
          return;
        }
        if (!index.tripById.has(tripId)) {
          res.status(400).json({ error: `Unknown trip "${tripId}".` });
          return;
        }
        if (riderLeg && parsed.data.tripId && parsed.data.tripId !== riderLeg.tripId) {
          res.status(409).json({ error: "That train is no longer your active planned leg." });
          return;
        }
        if (
          (rider.progress === "BOARDED" || rider.progress === "ARRIVAL_PROMPT") &&
          rider.boardedTripId === tripId
        ) {
          res.json({
            session,
            snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
          });
          return;
        }
        const leadSec = legIdx > 0 ? TRANSFER_LEAD_SEC : BOARDING_LEAD_SEC;
        if (
          riderLeg &&
          riderLeg.tripId === tripId &&
          clock.timeSec < riderLeg.departureSec - leadSec
        ) {
          res.status(409).json({
            error: "Train hasn't arrived yet — check in within 10 minutes of departure.",
          });
          return;
        }
        const departedLegTripId = resolveDepartedLegTripId(
          tripId,
          riderLeg,
          riderLeg?.originStationId ?? rider.origin,
        );
        changeSummary =
          legIdx > 0
            ? `${rider.label} boarded their transfer train`
            : `${rider.label} boarded their train`;
        updated = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          riders: session.riders.map((r) =>
            r.id === rider.id
              ? {
                  ...r,
                  progress: "BOARDED",
                  boardedTripId: tripId,
                  departedLegTripId,
                  previousBoardedTripId: null,
                  skippedTripId: null,
                  skippedOriginStationId: null,
                  skippedDepartureSec: null,
                  ...(parsed.data.carPosition !== undefined
                    ? { carPosition: parsed.data.carPosition }
                    : {}),
                  progressUpdatedAtMs: now,
                  assumedMissedAtMs: null,
                  assumedMissedTripId: null,
                  undoDeadlineMs: null,
                  quietArrivalSuppressedUntilMs: null,
                  missedStopRecovery: null,
                  manualOverride: false,
                  manualOverrideUndoDeadlineMs: null,
                  liveTrainStatus: resolveLiveTrainStatusWithLength(
                    snapshot,
                    riderLeg?.originStationId ?? rider.origin,
                    tripId,
                    evalDate,
                    r.liveTrainStatus?.trainLength,
                    riderLeg?.originPlatformCode,
                  ),
                }
              : r,
          ),
          lastChangeSummary: changeSummary,
        };
        break;
      }

      case "UNDO_BOARDED": {
        if (rider.progress !== "BOARDED" && rider.progress !== "ARRIVAL_PROMPT") {
          res.status(409).json({ error: "Rider is not marked as boarded." });
          return;
        }
        if (rider.manualOverride) {
          if (
            rider.manualOverrideUndoDeadlineMs == null ||
            now > rider.manualOverrideUndoDeadlineMs
          ) {
            res.status(409).json({ error: "Train override is locked in after 3 minutes." });
            return;
          }
          const reverted = buildRevertOverride();
          changeSummary = reverted.changeSummary;
          updated = reverted.updated;
          break;
        }
        changeSummary = `${rider.label} marked not on train yet`;
        updated = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          riders: session.riders.map((r) =>
            r.id === rider.id
              ? {
                  ...r,
                  progress: "WAITING",
                  boardedTripId: null,
                  departedLegTripId: null,
                  previousBoardedTripId: null,
                  carPosition: null,
                  manualOverride: false,
                  manualOverrideUndoDeadlineMs: null,
                  progressUpdatedAtMs: now,
                  liveTrainStatus: null,
                }
              : r,
          ),
          lastChangeSummary: changeSummary,
        };
        break;
      }

      case "OVERRIDE_TRAIN": {
        if (
          session.status === "COMPLETED" ||
          rider.progress === "BOARDED" ||
          rider.progress === "ARRIVAL_PROMPT" ||
          rider.progress === "ARRIVED" ||
          rider.progress === "LIKELY_ARRIVED" ||
          rider.progress === "MISSED_STOP"
        ) {
          res.status(409).json({ error: "Train override is only available before boarding." });
          return;
        }
        const overrideTripId = parsed.data.tripId?.trim();
        if (!overrideTripId) {
          res.status(400).json({ error: "tripId is required for OVERRIDE_TRAIN." });
          return;
        }
        const stationId = riderLeg?.originStationId ?? rider.origin;
        const candidate = findOverrideTrainCandidates(staticData, snapshot.overlay, {
          stationId,
          clock,
          plannedTripId: riderLeg?.tripId ?? null,
        }).find((c) => c.tripId === overrideTripId);
        if (!candidate) {
          res.status(409).json({ error: "That train is no longer available from your station." });
          return;
        }
        const departedOverrideTripId =
          resolveDepartedLegTripId(
            candidate.tripId,
            {
              tripId: candidate.tripId,
              lineId: candidate.lineId,
              originStationId: stationId,
              originPlatformCode: candidate.platformCode,
              originStopIndex: candidate.stopIndex,
              departureSec: candidate.departureSec,
            },
            stationId,
          ) ??
          (candidate.deltaSec <= 0 && candidate.trainStatus === "IN_TRANSIT"
            ? candidate.tripId
            : null);

        const lineName = index.lineById.get(candidate.lineId)?.name ?? candidate.lineId;
        const overriddenBase: SyncSession = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          riders: session.riders.map((r) =>
            r.id === rider.id
              ? {
                  ...r,
                  origin: stationId,
                  earliestDepartureSec: undefined,
                  skippedTripId: null,
                  skippedOriginStationId: null,
                  skippedDepartureSec: null,
                  activeLegIndex: 0,
                  progress: "BOARDED" as const,
                  boardedTripId: candidate.tripId,
                  departedLegTripId: departedOverrideTripId,
                  previousBoardedTripId: null,
                  carPosition: null,
                  manualOverride: true,
                  manualOverrideUndoDeadlineMs: now + MANUAL_TRAIN_OVERRIDE_UNDO_MS,
                  progressUpdatedAtMs: now,
                  assumedMissedAtMs: null,
                  assumedMissedTripId: null,
                  undoDeadlineMs: null,
                  quietArrivalSuppressedUntilMs: null,
                  missedStopRecovery: null,
                  liveTrainStatus: resolveLiveTrainStatusWithLength(
                    snapshot,
                    stationId,
                    candidate.tripId,
                    evalDate,
                    r.liveTrainStatus?.trainLength,
                    candidate.platformCode,
                  ),
                }
              : r,
          ),
        };

        if (overriddenBase.riders.length < 2) {
          changeSummary = `${rider.label} is on the ${lineName} (${candidate.headsign}) train`;
          updated = {
            ...overriddenBase,
            lastChangeSummary: changeSummary,
          };
        } else {
          const fields = recomputeSyncFields(overriddenBase, snapshot, clock, { clockMs: now });
          const nextFirstTripId = fields.itinerary?.riders.find((rp) => rp.riderId === rider.id)
            ?.legs[0]?.tripId;
          if (!fields.itinerary || nextFirstTripId !== candidate.tripId) {
            res.status(409).json({
              error: "That train can't connect with the rest of your group right now.",
            });
            return;
          }
          changeSummary = `${rider.label} switched to the ${lineName} (${candidate.headsign}) train — updated sync plan`;
          updated = {
            ...overriddenBase,
            ...fields,
            lastChangeSummary: changeSummary,
          };
        }
        break;
      }

      case "UNDO_OVERRIDE": {
        if (
          !rider.manualOverride ||
          (rider.progress !== "BOARDED" && rider.progress !== "ARRIVAL_PROMPT")
        ) {
          res.status(409).json({ error: "No active train override to revert." });
          return;
        }
        if (
          rider.manualOverrideUndoDeadlineMs == null ||
          now > rider.manualOverrideUndoDeadlineMs
        ) {
          res.status(409).json({
            error: "The 3-minute window to revert your train override has expired.",
          });
          return;
        }
        const reverted = buildRevertOverride();
        changeSummary = reverted.changeSummary;
        updated = reverted.updated;
        break;
      }

      case "MISSED": {
        if (rider.progress === "BOARDED" && rider.boardedTripId) {
          res.status(409).json({ error: "Tap 'Not on this train?' first before marking missed." });
          return;
        }
        const missedTripId = riderLeg?.tripId ?? rider.assumedMissedTripId ?? null;
        updated = buildMissReplan(missedTripId, computeMinNextDepSec(missedTripId));
        changeSummary = updated.lastChangeSummary ?? `${rider.label} missed their train`;
        if (updated.status === "NO_SERVICE_REMAINING") {
          broadcastKind = "NO_SERVICE_REMAINING";
        }
        break;
      }

      case "SWITCH_TO_STANDBY": {
        if (rider.progress !== "ASSUMED_MISSED") {
          res.status(409).json({ error: "Rider is not awaiting missed-train confirmation." });
          return;
        }
        const missedTripId = rider.assumedMissedTripId ?? riderLeg?.tripId ?? null;
        updated = buildMissReplan(missedTripId, computeMinNextDepSec(missedTripId));
        changeSummary = updated.lastChangeSummary ?? `${rider.label} switched to the next train`;
        if (updated.status === "NO_SERVICE_REMAINING") {
          broadcastKind = "NO_SERVICE_REMAINING";
        }
        break;
      }

      case "MADE_IT": {
        if (rider.progress === "ASSUMED_MISSED") {
          const tripId = rider.assumedMissedTripId ?? riderLeg?.tripId ?? null;
          if (!tripId) {
            res.status(409).json({ error: "Original train is no longer available." });
            return;
          }
          const departedLegTripId = resolveDepartedLegTripId(
            tripId,
            riderLeg,
            riderLeg?.originStationId ?? rider.origin,
          );
          changeSummary = `${rider.label} made it onto their train`;
          updated = {
            ...session,
            updatedAtMs: now,
            revision: (session.revision ?? 1) + 1,
            standbyItinerary: null,
            riders: session.riders.map((r) =>
              r.id === rider.id
                ? {
                    ...r,
                    progress: "BOARDED",
                    boardedTripId: tripId,
                    departedLegTripId,
                    previousBoardedTripId: null,
                    skippedTripId: null,
                    skippedOriginStationId: null,
                    skippedDepartureSec: null,
                    progressUpdatedAtMs: now,
                    assumedMissedAtMs: null,
                    assumedMissedTripId: null,
                    undoDeadlineMs: null,
                    missedStopRecovery: null,
                    liveTrainStatus: resolveLiveTrainStatusWithLength(
                      snapshot,
                      riderLeg?.originStationId ?? rider.origin,
                      tripId,
                      evalDate,
                      r.liveTrainStatus?.trainLength,
                      riderLeg?.originPlatformCode,
                    ),
                  }
                : r,
            ),
            lastChangeSummary: changeSummary,
          };
          break;
        }

        if (
          !rider.assumedMissedTripId ||
          rider.undoDeadlineMs == null ||
          now > rider.undoDeadlineMs
        ) {
          res
            .status(409)
            .json({ error: "Undo window to switch back to the original train has expired." });
          return;
        }

        const originalTripId = rider.assumedMissedTripId;
        const departedOriginalTripId = resolveDepartedLegTripId(
          originalTripId,
          undefined,
          rider.origin,
        );
        const restoredRiders = session.riders.map((r) =>
          r.id === rider.id
            ? {
                ...r,
                activeLegIndex: 0,
                earliestDepartureSec: undefined,
                skippedTripId: null,
                skippedOriginStationId: null,
                skippedDepartureSec: null,
                progress: "BOARDED" as const,
                boardedTripId: originalTripId,
                departedLegTripId: departedOriginalTripId,
                previousBoardedTripId: null,
                progressUpdatedAtMs: now,
                assumedMissedAtMs: null,
                assumedMissedTripId: null,
                undoDeadlineMs: null,
                missedStopRecovery: null,
                liveTrainStatus: resolveLiveTrainStatusWithLength(
                  snapshot,
                  rider.origin,
                  originalTripId,
                  evalDate,
                  r.liveTrainStatus?.trainLength,
                ),
              }
            : r,
        );
        const baseRestored: SyncSession = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          riders: restoredRiders,
        };
        const fields = recomputeSyncFields(baseRestored, snapshot, clock, { clockMs: now });
        if (!fields.itinerary) {
          res.status(409).json({ error: "Original train can no longer connect with the group." });
          return;
        }
        changeSummary = `${rider.label} made the original train — restored group plan`;
        updated = {
          ...baseRestored,
          ...fields,
          lastChangeSummary: changeSummary,
        };
        break;
      }

      case "MISSED_STOP": {
        const isInRide = rider.progress === "BOARDED" || rider.progress === "ARRIVAL_PROMPT";
        const canPostTransferMiss =
          legIdx > 0 &&
          (rider.progress === "WAITING" || rider.progress === "BOARDING_PROMPT") &&
          Boolean(rider.previousBoardedTripId) &&
          rider.undoDeadlineMs != null &&
          now <= rider.undoDeadlineMs;
        if (!isInRide && !canPostTransferMiss) {
          res.status(409).json({ error: "Missed stop is only available while riding a train." });
          return;
        }
        const effectiveLegIdx = canPostTransferMiss ? legIdx - 1 : legIdx;
        const effectiveLeg = riderPlan?.legs[effectiveLegIdx];
        const tripIdForMiss = canPostTransferMiss
          ? (rider.previousBoardedTripId ?? effectiveLeg?.tripId ?? null)
          : (rider.boardedTripId ?? null);
        const totalLegs = riderPlan?.legs.length ?? 1;
        const targetStationId =
          (effectiveLeg && effectiveLegIdx < totalLegs - 1
            ? effectiveLeg.destinationStationId
            : session.destination) ??
          effectiveLeg?.destinationStationId ??
          session.itinerary?.meetStationId ??
          rider.origin;
        if (canPostTransferMiss && tripIdForMiss) {
          const upcoming = deriveUpcomingStops(staticData, snapshot.overlay, tripIdForMiss, evalDate);
          if (upcoming && upcoming.length > 0) {
            const targetIdx = upcoming.findIndex(
              (s) => !s.skipped && s.stationId === targetStationId,
            );
            const pos =
              targetIdx === 0
                ? deriveTrainPosition(staticData, snapshot.overlay, tripIdForMiss, evalDate)
                : null;
            if (
              targetIdx > 0 ||
              (targetIdx === 0 && !(pos?.status === "AT_STATION" && pos.nextStationId === targetStationId))
            ) {
              res.status(409).json({ error: "Your previous train hasn't reached the transfer station yet." });
              return;
            }
          }
        }
        const recovery = tripIdForMiss
          ? deriveMissedStopRecovery(
              staticData,
              snapshot.overlay,
              tripIdForMiss,
              targetStationId,
              evalDate,
            )
          : null;
        changeSummary = `${rider.label} missed their stop — guiding back to ${stationLabel(targetStationId)}`;
        updated = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          riders: session.riders.map((r) =>
            r.id === rider.id
              ? {
                  ...r,
                  activeLegIndex: effectiveLegIdx,
                  progress: "MISSED_STOP",
                  boardedTripId: tripIdForMiss,
                  departedLegTripId: tripIdForMiss,
                  previousBoardedTripId: null,
                  ...(canPostTransferMiss ? { undoDeadlineMs: null } : {}),
                  progressUpdatedAtMs: now,
                  missedStopRecovery: recovery,
                  liveTrainStatus: tripIdForMiss
                    ? resolveLiveTrainStatusWithLength(
                        snapshot,
                        effectiveLeg?.originStationId ?? rider.origin,
                        tripIdForMiss,
                        evalDate,
                        r.liveTrainStatus?.trainLength,
                        effectiveLeg?.originPlatformCode,
                      )
                    : null,
                }
              : r,
          ),
          lastChangeSummary: changeSummary,
        };
        break;
      }

      case "UNDO_TRANSFER": {
        if (
          rider.progress !== "MISSED_STOP" &&
          rider.progress !== "LIKELY_ARRIVED" &&
          rider.progress !== "ARRIVED"
        ) {
          res.status(409).json({ error: "No completed or missed-stop step to undo." });
          return;
        }
        const restoreTripId = rider.boardedTripId ?? riderLeg?.tripId ?? null;
        const restorePos = restoreTripId
          ? deriveTrainPosition(staticData, snapshot.overlay, restoreTripId, evalDate)
          : null;
        const staticRestoreTrip = restoreTripId ? index.tripById.get(restoreTripId) : undefined;
        const resolvedRestoreTrip = staticRestoreTrip
          ? resolveTripSchedule(staticRestoreTrip, index, snapshot.overlay, clock.serviceDate)
          : null;
        const finalRestoreStop = resolvedRestoreTrip?.stops.filter((s) => !s.skipped).at(-1);

        if (rider.progress === "MISSED_STOP") {
          const tripFinished =
            !restoreTripId ||
            Boolean(resolvedRestoreTrip?.canceled) ||
            Boolean(finalRestoreStop && clock.timeSec > finalRestoreStop.arrivalSec + 60) ||
            Boolean(riderLeg && clock.timeSec >= riderLeg.arrivalSec + 30 && restorePos === null);
          const recoveryCompleted = Boolean(
            rider.missedStopRecovery && clock.timeSec >= rider.missedStopRecovery.arrivalSec,
          );
          if (tripFinished || recoveryCompleted) {
            const totalLegs = riderPlan?.legs.length ?? 1;
            const hasNextLeg = Boolean(riderPlan && legIdx < totalLegs - 1);
            const targetStationId =
              rider.missedStopRecovery?.targetStationId ??
              (hasNextLeg ? riderLeg?.destinationStationId : session.destination) ??
              riderLeg?.destinationStationId ??
              rider.origin;

            if (!hasNextLeg) {
              const arrivedRiders = session.riders.map((r) =>
                r.id === rider.id
                  ? {
                      ...r,
                      origin: targetStationId,
                      progress: "ARRIVED" as const,
                      boardedTripId: null,
                      departedLegTripId: null,
                      previousBoardedTripId: null,
                      carPosition: null,
                      manualOverride: false,
                      manualOverrideUndoDeadlineMs: null,
                      progressUpdatedAtMs: now,
                      undoDeadlineMs: null,
                      quietArrivalSuppressedUntilMs: null,
                      missedStopRecovery: null,
                      liveTrainStatus: null,
                    }
                  : r,
              );
              const allDone =
                arrivedRiders.length > 0 &&
                arrivedRiders.every((r) => r.progress === "ARRIVED" || r.progress === "LIKELY_ARRIVED");
              const finalDestId = session.destination ?? targetStationId;
              changeSummary = allDone
                ? `All riders arrived at ${stationLabel(finalDestId)}`
                : `${rider.label} arrived at ${stationLabel(finalDestId)}`;
              broadcastKind = allDone ? "COMPLETED" : "RIDER_PROGRESS";
              updated = {
                ...session,
                updatedAtMs: now,
                revision: (session.revision ?? 1) + 1,
                status: allDone ? "COMPLETED" : session.status,
                ...(allDone
                  ? {
                      expiresAtMs: resolveSessionExpiresAtMs(now, sessionTtlMs, {
                        riders: arrivedRiders,
                        status: "COMPLETED",
                        expiresAtMs: session.expiresAtMs,
                      }),
                    }
                  : {}),
                riders: arrivedRiders,
                lastChangeSummary: changeSummary,
              };
              break;
            }

            const nextLeg = riderPlan!.legs[legIdx + 1]!;
            if (clock.timeSec < nextLeg.departureSec) {
              const nextProgress =
                clock.timeSec >= nextLeg.departureSec - TRANSFER_LEAD_SEC
                  ? ("BOARDING_PROMPT" as const)
                  : ("WAITING" as const);
              changeSummary = `${rider.label} is back on track at ${stationLabel(targetStationId)}`;
              updated = {
                ...session,
                updatedAtMs: now,
                revision: (session.revision ?? 1) + 1,
                riders: session.riders.map((r) =>
                  r.id === rider.id
                    ? {
                        ...r,
                        origin: targetStationId,
                        activeLegIndex: legIdx + 1,
                        progress: nextProgress,
                        boardedTripId: null,
                        departedLegTripId: null,
                        previousBoardedTripId: null,
                        carPosition: null,
                        manualOverride: false,
                        manualOverrideUndoDeadlineMs: null,
                        progressUpdatedAtMs: now,
                        undoDeadlineMs: null,
                        quietArrivalSuppressedUntilMs: null,
                        missedStopRecovery: null,
                        liveTrainStatus: null,
                      }
                    : r,
                ),
                lastChangeSummary: changeSummary,
              };
              break;
            }

            // Next planned leg already departed -> replan from targetStationId at current time
            const baseReplan: SyncSession = {
              ...session,
              updatedAtMs: now,
              revision: (session.revision ?? 1) + 1,
              riders: session.riders.map((r) =>
                r.id === rider.id
                  ? {
                      ...r,
                      origin: targetStationId,
                      earliestDepartureSec: clock.timeSec,
                      skippedTripId: null,
                      skippedOriginStationId: null,
                      skippedDepartureSec: null,
                      activeLegIndex: 0,
                      progress: "WAITING" as const,
                      boardedTripId: null,
                      departedLegTripId: null,
                      previousBoardedTripId: null,
                      carPosition: null,
                      manualOverride: false,
                      manualOverrideUndoDeadlineMs: null,
                      progressUpdatedAtMs: now,
                      assumedMissedAtMs: null,
                      assumedMissedTripId: null,
                      undoDeadlineMs: null,
                      quietArrivalSuppressedUntilMs: null,
                      missedStopRecovery: null,
                      liveTrainStatus: null,
                    }
                  : r,
              ),
            };
            const fields = recomputeSyncFields(baseReplan, snapshot, clock, { clockMs: now });
            if (baseReplan.riders.length < 2) {
              changeSummary = `${rider.label} is back on track at ${stationLabel(targetStationId)}`;
              updated = {
                ...baseReplan,
                ...fields,
                lastChangeSummary: changeSummary,
              };
              break;
            }
            if (!fields.itinerary) {
              changeSummary = `${rider.label} has no compatible trains remaining for today`;
              broadcastKind = "NO_SERVICE_REMAINING";
              updated = {
                ...baseReplan,
                ...fields,
                itinerary: preserveBoardedItinerary(fields.riders),
                status: "NO_SERVICE_REMAINING",
                lastChangeSummary: changeSummary,
              };
              break;
            }
            changeSummary = `${rider.label} is back on track — updated sync plan`;
            didReplanUndoTransfer = true;
            updated = {
              ...baseReplan,
              ...fields,
              lastChangeSummary: changeSummary,
            };
            break;
          }
        } else if (
          restoreTripId &&
          (resolvedRestoreTrip?.canceled ||
            (finalRestoreStop && clock.timeSec > finalRestoreStop.arrivalSec + 1800))
        ) {
          res.status(409).json({ error: "That train has already finished its run." });
          return;
        }

        const restoredProgress = rider.progress === "LIKELY_ARRIVED" ? "ARRIVAL_PROMPT" : "BOARDED";
        changeSummary = `${rider.label} returned to their ride step`;
        const reopened = session.status === "COMPLETED" && Boolean(session.itinerary);
        updated = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          status: reopened ? "SYNC_OK" : session.status,
          ...(reopened
            ? {
                expiresAtMs: resolveSessionExpiresAtMs(now, sessionTtlMs, {
                  riders: session.riders,
                  status: "SYNC_OK",
                }),
              }
            : {}),
          riders: session.riders.map((r) =>
            r.id === rider.id
              ? {
                  ...r,
                  progress: restoredProgress,
                  departedLegTripId: r.departedLegTripId ?? r.boardedTripId ?? null,
                  previousBoardedTripId: null,
                  progressUpdatedAtMs: now,
                  quietArrivalSuppressedUntilMs: now + QUIET_ARRIVAL_AFTER_SEC * 1000,
                  missedStopRecovery: null,
                }
              : r,
          ),
          lastChangeSummary: changeSummary,
        };
        break;
      }

      case "ARRIVED": {
        const isStationaryAtDest = (riderPlan?.legs.length ?? 0) === 0;
        if (
          rider.progress !== "BOARDED" &&
          rider.progress !== "ARRIVAL_PROMPT" &&
          !(isStationaryAtDest && (!rider.progress || rider.progress === "WAITING"))
        ) {
          res.status(409).json({ error: "Board your train before marking arrived." });
          return;
        }
        const totalLegs = riderPlan?.legs.length ?? 1;
        const hasNextLeg = riderPlan && legIdx < totalLegs - 1;
        const updatedRiders = session.riders.map((r) => {
          if (r.id !== rider.id) return r;
          if (hasNextLeg) {
            const nextOrigin =
              riderPlan?.legs[legIdx + 1]?.originStationId ??
              riderLeg?.destinationStationId ??
              r.origin;
            return {
              ...r,
              origin: nextOrigin,
              activeLegIndex: legIdx + 1,
              progress: "WAITING" as const,
              boardedTripId: null,
              departedLegTripId: null,
              previousBoardedTripId: r.boardedTripId ?? riderLeg?.tripId ?? null,
              undoDeadlineMs: now + UNDO_WINDOW_MS,
              carPosition: null,
              manualOverride: false,
              manualOverrideUndoDeadlineMs: null,
              progressUpdatedAtMs: now,
              quietArrivalSuppressedUntilMs: null,
              missedStopRecovery: null,
              liveTrainStatus: null,
            };
          }
          return {
            ...r,
            progress: "ARRIVED" as const,
            previousBoardedTripId: null,
            manualOverride: false,
            manualOverrideUndoDeadlineMs: null,
            progressUpdatedAtMs: now,
            quietArrivalSuppressedUntilMs: null,
            missedStopRecovery: null,
            liveTrainStatus: null,
          };
        });
        const allDone =
          !hasNextLeg &&
          updatedRiders.length > 0 &&
          updatedRiders.every((r) => r.progress === "ARRIVED" || r.progress === "LIKELY_ARRIVED");
        const finalDestId =
          session.destination ??
          riderLeg?.destinationStationId ??
          session.itinerary?.meetStationId ??
          rider.origin;
        changeSummary = allDone
          ? `All riders arrived at ${stationLabel(finalDestId)}`
          : hasNextLeg
            ? `${rider.label} reached ${stationLabel(riderLeg?.destinationStationId ?? session.itinerary?.meetStationId ?? finalDestId)}`
            : `${rider.label} arrived at ${stationLabel(finalDestId)}`;
        broadcastKind = allDone ? "COMPLETED" : "RIDER_PROGRESS";
        updated = {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          status: allDone ? "COMPLETED" : session.status,
          ...(allDone
            ? {
                expiresAtMs: resolveSessionExpiresAtMs(now, sessionTtlMs, {
                  riders: updatedRiders,
                  status: "COMPLETED",
                  expiresAtMs: session.expiresAtMs,
                }),
              }
            : {}),
          riders: updatedRiders,
          lastChangeSummary: changeSummary,
        };
        break;
      }
    }

    const saved = sessionStore.save({
      ...updated,
      consecutiveAutoMisses: 0,
    });
    const shouldPushStatus =
      broadcastKind === "NO_SERVICE_REMAINING" ||
      broadcastKind === "COMPLETED" ||
      parsed.data.action === "MISSED" ||
      parsed.data.action === "SWITCH_TO_STANDBY" ||
      parsed.data.action === "MISSED_STOP" ||
      (parsed.data.action === "UNDO_TRANSFER" && didReplanUndoTransfer) ||
      ((parsed.data.action === "OVERRIDE_TRAIN" || parsed.data.action === "UNDO_OVERRIDE") &&
        saved.riders.length >= 2) ||
      (parsed.data.action === "MADE_IT" && rider.progress !== "ASSUMED_MISSED");
    deps.onSessionPlanned?.(saved, snapshot, {
      event: broadcastKind,
      actorLabel: rider.label,
      changeSummary,
      ...(shouldPushStatus ? { pushSubKind: "STATUS" as const } : {}),
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  return router;
}
