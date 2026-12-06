import type { Server as HttpServer } from "node:http";

import type { StationId } from "@tidebound/bart-data";
import {
  annotateHeldTrain,
  buildLockedTripsForRiders,
  deriveTrainPosition,
  deriveUpcomingStops,
  diagnoseSyncAvailability,
  evaluateRiderProgressTick,
  formatServiceTime,
  isGhostUnconfirmedLeg,
  planSync,
  replanSync,
  toServiceClock,
  type BartStaticData,
  type Disruption,
  type HeldTrainInfo,
  type ObservedDeparture,
  type RealtimeOverlay,
  type SyncItinerary,
} from "@tidebound/bart-math";
import { Server as SocketIOServer } from "socket.io";

import type { BackendConfig } from "../config";
import type { PushSyncEvent, SyncUpdateKind } from "../push/push-service";
import { SlidingWindowLimiter } from "../rate-limit";
import { buildSnapshotMeta } from "../stores/snapshot-store";
import type {
  RealtimeSnapshot,
  SessionStore,
  SnapshotStore,
  SyncSession,
  SyncSessionRider,
} from "../stores/types";
import { reconcileRidersWithPlan, withLockOrigins } from "../sync-reconcile";

export interface SyncBroadcastMeta {
  event?: SyncUpdateKind;
  kickedRiderId?: string;
  kickedByLabel?: string;
  nudgedRiderId?: string;
  nudgedByLabel?: string;
  targetRiderId?: string;
  pushSubKind?: "BOARDING_10M" | "TRANSFER_10M" | "NUDGE" | "STATUS";
  actorLabel?: string;
  changeSummary?: string;
}

export interface AttachRealtimeDeps {
  staticData: BartStaticData;
  snapshotStore: SnapshotStore;
  sessionStore: SessionStore;
  corsOrigin?: BackendConfig["corsOrigin"];
  nowMs?: () => number;
  heldTrains?: () => ReadonlyMap<string, HeldTrainInfo>;
  etdPinnedStations?: () => ReadonlyMap<string, StationId>;
  observedDepartures?: () => ReadonlyMap<string, ObservedDeparture>;
  disruptions?: () => Disruption[];
  onSyncEvent?: (event: PushSyncEvent) => void;
  progressIntervalMs?: number;
}

export interface RealtimeHandle {
  io: SocketIOServer;
  broadcastPlanned: (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    meta?: SyncBroadcastMeta,
  ) => void;
  evaluateNow: () => void;
  dispose: () => Promise<void>;
}

const SYNC_ROOM_PREFIX = "sync:";
const TRAIN_ROOM_PREFIX = "train:";
const BROKEN_REEVAL_INTERVAL_MS = 60_000;

export function syncRoomName(code: string): string {
  return `${SYNC_ROOM_PREFIX}${code.trim().toUpperCase()}`;
}

export function trainRoomName(tripId: string): string {
  return `${TRAIN_ROOM_PREFIX}${tripId.trim()}`;
}

function formatClockTime12h(timeSec: number): string {
  const [rawHour = "00", rawMin = "00"] = formatServiceTime(timeSec).split(":");
  const hour24 = Number(rawHour) % 24;
  const suffix = hour24 >= 12 ? "pm" : "am";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${rawMin} ${suffix}`;
}

function deriveTrackedTrain(
  staticData: BartStaticData,
  snapshot: RealtimeSnapshot,
  tripId: string,
  nowMs: number,
  heldByTrip?: ReadonlyMap<string, HeldTrainInfo>,
  etdPinnedStations?: ReadonlyMap<string, StationId>,
  observedDepartures?: ReadonlyMap<string, ObservedDeparture>,
) {
  const rawTrain = deriveTrainPosition(staticData, snapshot.overlay, tripId, new Date(nowMs), {
    etdPinnedStations,
    observedDepartures,
  });
  if (!rawTrain) return null;
  const train = annotateHeldTrain(rawTrain, heldByTrip);
  return {
    ...train,
    upcomingStops: deriveUpcomingStops(staticData, snapshot.overlay, tripId, new Date(nowMs)) ?? [],
  };
}

export function attachRealtime(httpServer: HttpServer, deps: AttachRealtimeDeps): RealtimeHandle {
  const { staticData, snapshotStore, sessionStore } = deps;
  const nowMs = deps.nowMs ?? Date.now;

  const io = new SocketIOServer(httpServer, {
    cors: { origin: deps.corsOrigin ?? true },
  });
  const syncSubscribeLimiter = new SlidingWindowLimiter({ maxRequests: 60, windowMs: 60_000 });

  io.on("connection", (socket) => {
    const forwarded = socket.handshake.headers["x-forwarded-for"];
    const firstForwarded = Array.isArray(forwarded)
      ? forwarded[0]
      : typeof forwarded === "string"
        ? forwarded.split(",")[0]
        : undefined;
    const clientKey =
      firstForwarded?.trim().toLowerCase() ||
      socket.handshake.address?.trim().toLowerCase() ||
      socket.id;

    socket.on(
      "sync:subscribe",
      (payload: { code?: unknown } | undefined, ack?: (res: unknown) => void) => {
        const now = nowMs();
        const rawCode = typeof payload?.code === "string" ? payload.code.trim().toUpperCase() : "";
        if (!syncSubscribeLimiter.consume(clientKey, now).allowed) {
          const msg = "Too many sync lookups. Wait a moment and try again.";
          socket.emit("sync:error", { code: rawCode, error: msg });
          ack?.({ ok: false, error: msg });
          return;
        }
        if (!rawCode) {
          socket.emit("sync:error", { code: rawCode, error: "Invalid sync code" });
          ack?.({ ok: false, error: "Invalid sync code" });
          return;
        }

        const session = sessionStore.get(rawCode, now);
        if (!session) {
          socket.emit("sync:error", {
            code: rawCode,
            error: "Session not found or expired",
          });
          ack?.({ ok: false, error: "Session not found or expired" });
          return;
        }

        void socket.join(syncRoomName(rawCode));
        const snapshot = snapshotStore.get();
        const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
        socket.emit("sync:state", { session, snapshot: snapshotMeta });
        ack?.({ ok: true, session, snapshot: snapshotMeta });
      },
    );

    socket.on("sync:unsubscribe", (payload: { code?: unknown } | undefined) => {
      const rawCode = typeof payload?.code === "string" ? payload.code.trim().toUpperCase() : "";
      if (rawCode) {
        void socket.leave(syncRoomName(rawCode));
      }
    });

    socket.on(
      "train:subscribe",
      (payload: { tripId?: unknown } | undefined, ack?: (res: unknown) => void) => {
        const tripId = typeof payload?.tripId === "string" ? payload.tripId.trim() : "";
        if (!tripId) {
          ack?.({ ok: false, error: "Invalid tripId" });
          return;
        }

        void socket.join(trainRoomName(tripId));
        const now = nowMs();
        const snapshot = snapshotStore.get();
        const train = deriveTrackedTrain(
          staticData,
          snapshot,
          tripId,
          now,
          deps.heldTrains?.(),
          deps.etdPinnedStations?.(),
          deps.observedDepartures?.(),
        );
        const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
        socket.emit("train:position", { tripId, train, snapshot: snapshotMeta });
        ack?.({ ok: true, train, snapshot: snapshotMeta });
      },
    );

    socket.on("train:unsubscribe", (payload: { tripId?: unknown } | undefined) => {
      const tripId = typeof payload?.tripId === "string" ? payload.tripId.trim() : "";
      if (tripId) {
        void socket.leave(trainRoomName(tripId));
      }
    });
  });

  const broadcastPlanned = (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    meta: SyncBroadcastMeta = {},
  ): void => {
    const now = nowMs();
    const event = meta.event ?? "PLANNED";
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
    io.to(syncRoomName(session.code)).emit("sync:update", {
      event,
      code: session.code,
      session,
      itinerary: session.itinerary,
      ...(meta.kickedRiderId ? { kickedRiderId: meta.kickedRiderId } : {}),
      ...(meta.kickedByLabel ? { kickedByLabel: meta.kickedByLabel } : {}),
      ...(meta.nudgedRiderId ? { nudgedRiderId: meta.nudgedRiderId } : {}),
      ...(meta.nudgedByLabel ? { nudgedByLabel: meta.nudgedByLabel } : {}),
      ...(meta.targetRiderId ? { targetRiderId: meta.targetRiderId } : {}),
      ...(meta.actorLabel ? { actorLabel: meta.actorLabel } : {}),
      ...(meta.changeSummary ? { changeSummary: meta.changeSummary } : {}),
      snapshot: snapshotMeta,
    });
    if (event !== "BROKEN" && event !== "ADJUSTED") {
      deps.onSyncEvent?.({
        event,
        code: session.code,
        session,
        itinerary: session.itinerary,
        ...(meta.kickedRiderId ? { kickedRiderId: meta.kickedRiderId } : {}),
        ...(meta.kickedByLabel ? { kickedByLabel: meta.kickedByLabel } : {}),
        ...(meta.nudgedRiderId ? { nudgedRiderId: meta.nudgedRiderId } : {}),
        ...(meta.nudgedByLabel ? { nudgedByLabel: meta.nudgedByLabel } : {}),
        ...(meta.targetRiderId ? { targetRiderId: meta.targetRiderId } : {}),
        ...(meta.pushSubKind ? { pushSubKind: meta.pushSubKind } : {}),
        ...(meta.actorLabel ? { actorLabel: meta.actorLabel } : {}),
        ...(meta.changeSummary ? { changeSummary: meta.changeSummary } : {}),
      } as PushSyncEvent);
    }
  };

  const lastCheckedVersionByCode = new Map<string, number>();
  const lastRivalCheckByCode = new Map<string, number>();
  const lastAdjustedAtMsByCode = new Map<string, number>();
  const ghostTripsByCode = new Map<string, Set<string>>();

  const evaluateRidersStep = (
    session: SyncSession,
    itinerary: SyncItinerary,
    snapshot: RealtimeSnapshot,
    now: number,
    clock: { serviceDate: string; timeSec: number },
    feedsFresh: boolean,
  ): {
    riders: SyncSessionRider[];
    standbyItinerary: SyncItinerary | null | undefined;
    changed: boolean;
    commitMissed: Array<{ riderId: string; missedTripId: string; fromSec: number }>;
    allArrived: boolean;
    boardingPrompts: Array<{ riderId: string; label: string }>;
    transferPrompts: Array<{
      riderId: string;
      label: string;
      stationName: string;
      platformCode: string;
      depTimeSec: number;
    }>;
    assumedPrompts: Array<{ riderId: string; label: string }>;
  } => {
    const hasLiveEtd = Object.keys(snapshot.etdByStation).length > 0;
    const anyUrgentWaiter = session.riders.some((r) => {
      if (r.progress !== "WAITING" && r.progress !== "BOARDING_PROMPT") return false;
      const plan = itinerary.riders.find((rp) => rp.riderId === r.id);
      const leg = plan?.legs[r.activeLegIndex ?? 0];
      return Boolean(leg && clock.timeSec >= leg.departureSec - 300);
    });

    const nextRiders: SyncSessionRider[] = [];
    let standbyItinerary = session.standbyItinerary;
    let changed = false;
    const commitMissed: Array<{ riderId: string; missedTripId: string; fromSec: number }> = [];
    const boardingPrompts: Array<{ riderId: string; label: string }> = [];
    const transferPrompts: Array<{
      riderId: string;
      label: string;
      stationName: string;
      platformCode: string;
      depTimeSec: number;
    }> = [];
    const assumedPrompts: Array<{ riderId: string; label: string }> = [];

    for (const r of session.riders) {
      const rPlan = itinerary.riders.find((rp) => rp.riderId === r.id);
      const rLeg = rPlan?.legs[r.activeLegIndex ?? 0];
      const waitStationId = rLeg?.originStationId ?? r.origin;
      const tickRes = evaluateRiderProgressTick(
        staticData,
        snapshot.overlay,
        itinerary,
        {
          id: r.id,
          origin: r.origin,
          earliestDepartureSec: r.earliestDepartureSec,
          skippedTripId: r.skippedTripId,
          skippedOriginStationId: r.skippedOriginStationId,
          skippedDepartureSec: r.skippedDepartureSec,
          activeLegIndex: r.activeLegIndex ?? 0,
          progress: r.progress ?? "WAITING",
          boardedTripId: r.boardedTripId ?? null,
          departedLegTripId: r.departedLegTripId ?? null,
          previousBoardedTripId: r.previousBoardedTripId ?? null,
          progressUpdatedAtMs: r.progressUpdatedAtMs ?? r.joinedAtMs,
          assumedMissedAtMs: r.assumedMissedAtMs,
          assumedMissedTripId: r.assumedMissedTripId,
          undoDeadlineMs: r.undoDeadlineMs,
          quietArrivalSuppressedUntilMs: r.quietArrivalSuppressedUntilMs,
          missedStopRecovery: r.missedStopRecovery,
          liveTrainStatus: r.liveTrainStatus,
        },
        {
          nowMs: now,
          clock,
          etdAtOrigin: snapshot.etdByStation[waitStationId],
          etdByStation: snapshot.etdByStation,
          hasLiveEtd,
          feedsFresh,
          urgentCommit: r.progress === "ASSUMED_MISSED" && anyUrgentWaiter,
        },
      );

      if (tickRes.changed) {
        changed = true;
      }
      if (tickRes.pushHint === "BOARDING_10M") {
        boardingPrompts.push({ riderId: r.id, label: r.label });
      } else if (tickRes.pushHint === "TRANSFER_10M") {
        const nextTransferLeg = rPlan?.legs[tickRes.next.activeLegIndex];
        if (nextTransferLeg) {
          const stName =
            staticData.stations.find((s) => s.id === nextTransferLeg.originStationId)?.name ??
            nextTransferLeg.originStationId;
          transferPrompts.push({
            riderId: r.id,
            label: r.label,
            stationName: stName,
            platformCode: nextTransferLeg.originPlatformCode,
            depTimeSec: nextTransferLeg.departureSec,
          });
        }
      }
      if (tickRes.triggerStandby) {
        assumedPrompts.push({ riderId: r.id, label: r.label });
        if (!standbyItinerary && session.riders.length >= 2) {
          const standbyOrigin =
            (r.activeLegIndex ?? 0) > 0 && rLeg ? rLeg.originStationId : r.origin;
          const lockedInputs = buildLockedTripsForRiders(
            staticData,
            snapshot.overlay,
            withLockOrigins(
              session.riders.map((sr) =>
                sr.id === r.id
                  ? {
                      ...sr,
                      origin: standbyOrigin,
                      progress: "MISSED",
                      earliestDepartureSec: tickRes.triggerStandby!.fromSec,
                    }
                  : sr,
              ),
              itinerary,
              session.destination,
            ),
            clock,
          );
          standbyItinerary = planSync(staticData, snapshot.overlay, {
            riders: lockedInputs,
            destination: session.destination,
            nexusHint: session.nexusHint,
            priority: session.priority,
            serviceDate: clock.serviceDate,
            timeSec: clock.timeSec,
            padding: session.padding,
          });
        }
      }
      if (tickRes.triggerAutoMissCommit) {
        commitMissed.push({
          riderId: r.id,
          missedTripId: tickRes.triggerAutoMissCommit.missedTripId,
          fromSec: tickRes.triggerAutoMissCommit.fromSec,
        });
      }

      nextRiders.push({
        ...r,
        origin: tickRes.next.origin,
        earliestDepartureSec: tickRes.next.earliestDepartureSec,
        skippedTripId: tickRes.next.skippedTripId,
        skippedOriginStationId: tickRes.next.skippedOriginStationId,
        skippedDepartureSec: tickRes.next.skippedDepartureSec,
        activeLegIndex: tickRes.next.activeLegIndex,
        progress: tickRes.next.progress,
        boardedTripId: tickRes.next.boardedTripId,
        departedLegTripId: tickRes.next.departedLegTripId ?? null,
        previousBoardedTripId: tickRes.next.previousBoardedTripId ?? null,
        ...(tickRes.next.boardedTripId === null && r.carPosition ? { carPosition: null } : {}),
        ...(tickRes.next.boardedTripId === null && r.manualOverride
          ? { manualOverride: false, manualOverrideUndoDeadlineMs: null }
          : {}),
        progressUpdatedAtMs: tickRes.next.progressUpdatedAtMs,
        assumedMissedAtMs: tickRes.next.assumedMissedAtMs,
        assumedMissedTripId: tickRes.next.assumedMissedTripId,
        undoDeadlineMs: tickRes.next.undoDeadlineMs,
        quietArrivalSuppressedUntilMs: tickRes.next.quietArrivalSuppressedUntilMs,
        missedStopRecovery: tickRes.next.missedStopRecovery,
        liveTrainStatus: tickRes.next.liveTrainStatus,
      });
    }

    const allArrived =
      nextRiders.length >= 2 &&
      nextRiders.every((r) => r.progress === "ARRIVED" || r.progress === "LIKELY_ARRIVED");

    return {
      riders: nextRiders,
      standbyItinerary,
      changed,
      commitMissed,
      allArrived,
      boardingPrompts,
      transferPrompts,
      assumedPrompts,
    };
  };

  const applyWentDarkOrBroken = (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    clock: { serviceDate: string; timeSec: number },
    now: number,
    reasons: SyncItinerary extends never
      ? never
      : ReturnType<typeof replanSync> & { status: "BROKEN" } extends { reasons: infer R }
        ? R
        : never,
    brokenItinerary: SyncItinerary,
    opts?: { forceNoServiceRemaining?: boolean; fallbackMessage?: string },
  ): void => {
    const firstRider = session.riders[0]!;
    const avail = diagnoseSyncAvailability(
      staticData,
      snapshot.overlay,
      deps.disruptions?.() ?? [],
      {
        origin: firstRider.origin,
        destination: session.destination,
        nexusHint: session.nexusHint,
        serviceDate: clock.serviceDate,
        timeSec: clock.timeSec,
        earliestDepartureSec: firstRider.earliestDepartureSec,
        padding: session.padding,
        existingRiders: session.riders.slice(1).map((r) => ({
          id: r.id,
          origin: r.origin,
          earliestDepartureSec: r.earliestDepartureSec,
        })),
      },
    );
    const block = avail.issues.find((i) => i.severity === "block");
    const isNoServiceRemaining =
      Boolean(opts?.forceNoServiceRemaining) ||
      block?.code === "STATION_CLOSED" ||
      block?.code === "DESTINATION_CLOSED" ||
      block?.code === "NO_CORRIDOR_SERVICE";

    const room = syncRoomName(session.code);
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
    if (isNoServiceRemaining) {
      const reasonIssue = block ?? {
        code: "NO_OVERLAP_WINDOW" as const,
        severity: "block" as const,
        message: opts?.fallbackMessage ?? "No compatible trains remain for today's service.",
      };
      const hasBoardedRider = session.riders.some(
        (r) => r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT",
      );
      const preservedNoServiceItinerary =
        hasBoardedRider && brokenItinerary
          ? {
              ...brokenItinerary,
              riders: brokenItinerary.riders.map((rp) => {
                const st = session.riders.find((r) => r.id === rp.riderId);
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
            }
          : brokenItinerary;
      const saved = sessionStore.save({
        ...session,
        updatedAtMs: now,
        revision: (session.revision ?? 1) + 1,
        status: "NO_SERVICE_REMAINING",
        itinerary: preservedNoServiceItinerary,
        standbyItinerary: null,
        brokenReplacementItinerary: null,
        lastSnapshotVersion: snapshot.version,
        lastBreakReasons: reasons,
        unplannableReason: reasonIssue,
        lastChangeSummary: reasonIssue.message,
        lastReevalAtMs: now,
      });
      broadcastPlanned(saved, snapshot, {
        event: "NO_SERVICE_REMAINING",
        pushSubKind: "STATUS",
        changeSummary: reasonIssue.message,
      });
      return;
    }

    const saved = sessionStore.save({
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      status: "BROKEN",
      itinerary: brokenItinerary,
      standbyItinerary: null,
      brokenReplacementItinerary: null,
      lastSnapshotVersion: snapshot.version,
      lastBreakReasons: reasons,
      lastReevalAtMs: now,
    });
    io.to(room).emit("sync:update", {
      event: "BROKEN",
      code: saved.code,
      session: saved,
      itinerary: null,
      brokenItinerary,
      reasons,
      snapshot: snapshotMeta,
    });
    deps.onSyncEvent?.({
      event: "BROKEN",
      code: saved.code,
      session: saved,
      itinerary: null,
      brokenItinerary,
      reasons,
    });
  };

  const emitTickPushes = (
    saved: SyncSession,
    tick: Pick<
      ReturnType<typeof evaluateRidersStep>,
      "assumedPrompts" | "boardingPrompts" | "transferPrompts"
    >,
  ) => {
    const firstAssumed = tick.assumedPrompts[0];
    if (firstAssumed) {
      deps.onSyncEvent?.({
        event: "RIDER_PROGRESS",
        code: saved.code,
        session: saved,
        itinerary: saved.itinerary,
        pushSubKind: "STATUS",
        changeSummary:
          saved.lastChangeSummary ??
          `${firstAssumed.label} hasn't confirmed boarding (assumed missed) — backup plan ready`,
      });
    }
    for (const prompt of tick.boardingPrompts) {
      deps.onSyncEvent?.({
        event: "RIDER_PROGRESS",
        code: saved.code,
        session: saved,
        itinerary: saved.itinerary,
        targetRiderId: prompt.riderId,
        pushSubKind: "BOARDING_10M",
        changeSummary: "Leaving in ~10 min — tap Boarded or Missed",
      });
    }
    for (const prompt of tick.transferPrompts) {
      deps.onSyncEvent?.({
        event: "RIDER_PROGRESS",
        code: saved.code,
        session: saved,
        itinerary: saved.itinerary,
        targetRiderId: prompt.riderId,
        pushSubKind: "TRANSFER_10M",
        changeSummary: `Transfer at ${prompt.stationName} (Platform ${prompt.platformCode}) at ${formatClockTime12h(prompt.depTimeSec)} (~10 min) — tap Boarded or Missed.`,
      });
    }
  };

  const commitAutoMissedRiders = (
    baseSession: SyncSession,
    itinerary: SyncItinerary,
    tick: ReturnType<typeof evaluateRidersStep>,
    snapshot: RealtimeSnapshot,
    clock: { serviceDate: string; timeSec: number },
    now: number,
  ): void => {
    const commitById = new Map(tick.commitMissed.map((c) => [c.riderId, c]));
    const missedLabels: string[] = [];
    const committedRiders = tick.riders.map((r) => {
      const cm = commitById.get(r.id);
      if (!cm) return r;
      missedLabels.push(r.label);
      const missedRiderPlan = itinerary.riders.find((rp) => rp.riderId === r.id);
      const missedLeg = missedRiderPlan?.legs[r.activeLegIndex ?? 0];
      const nextWaitOrigin =
        (r.activeLegIndex ?? 0) > 0 && missedLeg ? missedLeg.originStationId : r.origin;
      return {
        ...r,
        origin: nextWaitOrigin,
        progress: "MISSED" as const,
        earliestDepartureSec: cm.fromSec,
      };
    });
    const updatedInputs = buildLockedTripsForRiders(
      staticData,
      snapshot.overlay,
      withLockOrigins(committedRiders, itinerary, baseSession.destination),
      clock,
    );
    const nextPlan = planSync(staticData, snapshot.overlay, {
      riders: updatedInputs,
      destination: baseSession.destination,
      nexusHint: baseSession.nexusHint,
      priority: baseSession.priority,
      serviceDate: clock.serviceDate,
      timeSec: clock.timeSec,
      padding: baseSession.padding,
    });
    const who = missedLabels.join(", ") || "Rider";
    if (!nextPlan) {
      applyWentDarkOrBroken(
        { ...baseSession, riders: committedRiders },
        snapshot,
        clock,
        now,
        baseSession.lastBreakReasons,
        itinerary,
        {
          forceNoServiceRemaining: true,
          fallbackMessage: `${who} missed the last train for today`,
        },
      );
      return;
    }
    const summary = `${who} missed the train — switched to the next departure`;
    const resetRiders = reconcileRidersWithPlan(committedRiders, nextPlan, clock, now, {
      keepUndoRiderIds: new Set(commitById.keys()),
      prevItinerary: itinerary,
    });
    const saved = sessionStore.save({
      ...baseSession,
      updatedAtMs: now,
      revision: (baseSession.revision ?? 1) + 1,
      status: "ADJUSTED",
      itinerary: nextPlan,
      standbyItinerary: null,
      lastSnapshotVersion: snapshot.version,
      lastBreakReasons: [],
      riders: resetRiders,
      lastChangeSummary: summary,
    });
    broadcastPlanned(saved, snapshot, {
      event: "RIDER_PROGRESS",
      pushSubKind: "STATUS",
      changeSummary: summary,
    });
  };

  const evaluateActiveSessions = (snapshot: RealtimeSnapshot, runPlanCheck: boolean): void => {
    const now = nowMs();
    const clock = toServiceClock(new Date(now));
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
    const feedsFresh = !snapshotMeta.stale;
    const hasLiveEtd = Object.keys(snapshot.etdByStation).length > 0;
    const activeSessions = sessionStore.listActive(now);
    const activeCodes = new Set(activeSessions.map((s) => s.code));
    for (const code of lastCheckedVersionByCode.keys()) {
      if (!activeCodes.has(code)) lastCheckedVersionByCode.delete(code);
    }
    for (const code of lastRivalCheckByCode.keys()) {
      if (!activeCodes.has(code)) lastRivalCheckByCode.delete(code);
    }
    for (const code of ghostTripsByCode.keys()) {
      if (!activeCodes.has(code)) ghostTripsByCode.delete(code);
    }

    for (const session of activeSessions) {
      if (session.status === "COMPLETED" || session.riders.length < 2) {
        continue;
      }

      // Periodically re-evaluate BROKEN / NO_SERVICE_REMAINING rooms (never permanently freeze them)
      if (
        session.status === "BROKEN" ||
        session.status === "NO_SERVICE" ||
        session.status === "NO_SERVICE_REMAINING"
      ) {
        if (now - (session.lastReevalAtMs ?? session.updatedAtMs) < BROKEN_REEVAL_INTERVAL_MS) {
          continue;
        }
        const lockedInputs = buildLockedTripsForRiders(
          staticData,
          snapshot.overlay,
          withLockOrigins(session.riders, session.itinerary, session.destination),
          clock,
        );
        const recovered = planSync(staticData, snapshot.overlay, {
          riders: lockedInputs,
          destination: session.destination,
          nexusHint: session.nexusHint,
          priority: session.priority,
          serviceDate: clock.serviceDate,
          timeSec: clock.timeSec,
          padding: session.padding,
        });
        const clearedPostMidnight = session.riders.map((r) =>
          r.earliestDepartureSec !== undefined &&
          r.earliestDepartureSec >= 86400 &&
          clock.timeSec < 43200
            ? { ...r, earliestDepartureSec: undefined }
            : r,
        );
        const saved = sessionStore.save({
          ...session,
          updatedAtMs: recovered ? now : session.updatedAtMs,
          revision: recovered ? (session.revision ?? 1) + 1 : session.revision,
          ...(recovered
            ? {
                status: "SYNC_OK",
                riders: reconcileRidersWithPlan(clearedPostMidnight, recovered, clock, now, {
                  prevItinerary: session.itinerary,
                }),
                itinerary: recovered,
                standbyItinerary: null,
                brokenReplacementItinerary: null,
                unplannableReason: null,
                lastBreakReasons: [],
                lastChangeSummary: "Service restored — new plan ready",
              }
            : {}),
          lastReevalAtMs: now,
        });
        if (recovered) {
          broadcastPlanned(saved, snapshot, {
            event: "PLANNED",
            changeSummary: "Service restored — new plan ready",
          });
        }
        continue;
      }

      if (!session.itinerary || session.itinerary.serviceDate < clock.serviceDate) {
        continue;
      }

      const room = syncRoomName(session.code);
      let workingSession = session;
      let planEmittedThisTick = false;

      if (
        runPlanCheck &&
        session.lastSnapshotVersion !== snapshot.version &&
        lastCheckedVersionByCode.get(session.code) !== snapshot.version
      ) {
        lastCheckedVersionByCode.set(session.code, snapshot.version);
        // 1a. Detect ghost unconfirmed trips on imminent unboarded legs
        const ghostRider = session.riders.find((r) => {
          if (
            r.progress === "BOARDED" ||
            r.progress === "ARRIVAL_PROMPT" ||
            r.progress === "ARRIVED" ||
            r.progress === "LIKELY_ARRIVED"
          ) {
            return false;
          }
          const plan = session.itinerary!.riders.find((rp) => rp.riderId === r.id);
          const leg = plan?.legs[r.activeLegIndex ?? 0];
          return Boolean(
            leg &&
            isGhostUnconfirmedLeg(
              staticData,
              snapshot.overlay,
              snapshot.etdByStation[leg.originStationId],
              leg,
              clock,
              feedsFresh,
              hasLiveEtd,
            ),
          );
        });

        const lockedInputs = buildLockedTripsForRiders(
          staticData,
          snapshot.overlay,
          withLockOrigins(session.riders, session.itinerary, session.destination),
          clock,
        );
        const lockedById = new Map(lockedInputs.map((li) => [li.id, li]));
        const syncedItinerary: SyncItinerary = {
          ...session.itinerary,
          request: {
            ...session.itinerary.request,
            riders: session.itinerary.request.riders.map((r) => {
              const li = lockedById.get(r.id);
              const { lockedTrip: _dropLock, excludedTripIds: _dropEx, ...rest } = r;
              void _dropLock;
              void _dropEx;
              return {
                ...rest,
                origin: li?.origin ?? r.origin,
                earliestDepartureSec: li?.earliestDepartureSec ?? r.earliestDepartureSec,
                ...(li?.lockedTrip ? { lockedTrip: li.lockedTrip } : {}),
                ...(li?.excludedTripIds?.length ? { excludedTripIds: li.excludedTripIds } : {}),
              };
            }),
          },
        };

        if (ghostRider) {
          const ghostPlan = session.itinerary.riders.find((rp) => rp.riderId === ghostRider.id);
          const ghostLeg = ghostPlan!.legs[ghostRider.activeLegIndex ?? 0]!;
          const newlyFlaggedGhosts = new Set<string>([ghostLeg.tripId]);
          let ghostOverlay: RealtimeOverlay = {
            ...snapshot.overlay,
            trips: {
              ...snapshot.overlay.trips,
              [ghostLeg.tripId]: {
                tripId: ghostLeg.tripId,
                serviceDate: clock.serviceDate,
                canceled: true,
              },
            },
          };
          for (const prevGhost of ghostTripsByCode.get(session.code) ?? []) {
            if (!snapshot.overlay.trips[prevGhost]) {
              ghostOverlay.trips[prevGhost] = {
                tripId: prevGhost,
                serviceDate: clock.serviceDate,
                canceled: true,
              };
            }
          }
          let replacement = planSync(staticData, ghostOverlay, {
            riders: lockedInputs,
            destination: session.destination,
            nexusHint: session.nexusHint,
            priority: session.priority,
            serviceDate: clock.serviceDate,
            timeSec: clock.timeSec,
            padding: session.padding,
          });
          for (let attempt = 0; attempt < 5 && replacement; attempt++) {
            const repPlan = replacement.riders.find((rp) => rp.riderId === ghostRider.id);
            const repLeg = repPlan?.legs[0];
            const isRepGhost =
              repLeg &&
              (isGhostUnconfirmedLeg(
                staticData,
                snapshot.overlay,
                snapshot.etdByStation[repLeg.originStationId],
                repLeg,
                clock,
                feedsFresh,
                hasLiveEtd,
              ) ||
                isGhostUnconfirmedLeg(
                  staticData,
                  snapshot.overlay,
                  snapshot.etdByStation[repLeg.originStationId],
                  repLeg,
                  { serviceDate: clock.serviceDate, timeSec: clock.timeSec + 60 },
                  feedsFresh,
                  hasLiveEtd,
                ));
            if (!isRepGhost) break;
            newlyFlaggedGhosts.add(repLeg.tripId);
            ghostOverlay = {
              ...ghostOverlay,
              trips: {
                ...ghostOverlay.trips,
                [repLeg.tripId]: {
                  tripId: repLeg.tripId,
                  serviceDate: clock.serviceDate,
                  canceled: true,
                },
              },
            };
            replacement = planSync(staticData, ghostOverlay, {
              riders: lockedInputs,
              destination: session.destination,
              nexusHint: session.nexusHint,
              priority: session.priority,
              serviceDate: clock.serviceDate,
              timeSec: clock.timeSec,
              padding: session.padding,
            });
          }
          const repLeg0 = replacement?.riders.find((rp) => rp.riderId === ghostRider.id)?.legs[0];
          if (!replacement || repLeg0?.tripId === ghostLeg.tripId) {
            applyWentDarkOrBroken(
              session,
              snapshot,
              clock,
              now,
              [
                {
                  riderId: ghostRider.id,
                  kind: "TRIP_UNCONFIRMED_LIVE",
                  stationId: ghostLeg.originStationId,
                  tripId: ghostLeg.tripId,
                  message: `Trip ${ghostLeg.tripId} disappeared from live feed`,
                },
              ],
              session.itinerary,
            );
            continue;
          }
          const ghostSet = ghostTripsByCode.get(session.code) ?? new Set<string>();
          for (const id of newlyFlaggedGhosts) ghostSet.add(id);
          ghostTripsByCode.set(session.code, ghostSet);
          const summary = `${ghostRider.label}'s train disappeared from live feed — switched train`;
          const maxShift = Math.abs(replacement.meetTimeSec - session.itinerary.meetTimeSec);
          workingSession = {
            ...session,
            updatedAtMs: now,
            revision: (session.revision ?? 1) + 1,
            status: "ADJUSTED",
            riders: reconcileRidersWithPlan(session.riders, replacement, clock, now, {
              prevItinerary: session.itinerary,
            }),
            itinerary: replacement,
            standbyItinerary: null,
            brokenReplacementItinerary: null,
            lastSnapshotVersion: snapshot.version,
            lastBreakReasons: [],
            lastChangeSummary: summary,
          };
          const saved = sessionStore.save(workingSession);
          io.to(room).emit("sync:update", {
            event: "ADJUSTED",
            code: saved.code,
            session: saved,
            itinerary: replacement,
            planChanged: true,
            maxTimeShiftSec: maxShift,
            scoreImprovementSec: 0,
            snapshot: snapshotMeta,
          });
          deps.onSyncEvent?.({
            event: "ADJUSTED",
            code: saved.code,
            session: saved,
            itinerary: replacement,
            planChanged: true,
            maxTimeShiftSec: maxShift,
          });
          planEmittedThisTick = true;
        } else {
          const roomGhosts = ghostTripsByCode.get(session.code);
          let evalOverlay = snapshot.overlay;
          if (roomGhosts && roomGhosts.size > 0) {
            const extraTrips: RealtimeOverlay["trips"] = {};
            let hasExtra = false;
            for (const gId of [...roomGhosts]) {
              if (snapshot.overlay.trips[gId]) {
                roomGhosts.delete(gId);
              } else {
                extraTrips[gId] = { tripId: gId, serviceDate: clock.serviceDate, canceled: true };
                hasExtra = true;
              }
            }
            if (hasExtra) {
              evalOverlay = {
                ...snapshot.overlay,
                trips: { ...snapshot.overlay.trips, ...extraTrips },
              };
            }
          }
          const shouldCheckRival = now - (lastRivalCheckByCode.get(session.code) ?? 0) >= 60_000;
          const result = replanSync(staticData, evalOverlay, syncedItinerary, {
            nowSec: clock.timeSec,
            ...(shouldCheckRival ? { checkRival: true } : {}),
          });
          if (shouldCheckRival || (result.status !== "BROKEN" && result.maxTimeShiftSec > 0)) {
            lastRivalCheckByCode.set(session.code, now);
          }
          if (result.status === "SYNC_OK") {
            const lastAdj = lastAdjustedAtMsByCode.get(session.code) ?? 0;
            const tick = evaluateRidersStep(
              session,
              result.itinerary,
              snapshot,
              now,
              clock,
              feedsFresh,
            );
            if (tick.commitMissed.length > 0) {
              commitAutoMissedRiders(session, result.itinerary, tick, snapshot, clock, now);
              continue;
            }
            const holdAdjusted =
              session.status === "ADJUSTED" && !tick.allArrived && now - lastAdj < 60_000;
            const targetStatus = tick.allArrived
              ? "COMPLETED"
              : holdAdjusted
                ? "ADJUSTED"
                : "SYNC_OK";
            const statusChanged = session.status !== targetStatus;
            if (
              !statusChanged &&
              !tick.changed &&
              !tick.allArrived &&
              result.maxTimeShiftSec === 0
            ) {
              continue;
            }
            if (targetStatus === "SYNC_OK" || targetStatus === "COMPLETED") {
              lastAdjustedAtMsByCode.delete(session.code);
            }
            const saved = sessionStore.save({
              ...session,
              updatedAtMs: now,
              revision: (session.revision ?? 1) + 1,
              status: targetStatus,
              itinerary: result.itinerary,
              riders: tick.riders,
              standbyItinerary: tick.standbyItinerary,
              brokenReplacementItinerary: null,
              lastSnapshotVersion: snapshot.version,
              lastBreakReasons: [],
            });
            if (tick.allArrived) {
              broadcastPlanned(saved, snapshot, {
                event: "COMPLETED",
                changeSummary: "All riders arrived",
              });
              continue;
            }
            if (statusChanged) {
              io.to(room).emit("sync:state", { session: saved, snapshot: snapshotMeta });
              planEmittedThisTick = true;
            } else if (tick.changed) {
              io.to(room).emit("sync:update", {
                event: "RIDER_PROGRESS",
                code: saved.code,
                session: saved,
                itinerary: saved.itinerary,
                changeSummary: saved.lastChangeSummary ?? undefined,
                snapshot: snapshotMeta,
              });
              planEmittedThisTick = true;
            }
            emitTickPushes(saved, tick);
            workingSession = saved;
          } else if (result.status === "ADJUSTED") {
            lastAdjustedAtMsByCode.set(session.code, now);
            const meetName =
              staticData.stations.find((s) => s.id === result.itinerary.meetStationId)?.name ??
              result.itinerary.meetStationId;
            const adjustedSummary = result.planChanged
              ? `Plan updated · Meet at ${meetName}`
              : "Live train times updated";
            const baseRiders = result.planChanged
              ? reconcileRidersWithPlan(session.riders, result.itinerary, clock, now, {
                  prevItinerary: session.itinerary,
                })
              : session.riders;
            const adjustedBaseSession: SyncSession = {
              ...session,
              riders: baseRiders,
              standbyItinerary: result.planChanged ? null : session.standbyItinerary,
            };
            const tick = evaluateRidersStep(
              adjustedBaseSession,
              result.itinerary,
              snapshot,
              now,
              clock,
              feedsFresh,
            );
            if (tick.commitMissed.length > 0) {
              commitAutoMissedRiders(
                adjustedBaseSession,
                result.itinerary,
                tick,
                snapshot,
                clock,
                now,
              );
              continue;
            }
            const destName = session.destination
              ? (staticData.stations.find((s) => s.id === session.destination)?.name ??
                session.destination)
              : "the meeting station";
            const completedSummary = `Everyone arrived at ${destName}`;
            const saved = sessionStore.save({
              ...session,
              updatedAtMs: now,
              revision: (session.revision ?? 1) + 1,
              status: tick.allArrived ? "COMPLETED" : "ADJUSTED",
              itinerary: result.itinerary,
              riders: tick.riders,
              standbyItinerary: result.planChanged ? null : tick.standbyItinerary,
              brokenReplacementItinerary: null,
              lastSnapshotVersion: snapshot.version,
              lastBreakReasons: [],
              ...(tick.allArrived
                ? { lastChangeSummary: completedSummary }
                : adjustedSummary
                  ? { lastChangeSummary: adjustedSummary }
                  : {}),
            });
            if (tick.allArrived) {
              broadcastPlanned(saved, snapshot, {
                event: "COMPLETED",
                changeSummary: completedSummary,
              });
              continue;
            }
            io.to(room).emit("sync:update", {
              event: "ADJUSTED",
              code: saved.code,
              session: saved,
              itinerary: result.itinerary,
              planChanged: result.planChanged,
              maxTimeShiftSec: result.maxTimeShiftSec,
              scoreImprovementSec: result.scoreImprovementSec,
              ...(adjustedSummary ? { changeSummary: adjustedSummary } : {}),
              snapshot: snapshotMeta,
            });
            deps.onSyncEvent?.({
              event: "ADJUSTED",
              code: saved.code,
              session: saved,
              itinerary: result.itinerary,
              planChanged: result.planChanged,
              maxTimeShiftSec: result.maxTimeShiftSec,
              ...(adjustedSummary ? { changeSummary: adjustedSummary } : {}),
            });
            planEmittedThisTick = true;
            emitTickPushes(saved, tick);
            workingSession = saved;
          } else {
            // §12.4 #13: If a BOARDED/ARRIVAL_PROMPT rider's train was canceled or short-turned,
            // unlock that rider at their current/last valid station and immediately replan cleanly.
            const affectedBoarded = session.riders.filter((r) => {
              if (
                (r.progress !== "BOARDED" && r.progress !== "ARRIVAL_PROMPT") ||
                !r.boardedTripId
              ) {
                return false;
              }
              return result.reasons.some(
                (br) =>
                  (br.kind === "TRIP_CANCELED" || br.kind === "STOP_SKIPPED") &&
                  br.tripId === r.boardedTripId,
              );
            });
            if (affectedBoarded.length > 0) {
              const affectedIds = new Set(affectedBoarded.map((r) => r.id));
              const unlockedRiders = reconcileRidersWithPlan(
                session.riders.map((r) => {
                  if (!affectedIds.has(r.id)) return r;
                  const upcoming = r.boardedTripId
                    ? deriveUpcomingStops(staticData, snapshot.overlay, r.boardedTripId, clock)
                    : null;
                  const pos = r.boardedTripId
                    ? deriveTrainPosition(staticData, snapshot.overlay, r.boardedTripId, clock)
                    : null;
                  const safeOrigin =
                    upcoming?.find((s) => !s.skipped)?.stationId ?? pos?.nextStationId ?? r.origin;
                  return {
                    ...r,
                    origin: safeOrigin,
                    earliestDepartureSec: clock.timeSec,
                    activeLegIndex: 0,
                    progress: "WAITING" as const,
                    boardedTripId: null,
                    carPosition: null,
                    liveTrainStatus: null,
                    assumedMissedAtMs: null,
                    assumedMissedTripId: null,
                    undoDeadlineMs: null,
                    quietArrivalSuppressedUntilMs: null,
                    missedStopRecovery: null,
                    progressUpdatedAtMs: now,
                  };
                }),
                null,
                clock,
                now,
              );
              const unlockedInputs = buildLockedTripsForRiders(
                staticData,
                snapshot.overlay,
                withLockOrigins(unlockedRiders, session.itinerary, session.destination),
                clock,
              );
              const recoveredFromShortTurn = planSync(staticData, snapshot.overlay, {
                riders: unlockedInputs,
                destination: session.destination,
                nexusHint: session.nexusHint,
                priority: session.priority,
                serviceDate: clock.serviceDate,
                timeSec: clock.timeSec,
                padding: session.padding,
              });
              const who = affectedBoarded.map((r) => r.label).join(", ");
              if (recoveredFromShortTurn) {
                const summary = `${who}'s train was canceled or turned back — updated plan`;
                const maxShift = Math.abs(
                  recoveredFromShortTurn.meetTimeSec - session.itinerary.meetTimeSec,
                );
                const saved = sessionStore.save({
                  ...session,
                  updatedAtMs: now,
                  revision: (session.revision ?? 1) + 1,
                  status: "ADJUSTED",
                  riders: reconcileRidersWithPlan(
                    unlockedRiders,
                    recoveredFromShortTurn,
                    clock,
                    now,
                    { prevItinerary: session.itinerary },
                  ),
                  itinerary: recoveredFromShortTurn,
                  standbyItinerary: null,
                  brokenReplacementItinerary: null,
                  lastSnapshotVersion: snapshot.version,
                  lastBreakReasons: [],
                  lastChangeSummary: summary,
                });
                io.to(room).emit("sync:update", {
                  event: "ADJUSTED",
                  code: saved.code,
                  session: saved,
                  itinerary: recoveredFromShortTurn,
                  planChanged: true,
                  maxTimeShiftSec: maxShift,
                  changeSummary: summary,
                  snapshot: snapshotMeta,
                });
                deps.onSyncEvent?.({
                  event: "ADJUSTED",
                  code: saved.code,
                  session: saved,
                  itinerary: recoveredFromShortTurn,
                  planChanged: true,
                  maxTimeShiftSec: maxShift,
                });
                continue;
              }
              applyWentDarkOrBroken(
                { ...session, riders: unlockedRiders },
                snapshot,
                clock,
                now,
                result.reasons,
                result.brokenItinerary,
              );
              continue;
            }
            if (!result.newItinerary) {
              applyWentDarkOrBroken(
                session,
                snapshot,
                clock,
                now,
                result.reasons,
                result.brokenItinerary,
              );
              continue;
            }
            const saved = sessionStore.save({
              ...session,
              updatedAtMs: now,
              revision: (session.revision ?? 1) + 1,
              status: "BROKEN",
              itinerary: result.brokenItinerary,
              brokenReplacementItinerary: result.newItinerary,
              lastSnapshotVersion: snapshot.version,
              lastBreakReasons: result.reasons,
              lastReevalAtMs: now,
            });
            io.to(room).emit("sync:update", {
              event: "BROKEN",
              code: saved.code,
              session: saved,
              itinerary: result.newItinerary,
              brokenItinerary: result.brokenItinerary,
              reasons: result.reasons,
              snapshot: snapshotMeta,
            });
            deps.onSyncEvent?.({
              event: "BROKEN",
              code: saved.code,
              session: saved,
              itinerary: result.newItinerary,
              brokenItinerary: result.brokenItinerary,
              reasons: result.reasons,
            });
            continue;
          }
        }
      }

      if (planEmittedThisTick || !workingSession.itinerary) {
        continue;
      }

      // 2. Evaluate rider check-in tick (live train telemetry, prompts, grace window, auto-miss commit)
      const tick = evaluateRidersStep(
        workingSession,
        workingSession.itinerary,
        snapshot,
        now,
        clock,
        feedsFresh,
      );
      if (!tick.changed) {
        continue;
      }

      if (tick.allArrived) {
        const destName = workingSession.destination
          ? (staticData.stations.find((s) => s.id === workingSession.destination)?.name ??
            workingSession.destination)
          : "the meeting station";
        const summary = `Everyone arrived at ${destName}`;
        const saved = sessionStore.save({
          ...workingSession,
          updatedAtMs: now,
          revision: (workingSession.revision ?? 1) + 1,
          status: "COMPLETED",
          riders: tick.riders,
          lastChangeSummary: summary,
        });
        broadcastPlanned(saved, snapshot, {
          event: "COMPLETED",
          changeSummary: summary,
        });
        continue;
      }

      if (tick.commitMissed.length > 0) {
        commitAutoMissedRiders(
          workingSession,
          workingSession.itinerary,
          tick,
          snapshot,
          clock,
          now,
        );
        continue;
      }

      const firstAssumed = tick.assumedPrompts[0];
      const summary = firstAssumed
        ? `${firstAssumed.label} hasn't confirmed boarding (assumed missed) — backup plan ready`
        : workingSession.lastChangeSummary;
      const saved = sessionStore.save({
        ...workingSession,
        updatedAtMs: now,
        revision: (workingSession.revision ?? 1) + 1,
        riders: tick.riders,
        standbyItinerary: tick.standbyItinerary,
        lastChangeSummary: summary,
      });
      io.to(room).emit("sync:update", {
        event: "RIDER_PROGRESS",
        code: saved.code,
        session: saved,
        itinerary: saved.itinerary,
        changeSummary: summary ?? undefined,
        snapshot: snapshotMeta,
      });
      emitTickPushes(saved, tick);
    }
  };

  let lastOverlay = snapshotStore.get().overlay;

  const unsubscribe = snapshotStore.subscribe((snapshot) => {
    if (snapshot.overlay === lastOverlay) {
      return;
    }
    lastOverlay = snapshot.overlay;

    const now = nowMs();
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);

    // 1. Re-evaluate every active sync session
    evaluateActiveSessions(snapshot, true);

    // 2. Push updated positions for any subscribed trains
    for (const roomName of io.sockets.adapter.rooms.keys()) {
      if (!roomName.startsWith(TRAIN_ROOM_PREFIX)) continue;
      const tripId = roomName.slice(TRAIN_ROOM_PREFIX.length);
      const train = deriveTrackedTrain(
        staticData,
        snapshot,
        tripId,
        now,
        deps.heldTrains?.(),
        deps.etdPinnedStations?.(),
        deps.observedDepartures?.(),
      );
      io.to(roomName).emit("train:position", {
        tripId,
        train,
        snapshot: snapshotMeta,
      });
    }
  });

  const progressTimer = setInterval(() => {
    evaluateActiveSessions(snapshotStore.get(), false);
  }, deps.progressIntervalMs ?? 10_000);
  progressTimer.unref?.();

  const dispose = async (): Promise<void> => {
    clearInterval(progressTimer);
    unsubscribe();
    await new Promise<void>((resolve) => {
      void io.close(() => {
        resolve();
      });
    });
  };

  return {
    io,
    broadcastPlanned,
    evaluateNow: () => evaluateActiveSessions(snapshotStore.get(), true),
    dispose,
  };
}
