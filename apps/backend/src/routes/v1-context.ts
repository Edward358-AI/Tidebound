import type { StationId } from "@tidebound/bart-data";
import {
  buildLockedTripsForRiders,
  deriveRiderLiveTrainStatus,
  diagnoseSyncAvailability,
  formatServiceTime,
  getTransitIndex,
  planSync,
  type BartStaticData,
  type Disruption,
  type HeldTrainInfo,
  type ObservedDeparture,
  type ServiceClock,
  type SyncAvailabilityIssue,
  type SyncItinerary,
} from "@tidebound/bart-math";
import type { Request, Response } from "express";

import { SlidingWindowLimiter } from "../rate-limit";
import type { WebPushService } from "../push/push-service";
import type { SyncBroadcastMeta } from "../realtime/socket";
import type { RealtimeSnapshot, SessionStore, SnapshotStore, SyncSession } from "../stores/types";
import { reconcileRidersWithPlan, withLockOrigins } from "../sync-reconcile";

export const MAX_ACTIVE_SYNC_SESSIONS = 1_000;
export const MAX_RIDERS_PER_SYNC_SESSION = 4;
export const NEXUS_CHANGE_COOLDOWN_MS = 30_000;

export interface V1RouterDeps {
  staticData: BartStaticData;
  snapshotStore: SnapshotStore;
  sessionStore: SessionStore;
  sessionTtlMs: number;
  nowMs?: () => number;
  onSessionPlanned?: (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    meta?: SyncBroadcastMeta,
  ) => void;
  /** Lazily catch up an unobserved room before returning it over REST. */
  onEvaluateSession?: (code: string) => SyncSession | null;
  /** The disruption watcher's current list (docs/DISRUPTIONS.md). */
  disruptions?: () => Disruption[];
  /** Currently held trains tracked by the disruption watcher. */
  heldTrains?: () => ReadonlyMap<string, HeldTrainInfo>;
  /** Resolved ETD `"Leaving"` platform pins tracked by the disruption watcher. */
  etdPinnedStations?: () => ReadonlyMap<string, StationId>;
  /** First-clear departure observations tracked by the disruption watcher. */
  observedDepartures?: () => ReadonlyMap<string, ObservedDeparture>;
  pushService?: WebPushService;
}

export function createV1Context(deps: V1RouterDeps) {
  const { staticData, snapshotStore, sessionStore, sessionTtlMs } = deps;
  const nowMs = deps.nowMs ?? Date.now;
  const index = getTransitIndex(staticData);

  // Per-router instances so tests constructing fresh routers stay isolated.
  const syncCheckIpLimiter = new SlidingWindowLimiter({ maxRequests: 60, windowMs: 60_000 });
  const syncLookupIpLimiter = new SlidingWindowLimiter({ maxRequests: 60, windowMs: 60_000 });
  const syncCreateIpLimiter = new SlidingWindowLimiter({ maxRequests: 10, windowMs: 10 * 60_000 });
  const syncJoinIpLimiter = new SlidingWindowLimiter({ maxRequests: 20, windowMs: 60_000 });
  const syncRequestRiderLimiter = new SlidingWindowLimiter({ maxRequests: 3, windowMs: 60_000 });
  const syncMutationRiderLimiter = new SlidingWindowLimiter({ maxRequests: 20, windowMs: 60_000 });
  const pushIpLimiter = new SlidingWindowLimiter({ maxRequests: 30, windowMs: 60_000 });

  const syncCheckCache = new Map<
    string,
    { cachedAtMs: number; result: ReturnType<typeof diagnoseSyncAvailability> }
  >();

  const enforceRateLimit = (
    res: Response,
    limiter: SlidingWindowLimiter,
    key: string,
    now: number,
    message: string,
  ): boolean => {
    const result = limiter.consume(key, now);
    if (!result.allowed) {
      res.set("Retry-After", String(result.retryAfterSec));
      res.status(429).json({ error: message, retryAfterSec: result.retryAfterSec });
      return false;
    }
    return true;
  };

  const stationLabel = (id: string): string => index.stationById.get(id)?.name ?? id;

  const readRiderToken = (req: Request): string | null => {
    const raw = req.header("x-rider-token")?.trim();
    return raw && raw.length > 0 ? raw : null;
  };

  const authenticateRider = (res: Response, code: string, req: Request): string | null => {
    const token = readRiderToken(req);
    if (!token) {
      res.status(401).json({ error: "Missing x-rider-token header" });
      return null;
    }
    const riderId = sessionStore.getRiderIdByToken(code, token);
    if (!riderId) {
      res.status(403).json({ error: "Invalid rider token for this sync room" });
      return null;
    }
    return riderId;
  };

  const requireHost = (res: Response, session: SyncSession, req: Request): string | null => {
    const actorId = authenticateRider(res, session.code, req);
    if (!actorId) return null;
    if (actorId !== session.hostRiderId) {
      res.status(403).json({ error: "Only the host can perform this action" });
      return null;
    }
    return actorId;
  };

  const requireSelf = (
    res: Response,
    session: SyncSession,
    targetRiderId: string,
    req: Request,
  ): string | null => {
    const actorId = authenticateRider(res, session.code, req);
    if (!actorId) return null;
    if (actorId !== targetRiderId) {
      res.status(403).json({ error: "You can only update your own rider details" });
      return null;
    }
    return actorId;
  };

  const requireSelfOrHost = (
    res: Response,
    session: SyncSession,
    targetRiderId: string,
    req: Request,
  ): string | null => {
    const actorId = authenticateRider(res, session.code, req);
    if (!actorId) return null;
    if (actorId !== targetRiderId && actorId !== session.hostRiderId) {
      res.status(403).json({ error: "Only the host or that rider can perform this action" });
      return null;
    }
    return actorId;
  };

  const resolveLiveTrainStatusWithLength = (
    snapshot: RealtimeSnapshot,
    riderOrigin: string,
    tripId: string,
    evalDate: Date,
    fallbackLength?: number,
    platformCode?: string,
  ) => {
    const status = deriveRiderLiveTrainStatus(staticData, snapshot.overlay, tripId, evalDate);
    if (!status) return null;
    const rawTrip = index.tripById.get(tripId);
    const lastStopPi = rawTrip?.stopTimes[rawTrip.stopTimes.length - 1]?.[0];
    const terminusId =
      lastStopPi !== undefined ? index.platformByIndex[lastStopPi]?.stationId : undefined;
    const candidateEtds = [
      ...(snapshot.etdByStation[riderOrigin] ?? []),
      ...(snapshot.etdByStation[status.nextStationId] ?? []),
    ];
    const match = candidateEtds.find(
      (e) =>
        e.lineId === status.lineId &&
        typeof e.length === "number" &&
        e.length >= 2 &&
        e.length <= 10 &&
        (!terminusId || !e.destinationStationId || e.destinationStationId === terminusId) &&
        (!platformCode || e.platformCode === platformCode),
    );
    const trainLength = match?.length ?? fallbackLength;
    return trainLength !== undefined ? { ...status, trainLength } : status;
  };

  const buildAvailabilityRiders = (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    evalDate: Date,
  ) =>
    buildLockedTripsForRiders(
      staticData,
      snapshot.overlay,
      withLockOrigins(session.riders, session.itinerary, session.destination),
      evalDate,
    );

  const recomputeSyncFields = (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    clock: ServiceClock,
    opts?: {
      maxTransfersPerRider?: number;
      searchWindowSec?: number;
      fareCategory?: string;
      includeBus?: boolean;
      clockMs?: number;
      keepUndoRiderId?: string;
      precomputedItinerary?: SyncItinerary | null;
    },
  ): Pick<
    SyncSession,
    | "riders"
    | "itinerary"
    | "brokenReplacementItinerary"
    | "standbyItinerary"
    | "status"
    | "lastSnapshotVersion"
    | "lastBreakReasons"
    | "unplannableReason"
  > => {
    const evalMs = opts?.clockMs ?? nowMs();
    const evalDate = new Date(evalMs);
    const keepUndoIds = opts?.keepUndoRiderId ? new Set([opts.keepUndoRiderId]) : undefined;

    if (session.riders.length < 2) {
      return {
        riders: session.riders.map((r) => {
          if ((r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT") && r.boardedTripId) {
            return r;
          }
          return {
            ...r,
            activeLegIndex: 0,
            progress: "WAITING",
            boardedTripId: null,
            departedLegTripId: null,
            previousBoardedTripId: null,
            carPosition: null,
            assumedMissedAtMs: null,
            assumedMissedTripId: keepUndoIds?.has(r.id) ? (r.assumedMissedTripId ?? null) : null,
            undoDeadlineMs: keepUndoIds?.has(r.id) ? (r.undoDeadlineMs ?? null) : null,
            quietArrivalSuppressedUntilMs: null,
            missedStopRecovery: null,
            liveTrainStatus: null,
          };
        }),
        itinerary: null,
        brokenReplacementItinerary: null,
        standbyItinerary: null,
        status: "WAITING",
        lastSnapshotVersion: snapshot.version,
        lastBreakReasons: [],
        unplannableReason: null,
      };
    }

    const itinerary =
      opts?.precomputedItinerary !== undefined
        ? opts.precomputedItinerary
        : planSync(staticData, snapshot.overlay, {
            riders: buildAvailabilityRiders(session, snapshot, evalDate),
            destination: session.destination,
            nexusHint: session.nexusHint,
            priority: session.priority,
            serviceDate: clock.serviceDate,
            timeSec: clock.timeSec,
            padding: session.padding,
            maxTransfersPerRider: opts?.maxTransfersPerRider,
            searchWindowSec: opts?.searchWindowSec,
            fareCategory: opts?.fareCategory,
            includeBus: opts?.includeBus,
          });

    const nextRiders = reconcileRidersWithPlan(session.riders, itinerary, clock, evalMs, {
      keepUndoRiderIds: keepUndoIds,
      prevItinerary: session.itinerary,
      refreshLiveStatus: (r, prevLegOrigin) =>
        resolveLiveTrainStatusWithLength(
          snapshot,
          prevLegOrigin,
          r.boardedTripId!,
          evalDate,
          r.liveTrainStatus?.trainLength,
        ),
    });

    let unplannableReason: SyncAvailabilityIssue | null = null;
    if (!itinerary) {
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
          searchWindowSec: opts?.searchWindowSec,
          includeBus: opts?.includeBus,
          existingRiders: session.riders.slice(1).map((r) => ({
            id: r.id,
            origin: r.origin,
            earliestDepartureSec: r.earliestDepartureSec,
          })),
        },
      );
      unplannableReason = avail.issues.find((i) => i.severity === "block") ?? {
        code: "NO_OVERLAP_WINDOW",
        severity: "block",
        message: "No matching train connection found in the next 2 hours.",
      };
    }

    return {
      riders: nextRiders,
      itinerary,
      brokenReplacementItinerary: null,
      standbyItinerary: null,
      status: itinerary ? "SYNC_OK" : "NO_SERVICE",
      lastSnapshotVersion: snapshot.version,
      lastBreakReasons: [],
      unplannableReason,
    };
  };

  const describeImpactPreview = (
    baseline: SyncItinerary | null,
    candidate: SyncItinerary | null,
  ): { compatible: boolean; impactSummary: string } => {
    if (!candidate) {
      return {
        compatible: false,
        impactSummary: "No compatible train connection right now for that destination.",
      };
    }
    const meetName = stationLabel(candidate.meetStationId);
    const meetTime = formatServiceTime(candidate.meetTimeSec);
    if (!baseline) {
      return { compatible: true, impactSummary: `Meet at ${meetName} at ${meetTime}` };
    }
    const deltaMin = Math.round((candidate.meetTimeSec - baseline.meetTimeSec) / 60);
    const deltaLabel =
      deltaMin === 0 ? "same time" : deltaMin > 0 ? `+${deltaMin} min` : `${deltaMin} min`;
    if (baseline.sharedTripId && candidate.sharedTripId === baseline.sharedTripId) {
      return { compatible: true, impactSummary: `Same meet train (${deltaLabel})` };
    }
    return {
      compatible: true,
      impactSummary: `Meet at ${meetName} at ${meetTime} (${deltaLabel})`,
    };
  };

  const validateSyncStations = (
    res: Response,
    stations: { origin: string; destination?: string; nexusHint?: string },
  ): boolean => {
    if (!index.stationById.has(stations.origin)) {
      res.status(400).json({ error: `Unknown origin station "${stations.origin}"` });
      return false;
    }
    if (stations.destination && !index.stationById.has(stations.destination)) {
      res.status(400).json({ error: `Unknown destination station "${stations.destination}"` });
      return false;
    }
    if (stations.nexusHint && !index.stationById.has(stations.nexusHint)) {
      res.status(400).json({ error: `Unknown meeting station "${stations.nexusHint}"` });
      return false;
    }
    return true;
  };

  const guardSyncAvailability = (
    res: Response,
    params: Parameters<typeof diagnoseSyncAvailability>[3],
    fallbackMessage: string,
  ): ReturnType<typeof diagnoseSyncAvailability> | null => {
    const snapshot = snapshotStore.get();
    const availability = diagnoseSyncAvailability(
      staticData,
      snapshot.overlay,
      deps.disruptions?.() ?? [],
      params,
    );
    if (!availability.canProceed) {
      const block = availability.issues.find((i) => i.severity === "block");
      res.status(400).json({
        error: block?.message ?? fallbackMessage,
        code: block?.code ?? "NO_CORRIDOR_SERVICE",
        availability: { canProceed: availability.canProceed, issues: availability.issues },
      });
      return null;
    }
    return availability;
  };

  return {
    deps,
    staticData,
    snapshotStore,
    sessionStore,
    sessionTtlMs,
    nowMs,
    index,
    syncCheckIpLimiter,
    syncLookupIpLimiter,
    syncCreateIpLimiter,
    syncJoinIpLimiter,
    syncRequestRiderLimiter,
    syncMutationRiderLimiter,
    pushIpLimiter,
    syncCheckCache,
    enforceRateLimit,
    stationLabel,
    readRiderToken,
    authenticateRider,
    requireHost,
    requireSelf,
    requireSelfOrHost,
    resolveLiveTrainStatusWithLength,
    buildAvailabilityRiders,
    recomputeSyncFields,
    describeImpactPreview,
    validateSyncStations,
    guardSyncAvailability,
  };
}

export type V1Context = ReturnType<typeof createV1Context>;
