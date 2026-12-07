import { randomUUID } from "node:crypto";

import {
  BOARDING_LEAD_SEC,
  buildLockedTripsForRiders,
  DEFAULT_SYNC_PADDING,
  diagnoseSyncAvailability,
  formatCarPosition,
  READY_TOGGLE_COOLDOWN_MS,
  type SyncPadding,
} from "@tidebound/bart-math";
import { Router } from "express";

import { getClientIp } from "../rate-limit";
import { generateShareCode, resolveSessionExpiresAtMs } from "../stores/session-store";
import { buildSnapshotMeta } from "../stores/snapshot-store";
import type { SyncDestinationRequest, SyncSession } from "../stores/types";
import { withLockOrigins } from "../sync-reconcile";
import {
  MAX_ACTIVE_SYNC_SESSIONS,
  MAX_RIDERS_PER_SYNC_SESSION,
  NEXUS_CHANGE_COOLDOWN_MS,
  type V1Context,
} from "./v1-context";
import {
  createRequestSchema,
  createSyncSchema,
  joinSyncSchema,
  patchRiderSchema,
  patchSyncSchema,
  planSyncBodySchema,
  resolveClockInput,
  resolveRequestSchema,
  sendValidationError,
  syncCheckQuerySchema,
  transferHostSchema,
} from "./v1-schemas";

export function createSyncRouter(ctx: V1Context): Router {
  const router = Router();
  router.use("/sync", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const {
    deps,
    staticData,
    snapshotStore,
    sessionStore,
    sessionTtlMs,
    nowMs,
    syncCheckIpLimiter,
    syncLookupIpLimiter,
    syncCreateIpLimiter,
    syncJoinIpLimiter,
    syncRequestRiderLimiter,
    syncMutationRiderLimiter,
    syncCheckCache,
    enforceRateLimit,
    stationLabel,
    authenticateRider,
    requireHost,
    requireSelf,
    requireSelfOrHost,
    buildAvailabilityRiders,
    recomputeSyncFields,
    describeImpactPreview,
    validateSyncStations,
    guardSyncAvailability,
  } = ctx;

  // GET /v1/sync/check
  router.get("/sync/check", (req, res) => {
    const now = nowMs();
    if (
      !enforceRateLimit(
        res,
        syncCheckIpLimiter,
        getClientIp(req),
        now,
        "Too many sync checks. Wait a moment and try again.",
      )
    ) {
      return;
    }

    const parsed = syncCheckQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const q = parsed.data;
    const origin = q.origin.trim().toUpperCase();
    let destination = q.destination?.trim().toUpperCase();
    let nexusHint = q.nexusHint?.trim().toUpperCase();
    if (!validateSyncStations(res, { origin, destination, nexusHint })) {
      return;
    }
    if (destination && destination === origin) {
      res.status(400).json({ error: "Pick two different stations.", code: "SAME_STATIONS" });
      return;
    }

    const snapshot = snapshotStore.get();
    let padding: SyncPadding | undefined;
    let existingRiders: ReturnType<typeof buildAvailabilityRiders> | undefined;

    if (q.code) {
      const existing = sessionStore.get(q.code.trim().toUpperCase(), now);
      if (existing) {
        destination ??= existing.destination;
        nexusHint ??= existing.nexusHint;
        padding = existing.padding;
        existingRiders = buildAvailabilityRiders(existing, snapshot, new Date(now));
      }
    }
    try {
      const clock = resolveClockInput(now, q.serviceDate, q.timeSec);
      const disruptions = deps.disruptions?.() ?? [];
      const disruptionKey = disruptions.map((d) => d.id).join(",");
      const bucketSec = Math.floor(clock.timeSec / 30);
      const cacheKey = !q.code
        ? `${snapshot.version}|${disruptionKey}|${clock.serviceDate}|${bucketSec}|${origin}|${destination ?? ""}|${nexusHint ?? ""}`
        : null;

      let availability = cacheKey ? syncCheckCache.get(cacheKey)?.result : undefined;
      if (cacheKey && availability) {
        const cached = syncCheckCache.get(cacheKey)!;
        if (now - cached.cachedAtMs > 20_000) {
          syncCheckCache.delete(cacheKey);
          availability = undefined;
        }
      }

      if (!availability) {
        availability = diagnoseSyncAvailability(staticData, snapshot.overlay, disruptions, {
          origin,
          destination,
          nexusHint,
          serviceDate: clock.serviceDate,
          timeSec: clock.timeSec,
          padding,
          existingRiders,
        });
        if (cacheKey) {
          if (syncCheckCache.size >= 64) {
            const oldestKey = syncCheckCache.keys().next().value;
            if (oldestKey !== undefined) syncCheckCache.delete(oldestKey);
          }
          syncCheckCache.set(cacheKey, { cachedAtMs: now, result: availability });
        }
      }

      res.json({
        canProceed: availability.canProceed,
        issues: availability.issues,
        snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid sync check query",
      });
    }
  });

  // POST /v1/sync
  router.post("/sync", (req, res) => {
    const now = nowMs();
    if (
      !enforceRateLimit(
        res,
        syncCreateIpLimiter,
        getClientIp(req),
        now,
        "Too many sync rooms created. Wait a few minutes and try again.",
      )
    ) {
      return;
    }

    const parsed = createSyncSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const body = parsed.data;
    const origin = body.origin.trim().toUpperCase();
    const destination = body.destination?.trim().toUpperCase();
    const nexusHint = body.nexusHint?.trim().toUpperCase();
    if (!validateSyncStations(res, { origin, destination, nexusHint })) {
      return;
    }
    if (destination && destination === origin) {
      res.status(400).json({ error: "Pick two different stations.", code: "SAME_STATIONS" });
      return;
    }

    sessionStore.pruneExpired(now);
    const activeSessions = sessionStore.listActive(now);
    if (activeSessions.length >= MAX_ACTIVE_SYNC_SESSIONS) {
      const evictable = activeSessions
        .filter((s) => s.status === "COMPLETED" || (s.status === "WAITING" && s.riders.length < 2))
        .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      let remaining = activeSessions.length;
      for (const candidate of evictable) {
        if (remaining < MAX_ACTIVE_SYNC_SESSIONS) break;
        if (sessionStore.delete(candidate.code)) {
          deps.pushService?.removeSyncWatchersForCode(candidate.code);
          remaining -= 1;
        }
      }
      if (remaining >= MAX_ACTIVE_SYNC_SESSIONS) {
        res.status(503).json({ error: "Too many active sync sessions. Try again shortly." });
        return;
      }
    }
    const clock = resolveClockInput(now);
    if (
      !guardSyncAvailability(
        res,
        {
          origin,
          destination,
          nexusHint,
          serviceDate: clock.serviceDate,
          timeSec: clock.timeSec,
          earliestDepartureSec: body.earliestDepartureSec,
          padding: body.padding,
        },
        "No service available for this sync right now.",
      )
    ) {
      return;
    }
    const snapshot = snapshotStore.get();
    const code = generateShareCode((c) => sessionStore.get(c, now) !== null);
    const riderId = "rider-1";
    const riderToken = randomUUID();
    const initialRider = {
      id: riderId,
      label: body.label ?? "Rider 1",
      origin,
      initialOrigin: origin,
      earliestDepartureSec: body.earliestDepartureSec,
      joinedAtMs: now,
    };
    const session: SyncSession = {
      code,
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs: resolveSessionExpiresAtMs(now, sessionTtlMs, {
        riders: [initialRider],
        status: "WAITING",
      }),
      hostRiderId: riderId,
      isLocked: false,
      revision: 1,
      nextRiderSeq: 2,
      lastChangeSummary: null,
      pendingRequests: [],
      riders: [initialRider],
      destination,
      nexusHint,
      priority: body.priority ?? "meet-asap",
      padding: body.padding ?? { ...DEFAULT_SYNC_PADDING },
      status: "WAITING",
      itinerary: null,
      lastSnapshotVersion: snapshot.version,
      lastBreakReasons: [],
    };

    const created = sessionStore.create(session);
    sessionStore.setRiderToken(created.code, riderId, riderToken);
    res.status(201).json({
      session: created,
      riderId,
      riderToken,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // POST /v1/sync/:code/join
  router.post("/sync/:code/join", (req, res) => {
    const now = nowMs();
    if (
      !enforceRateLimit(
        res,
        syncJoinIpLimiter,
        getClientIp(req),
        now,
        "Too many join attempts. Wait a moment and try again.",
      )
    ) {
      return;
    }

    const parsed = joinSyncSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    if (session.isLocked) {
      res.status(403).json({ error: "This sync is locked by the host" });
      return;
    }
    if (session.riders.length >= MAX_RIDERS_PER_SYNC_SESSION) {
      res.status(400).json({
        error: `Sync room is full (${MAX_RIDERS_PER_SYNC_SESSION}/${MAX_RIDERS_PER_SYNC_SESSION} riders)`,
      });
      return;
    }

    const origin = parsed.data.origin.trim().toUpperCase();
    if (!validateSyncStations(res, { origin })) {
      return;
    }

    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const lockedExisting = buildAvailabilityRiders(session, snapshot, new Date(now));
    const seq = Math.max(
      session.nextRiderSeq ?? session.riders.length + 1,
      session.riders.length + 1,
    );
    const riderId = `rider-${seq}`;
    const joinAvail = guardSyncAvailability(
      res,
      {
        origin,
        destination: session.destination,
        nexusHint: session.nexusHint,
        priority: session.priority,
        serviceDate: clock.serviceDate,
        timeSec: clock.timeSec,
        earliestDepartureSec: parsed.data.earliestDepartureSec,
        padding: session.padding,
        existingRiders: lockedExisting,
        candidateRiderId: riderId,
        skipWarnings: true,
      },
      "No service available to join this sync right now.",
    );
    if (!joinAvail) {
      return;
    }

    const riderToken = randomUUID();
    const label = parsed.data.label ?? `Rider ${seq}`;
    const withNewRider: SyncSession = {
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      nextRiderSeq: seq + 1,
      lastChangeSummary: `${label} joined from ${stationLabel(origin)}`,
      riders: [
        ...session.riders,
        {
          id: riderId,
          label,
          origin,
          initialOrigin: origin,
          earliestDepartureSec: parsed.data.earliestDepartureSec,
          joinedAtMs: now,
        },
      ],
    };

    const recomputed = recomputeSyncFields(withNewRider, snapshot, clock, {
      ...(joinAvail.plannedItinerary !== undefined
        ? { precomputedItinerary: joinAvail.plannedItinerary }
        : {}),
    });
    if ((session.status === "SYNC_OK" || session.status === "ADJUSTED") && !recomputed.itinerary) {
      res.status(409).json({
        error: "Joining from that station cannot connect with riders already on board.",
      });
      return;
    }
    const updated: SyncSession = {
      ...withNewRider,
      ...recomputed,
      consecutiveAutoMisses: 0,
      expiresAtMs: resolveSessionExpiresAtMs(now, sessionTtlMs, {
        riders: recomputed.riders,
        status: recomputed.status,
      }),
    };

    const saved = sessionStore.save(updated);
    sessionStore.setRiderToken(saved.code, riderId, riderToken);
    deps.onSessionPlanned?.(saved, snapshot, {
      event: "RIDER_JOINED",
      actorLabel: label,
      changeSummary: saved.lastChangeSummary ?? undefined,
    });

    res.json({
      session: saved,
      riderId,
      riderToken,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // GET /v1/sync/:code
  router.get("/sync/:code", (req, res) => {
    const now = nowMs();
    if (
      !enforceRateLimit(
        res,
        syncLookupIpLimiter,
        getClientIp(req),
        now,
        "Too many sync lookups. Wait a moment and try again.",
      )
    ) {
      return;
    }
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const snapshot = snapshotStore.get();
    const freshSession = deps.onEvaluateSession?.(code) ?? session;
    res.json({
      session: freshSession,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // PATCH /v1/sync/:code (Host-only room settings & lock)
  router.patch("/sync/:code", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = requireHost(res, session, req);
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

    const parsed = patchSyncSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const body = parsed.data;
    const nextDest =
      body.destination === undefined
        ? session.destination
        : body.destination === null
          ? undefined
          : body.destination.trim().toUpperCase();
    const nextNexus =
      body.nexusHint === undefined
        ? session.nexusHint
        : body.nexusHint === null
          ? undefined
          : body.nexusHint.trim().toUpperCase();
    const nextPadding = body.padding ?? session.padding;
    const nextPriority = body.priority ?? session.priority ?? "meet-asap";
    const nextLocked = body.isLocked ?? session.isLocked;
    const nexusChanged = nextNexus !== session.nexusHint;

    if (
      nexusChanged &&
      session.lastNexusChangeAtMs != null &&
      now - session.lastNexusChangeAtMs < NEXUS_CHANGE_COOLDOWN_MS
    ) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((session.lastNexusChangeAtMs + NEXUS_CHANGE_COOLDOWN_MS - now) / 1000),
      );
      res.status(429).json({
        error: `Meeting station can be changed again in ${retryAfterSec}s.`,
        retryAfterSec,
      });
      return;
    }

    if (
      !validateSyncStations(res, {
        origin: session.riders[0]!.origin,
        destination: nextDest,
        nexusHint: nextNexus,
      })
    ) {
      return;
    }

    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const transitChanged =
      nextDest !== session.destination ||
      nextNexus !== session.nexusHint ||
      nextPriority !== (session.priority ?? "meet-asap") ||
      body.padding !== undefined;

    let patchAvail: ReturnType<typeof guardSyncAvailability> = null;
    if (transitChanged) {
      const lockedRiders = buildAvailabilityRiders(session, snapshot, new Date(now));
      const leadLocked = lockedRiders[0]!;
      patchAvail = guardSyncAvailability(
        res,
        {
          origin: leadLocked.origin,
          destination: nextDest,
          nexusHint: nextNexus,
          priority: nextPriority,
          serviceDate: clock.serviceDate,
          timeSec: clock.timeSec,
          earliestDepartureSec: leadLocked.earliestDepartureSec,
          lockedTrip: leadLocked.lockedTrip,
          padding: nextPadding,
          existingRiders: lockedRiders.slice(1),
          candidateRiderId: leadLocked.id,
          candidateInsertIndex: 0,
          candidateExcludedTripIds: leadLocked.excludedTripIds,
          skipWarnings: true,
        },
        "Cannot apply that destination/meeting setting right now.",
      );
      if (!patchAvail) {
        return;
      }
    }

    const hostLabel = session.riders.find((r) => r.id === actorId)?.label ?? "Host";
    let changeSummary: string;
    if (body.isLocked !== undefined && !transitChanged) {
      changeSummary = nextLocked
        ? `${hostLabel} locked the sync room`
        : `${hostLabel} unlocked the sync room`;
    } else if (nextDest !== session.destination) {
      changeSummary = nextDest
        ? `${hostLabel} changed destination to ${stationLabel(nextDest)}`
        : `${hostLabel} cleared the shared destination`;
    } else if (nextNexus !== session.nexusHint) {
      changeSummary = nextNexus
        ? `${hostLabel} set meeting station to ${stationLabel(nextNexus)}`
        : `${hostLabel} cleared the fixed meeting station`;
    } else if (nextPriority !== (session.priority ?? "meet-asap")) {
      changeSummary = `${hostLabel} switched route mode to ${nextPriority === "fastest" ? "Fastest arrival" : "Meet ASAP"}`;
    } else if (body.padding !== undefined) {
      changeSummary = `${hostLabel} changed buffer to ${nextPadding.minMinutes}–${nextPadding.maxMinutes} min`;
    } else {
      changeSummary = `${hostLabel} updated room settings`;
    }

    const baseUpdated: SyncSession = {
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      destination: nextDest,
      nexusHint: nextNexus,
      priority: nextPriority,
      lastNexusChangeAtMs: nexusChanged ? now : session.lastNexusChangeAtMs,
      padding: nextPadding,
      isLocked: nextLocked,
      pendingRequests: nextDest !== session.destination ? [] : (session.pendingRequests ?? []),
      lastChangeSummary: changeSummary,
    };

    const recomputed = transitChanged
      ? recomputeSyncFields(baseUpdated, snapshot, clock, {
          ...(patchAvail?.plannedItinerary !== undefined
            ? { precomputedItinerary: patchAvail.plannedItinerary }
            : {}),
        })
      : null;
    if (
      recomputed &&
      (session.status === "SYNC_OK" || session.status === "ADJUSTED") &&
      !recomputed.itinerary
    ) {
      res.status(409).json({
        error: "Cannot apply that setting while keeping boarded riders in sync.",
      });
      return;
    }
    const updated: SyncSession = recomputed
      ? { ...baseUpdated, ...recomputed, consecutiveAutoMisses: 0 }
      : { ...baseUpdated, consecutiveAutoMisses: 0 };

    const saved = sessionStore.save(updated);
    const eventKind =
      body.isLocked !== undefined && !transitChanged ? "ROOM_LOCKED" : "SETTINGS_UPDATED";
    deps.onSessionPlanned?.(saved, snapshot, {
      event: eventKind,
      actorLabel: hostLabel,
      changeSummary,
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // DELETE /v1/sync/:code (Host-only end sync for everyone)
  router.delete("/sync/:code", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = requireHost(res, session, req);
    if (!actorId) return;

    const hostLabel = session.riders.find((r) => r.id === actorId)?.label ?? "Host";
    const summary = `${hostLabel} ended this sync`;
    const snapshot = snapshotStore.get();
    const endedSnapshot: SyncSession = {
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      lastChangeSummary: summary,
    };

    deps.onSessionPlanned?.(endedSnapshot, snapshot, {
      event: "ROOM_ENDED",
      actorLabel: hostLabel,
      changeSummary: summary,
    });
    deps.pushService?.removeSyncWatchersForCode(code);
    sessionStore.delete(code);

    res.json({ ok: true, code });
  });

  // POST /v1/sync/:code/host (Host-only manual host transfer)
  router.post("/sync/:code/host", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = requireHost(res, session, req);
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

    const parsed = transferHostSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const nextHost = session.riders.find((r) => r.id === parsed.data.nextHostRiderId);
    if (!nextHost) {
      res.status(404).json({ error: `Rider "${parsed.data.nextHostRiderId}" is not in this sync` });
      return;
    }

    const summary = `${nextHost.label} is now the host`;
    const saved = sessionStore.save({
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      hostRiderId: nextHost.id,
      pendingRequests: (session.pendingRequests ?? []).filter((r) => r.riderId !== nextHost.id),
      lastChangeSummary: summary,
    });
    const snapshot = snapshotStore.get();
    deps.onSessionPlanned?.(saved, snapshot, {
      event: "HOST_CHANGED",
      actorLabel: nextHost.label,
      changeSummary: summary,
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // PATCH /v1/sync/:code/riders/:riderId (Self-only rider station/name/time edit)
  router.patch("/sync/:code/riders/:riderId", (req, res) => {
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
    if (!requireSelf(res, session, targetRiderId, req)) return;
    if (
      !enforceRateLimit(
        res,
        syncMutationRiderLimiter,
        `${code}:${targetRiderId}`,
        now,
        "Too many room updates. Wait a moment and try again.",
      )
    ) {
      return;
    }

    const existingRider = session.riders.find((r) => r.id === targetRiderId);
    if (!existingRider) {
      res.status(404).json({ error: `Rider "${targetRiderId}" not found in sync` });
      return;
    }

    const parsed = patchRiderSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const activeWaitPlan = session.itinerary?.riders.find((rp) => rp.riderId === targetRiderId);
    const activeWaitLeg = activeWaitPlan?.legs[existingRider.activeLegIndex ?? 0];
    const requestedReadyMode = parsed.data.readyMode;

    const nextLabel = parsed.data.label ?? existingRider.label;
    let nextDepSec =
      parsed.data.earliestDepartureSec === undefined
        ? existingRider.earliestDepartureSec
        : parsed.data.earliestDepartureSec === null
          ? undefined
          : parsed.data.earliestDepartureSec;
    let nextSkippedTripId =
      parsed.data.earliestDepartureSec === null ? null : existingRider.skippedTripId;
    let nextSkippedOriginStationId =
      parsed.data.earliestDepartureSec === null ? null : existingRider.skippedOriginStationId;
    let nextSkippedDepartureSec =
      parsed.data.earliestDepartureSec === null ? null : existingRider.skippedDepartureSec;
    let nextLastReadyToggleAtMs = existingRider.lastReadyToggleAtMs;
    let nextOrigin =
      parsed.data.origin?.trim().toUpperCase() ??
      ((existingRider.activeLegIndex ?? 0) > 0 &&
      nextDepSec !== existingRider.earliestDepartureSec &&
      activeWaitLeg
        ? activeWaitLeg.originStationId
        : existingRider.origin);

    if (requestedReadyMode !== undefined) {
      const p = existingRider.progress ?? "WAITING";
      if (p !== "WAITING" && p !== "BOARDING_PROMPT") {
        res.status(409).json({
          error: "Train readiness can only be switched before boarding.",
        });
        return;
      }

      if (requestedReadyMode === "CATCH_NEXT") {
        if (existingRider.skippedTripId) {
          res.json({
            session,
            snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
          });
          return;
        }
        if (!activeWaitLeg) {
          res.status(409).json({ error: "No active train to skip right now." });
          return;
        }
        if (
          p === "BOARDING_PROMPT" ||
          activeWaitLeg.departureSec - clock.timeSec <= BOARDING_LEAD_SEC
        ) {
          res.status(409).json({
            error: "Train departs within 10 minutes — tap Boarded or Missed.",
          });
          return;
        }
      } else if (!existingRider.skippedTripId && existingRider.earliestDepartureSec === undefined) {
        res.json({
          session,
          snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
        });
        return;
      }

      const blockedBySelf =
        existingRider.lastReadyToggleAtMs != null &&
        now - existingRider.lastReadyToggleAtMs < READY_TOGGLE_COOLDOWN_MS;
      const otherCooldownAtMs =
        requestedReadyMode === "CATCH_NEXT"
          ? session.riders.reduce<number | null>((latest, r) => {
              if (
                r.id !== existingRider.id &&
                r.lastReadyToggleAtMs != null &&
                now - r.lastReadyToggleAtMs < READY_TOGGLE_COOLDOWN_MS
              ) {
                return latest === null || r.lastReadyToggleAtMs > latest
                  ? r.lastReadyToggleAtMs
                  : latest;
              }
              return latest;
            }, null)
          : null;
      const cooldownAtMs = blockedBySelf ? existingRider.lastReadyToggleAtMs! : otherCooldownAtMs;
      if (cooldownAtMs != null) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((READY_TOGGLE_COOLDOWN_MS - (now - cooldownAtMs)) / 1000),
        );
        res.setHeader("Retry-After", String(retryAfterSec));
        res.status(429).json({
          error: blockedBySelf
            ? `Wait ${retryAfterSec}s before switching again.`
            : `Wait ${retryAfterSec}s — another rider just switched trains.`,
          retryAfterSec,
        });
        return;
      }

      if (requestedReadyMode === "CATCH_NEXT" && activeWaitLeg) {
        nextDepSec = activeWaitLeg.departureSec + 1;
        nextSkippedTripId = activeWaitLeg.tripId;
        nextSkippedOriginStationId = activeWaitLeg.originStationId;
        nextSkippedDepartureSec = activeWaitLeg.departureSec;
        nextLastReadyToggleAtMs = now;
        if ((existingRider.activeLegIndex ?? 0) > 0 && !parsed.data.origin) {
          nextOrigin = activeWaitLeg.originStationId;
        }
      } else {
        nextDepSec = undefined;
        nextSkippedTripId = null;
        nextSkippedOriginStationId = null;
        nextSkippedDepartureSec = null;
        nextLastReadyToggleAtMs = now;
        if ((existingRider.activeLegIndex ?? 0) > 0 && activeWaitLeg && !parsed.data.origin) {
          nextOrigin = activeWaitLeg.originStationId;
        }
      }
    }

    const explicitOriginChange = Boolean(parsed.data.origin) && nextOrigin !== existingRider.origin;
    if (!validateSyncStations(res, { origin: nextOrigin })) {
      return;
    }
    if (explicitOriginChange && session.destination && nextOrigin === session.destination) {
      res.status(400).json({ error: "Pick two different stations.", code: "SAME_STATIONS" });
      return;
    }

    const transitChanged =
      nextOrigin !== existingRider.origin ||
      nextDepSec !== existingRider.earliestDepartureSec ||
      requestedReadyMode !== undefined;

    let riderAvail: ReturnType<typeof guardSyncAvailability> = null;
    if (transitChanged) {
      const otherLocked = buildLockedTripsForRiders(
        staticData,
        snapshot.overlay,
        withLockOrigins(
          session.riders.filter((r) => r.id !== targetRiderId),
          session.itinerary,
          session.destination,
        ),
        new Date(now),
      );
      const targetIdx = session.riders.findIndex((r) => r.id === targetRiderId);
      riderAvail = guardSyncAvailability(
        res,
        {
          origin: nextOrigin,
          destination: session.destination,
          nexusHint: session.nexusHint,
          priority: session.priority,
          serviceDate: clock.serviceDate,
          timeSec: clock.timeSec,
          earliestDepartureSec: nextDepSec,
          padding: session.padding,
          existingRiders: otherLocked,
          candidateRiderId: targetRiderId,
          candidateInsertIndex: targetIdx >= 0 ? targetIdx : undefined,
          candidateExcludedTripIds:
            !explicitOriginChange && nextSkippedTripId ? [nextSkippedTripId] : undefined,
          skipWarnings: true,
        },
        "No service available for your updated station or departure time.",
      );
      if (!riderAvail) {
        return;
      }
    }

    const carChanged = parsed.data.carPosition !== undefined;
    if (carChanged && parsed.data.carPosition !== null) {
      const canSetCar =
        !explicitOriginChange &&
        Boolean(existingRider.boardedTripId) &&
        (existingRider.progress === "BOARDED" || existingRider.progress === "ARRIVAL_PROMPT");
      if (!canSetCar) {
        res.status(409).json({ error: "Board your train before picking a train car." });
        return;
      }
    }
    const nextCar = explicitOriginChange
      ? null
      : parsed.data.carPosition !== undefined
        ? parsed.data.carPosition
        : existingRider.carPosition;

    const summary = explicitOriginChange
      ? `${nextLabel} changed starting station to ${stationLabel(nextOrigin)}`
      : requestedReadyMode === "CATCH_NEXT"
        ? `${nextLabel} is catching the next train`
        : requestedReadyMode === "ON_TIME"
          ? `${nextLabel} is back on time`
          : nextDepSec !== existingRider.earliestDepartureSec
            ? `${nextLabel} updated departure readiness`
            : !transitChanged && nextLabel === existingRider.label && carChanged
              ? nextCar
                ? `${nextLabel} is in ${formatCarPosition(nextCar)}`
                : `${nextLabel} cleared train car`
              : nextLabel !== existingRider.label
                ? `${nextLabel} updated their name`
                : `${nextLabel} is ready now`;

    const updatedRiders = session.riders.map((r) =>
      r.id === targetRiderId
        ? {
            ...r,
            origin: nextOrigin,
            label: nextLabel,
            earliestDepartureSec: nextDepSec,
            skippedTripId: explicitOriginChange ? null : nextSkippedTripId,
            skippedOriginStationId: explicitOriginChange ? null : nextSkippedOriginStationId,
            skippedDepartureSec: explicitOriginChange ? null : nextSkippedDepartureSec,
            lastReadyToggleAtMs: nextLastReadyToggleAtMs,
            ...(carChanged || explicitOriginChange ? { carPosition: nextCar } : {}),
            ...(explicitOriginChange
              ? {
                  initialOrigin: nextOrigin,
                  activeLegIndex: 0,
                  progress: "WAITING" as const,
                  boardedTripId: null,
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
                  lastNudgedAtMs: null,
                }
              : {}),
          }
        : r,
    );

    const baseUpdated: SyncSession = {
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      riders: updatedRiders,
      lastChangeSummary: summary,
    };

    const recomputed = transitChanged
      ? recomputeSyncFields(baseUpdated, snapshot, clock, {
          ...(riderAvail?.plannedItinerary !== undefined
            ? { precomputedItinerary: riderAvail.plannedItinerary }
            : {}),
        })
      : null;
    const breaksBoardedPartner =
      transitChanged &&
      session.riders.length >= 2 &&
      session.riders.some((prevR) => {
        if (
          prevR.id === targetRiderId ||
          (prevR.progress !== "BOARDED" && prevR.progress !== "ARRIVAL_PROMPT") ||
          !prevR.boardedTripId
        ) {
          return false;
        }
        if (!recomputed?.itinerary) return true;
        const prevPlan = session.itinerary?.riders.find((rp) => rp.riderId === prevR.id);
        const prevLeg = prevPlan?.legs[prevR.activeLegIndex ?? 0];
        const nextR = recomputed.riders.find((r) => r.id === prevR.id);
        const nextPlan = recomputed.itinerary.riders.find((rp) => rp.riderId === prevR.id);
        const nextLeg = nextPlan?.legs[nextR?.activeLegIndex ?? 0];
        return (
          !nextR ||
          (nextR.progress !== "BOARDED" && nextR.progress !== "ARRIVAL_PROMPT") ||
          nextR.boardedTripId !== prevR.boardedTripId ||
          (prevLeg !== undefined &&
            nextLeg?.destinationStationId !== prevLeg.destinationStationId) ||
          (prevPlan !== undefined &&
            nextPlan !== undefined &&
            nextPlan.legs.length > prevPlan.legs.length)
        );
      });
    if (breaksBoardedPartner) {
      res.status(409).json({
        error: "Cannot update station or timing while keeping boarded riders on their train.",
      });
      return;
    }
    if (
      (requestedReadyMode === "CATCH_NEXT" ||
        ((session.status === "SYNC_OK" || session.status === "ADJUSTED") && transitChanged)) &&
      session.riders.length >= 2 &&
      !recomputed?.itinerary
    ) {
      res.status(409).json({ error: "No later train connects with the group right now." });
      return;
    }
    const updated: SyncSession = recomputed
      ? { ...baseUpdated, ...recomputed, consecutiveAutoMisses: 0 }
      : { ...baseUpdated, consecutiveAutoMisses: 0 };

    const saved = sessionStore.save(updated);
    const carOnlyUpdate = !transitChanged && nextLabel === existingRider.label && carChanged;
    deps.onSessionPlanned?.(saved, snapshot, {
      event: carOnlyUpdate ? "RIDER_PROGRESS" : "SETTINGS_UPDATED",
      actorLabel: nextLabel,
      changeSummary: summary,
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // DELETE /v1/sync/:code/riders/:riderId (Self leave or Host kick)
  router.delete("/sync/:code/riders/:riderId", (req, res) => {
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
    const actorId = requireSelfOrHost(res, session, targetRiderId, req);
    if (!actorId) return;

    const targetRider = session.riders.find((r) => r.id === targetRiderId);
    if (!targetRider) {
      res.status(404).json({ error: `Rider "${targetRiderId}" not found in sync` });
      return;
    }

    const isKick = actorId === session.hostRiderId && actorId !== targetRiderId;
    const actorLabel = session.riders.find((r) => r.id === actorId)?.label ?? "Host";
    const remaining = session.riders.filter((r) => r.id !== targetRiderId);
    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);

    sessionStore.deleteRiderToken(code, targetRiderId);

    if (remaining.length === 0) {
      const summary = `${targetRider.label} left — sync closed`;
      deps.onSessionPlanned?.(
        {
          ...session,
          updatedAtMs: now,
          revision: (session.revision ?? 1) + 1,
          riders: [],
          lastChangeSummary: summary,
        },
        snapshot,
        {
          event: "ROOM_ENDED",
          actorLabel: targetRider.label,
          changeSummary: summary,
        },
      );
      deps.pushService?.removeSyncWatchersForCode(code);
      sessionStore.delete(code);
      res.json({ ok: true, deletedRoom: true, session: null });
      return;
    }

    const hostChanged = targetRiderId === session.hostRiderId;
    const nextHostRiderId = hostChanged ? remaining[0]!.id : session.hostRiderId;
    const nextHostLabel = remaining.find((r) => r.id === nextHostRiderId)?.label ?? "Rider";
    const summary = isKick
      ? `${targetRider.label} was removed by ${actorLabel}`
      : hostChanged
        ? `${targetRider.label} left · ${nextHostLabel} is now the host`
        : `${targetRider.label} left the sync`;

    const baseUpdated: SyncSession = {
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      hostRiderId: nextHostRiderId,
      riders: remaining,
      pendingRequests: (session.pendingRequests ?? []).filter(
        (r) => r.riderId !== targetRiderId && r.riderId !== nextHostRiderId,
      ),
      lastChangeSummary: summary,
    };

    const recomputedLeave = recomputeSyncFields(baseUpdated, snapshot, clock);
    const updated: SyncSession = {
      ...baseUpdated,
      ...recomputedLeave,
      consecutiveAutoMisses: 0,
      ...(remaining.length < 2
        ? {
            expiresAtMs: resolveSessionExpiresAtMs(now, sessionTtlMs, {
              riders: remaining,
              status: recomputedLeave.status,
              expiresAtMs: session.expiresAtMs,
            }),
          }
        : {}),
    };

    const saved = sessionStore.save(updated);
    deps.onSessionPlanned?.(saved, snapshot, {
      event: isKick ? "RIDER_KICKED" : "RIDER_LEFT",
      ...(isKick ? { kickedRiderId: targetRiderId, kickedByLabel: actorLabel } : {}),
      actorLabel,
      changeSummary: summary,
    });
    deps.pushService?.removeSyncWatchersForRider(code, targetRiderId);

    res.json({
      ok: true,
      deletedRoom: false,
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // POST /v1/sync/:code/requests (Non-host rider suggests destination change)
  router.post("/sync/:code/requests", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = authenticateRider(res, code, req);
    if (!actorId) return;
    if (actorId === session.hostRiderId) {
      res.status(400).json({ error: "Host can update the destination directly" });
      return;
    }
    if (
      !enforceRateLimit(
        res,
        syncRequestRiderLimiter,
        `${code}:${actorId}`,
        now,
        "Too many destination suggestions. Wait a moment before suggesting again.",
      )
    ) {
      return;
    }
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

    const parsed = createRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const rider = session.riders.find((r) => r.id === actorId);
    if (!rider) {
      res.status(404).json({ error: "Rider not found in sync" });
      return;
    }

    const nextDest =
      parsed.data.destination === null ? undefined : parsed.data.destination.trim().toUpperCase();
    if (nextDest && !validateSyncStations(res, { origin: rider.origin, destination: nextDest })) {
      return;
    }

    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const lockedRiders = buildAvailabilityRiders(session, snapshot, new Date(now));
    const leadLocked = lockedRiders[0]!;
    const reqAvail = guardSyncAvailability(
      res,
      {
        origin: leadLocked.origin,
        destination: nextDest,
        nexusHint: session.nexusHint,
        priority: session.priority,
        serviceDate: clock.serviceDate,
        timeSec: clock.timeSec,
        earliestDepartureSec: leadLocked.earliestDepartureSec,
        lockedTrip: leadLocked.lockedTrip,
        padding: session.padding,
        existingRiders: lockedRiders.slice(1),
        candidateRiderId: leadLocked.id,
        candidateInsertIndex: 0,
        candidateExcludedTripIds: leadLocked.excludedTripIds,
        skipWarnings: true,
      },
      "Suggested destination has no active route right now.",
    );
    if (!reqAvail) {
      return;
    }

    const dryRun = session.riders.length >= 2 ? (reqAvail.plannedItinerary ?? null) : null;
    const { compatible, impactSummary } = describeImpactPreview(session.itinerary, dryRun);

    const requestObj: SyncDestinationRequest = {
      id: `req-${randomUUID().slice(0, 8)}`,
      riderId: rider.id,
      riderLabel: rider.label,
      destination: nextDest ?? null,
      createdAtMs: now,
      impactSummary,
      compatible,
    };

    const destLabel = nextDest ? stationLabel(nextDest) : "no fixed destination";
    const summary = `${rider.label} suggested changing destination to ${destLabel} · ${impactSummary}`;
    const remainingReqs = (session.pendingRequests ?? []).filter((r) => r.riderId !== rider.id);

    const saved = sessionStore.save({
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      pendingRequests: [...remainingReqs, requestObj],
      lastChangeSummary: summary,
    });

    deps.onSessionPlanned?.(saved, snapshot, {
      event: "CHANGE_REQUESTED",
      actorLabel: rider.label,
      changeSummary: summary,
    });

    res.status(201).json({
      request: requestObj,
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // POST /v1/sync/:code/requests/:requestId/resolve (Host approve/decline)
  router.post("/sync/:code/requests/:requestId/resolve", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const requestId = String(req.params.requestId ?? "").trim();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = requireHost(res, session, req);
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

    const parsed = resolveRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const target = (session.pendingRequests ?? []).find((r) => r.id === requestId);
    if (!target) {
      res.status(404).json({ error: `Change request "${requestId}" not found` });
      return;
    }
    if (target.riderId === actorId) {
      res.status(400).json({ error: "You cannot resolve your own destination suggestion." });
      return;
    }

    const hostLabel = session.riders.find((r) => r.id === actorId)?.label ?? "Host";
    const snapshot = snapshotStore.get();
    const clock = resolveClockInput(now);
    const remainingReqs = (session.pendingRequests ?? []).filter((r) => r.id !== requestId);

    let updated: SyncSession;
    let summary: string;
    if (parsed.data.decision === "APPROVE") {
      const nextDest = target.destination ?? undefined;
      summary = nextDest
        ? `${hostLabel} approved ${target.riderLabel}'s change to ${stationLabel(nextDest)}`
        : `${hostLabel} approved clearing destination`;
      const baseUpdated: SyncSession = {
        ...session,
        updatedAtMs: now,
        revision: (session.revision ?? 1) + 1,
        destination: nextDest,
        pendingRequests: [],
        lastChangeSummary: summary,
      };
      const recomputed = recomputeSyncFields(baseUpdated, snapshot, clock);
      if (
        (session.status === "SYNC_OK" || session.status === "ADJUSTED") &&
        !recomputed.itinerary
      ) {
        res.status(409).json({
          error: "That destination change no longer connects with riders already on board.",
        });
        return;
      }
      updated = {
        ...baseUpdated,
        ...recomputed,
      };
    } else {
      summary = `${hostLabel} declined ${target.riderLabel}'s destination request`;
      updated = {
        ...session,
        updatedAtMs: now,
        revision: (session.revision ?? 1) + 1,
        pendingRequests: remainingReqs,
        lastChangeSummary: summary,
      };
    }

    const saved = sessionStore.save(updated);
    deps.onSessionPlanned?.(saved, snapshot, {
      event: "CHANGE_REQUEST_RESOLVED",
      actorLabel: hostLabel,
      changeSummary: summary,
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // DELETE /v1/sync/:code/requests/:requestId (Self-only cancel own pending request)
  router.delete("/sync/:code/requests/:requestId", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const requestId = String(req.params.requestId ?? "").trim();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = authenticateRider(res, code, req);
    if (!actorId) return;

    const target = (session.pendingRequests ?? []).find((r) => r.id === requestId);
    if (!target) {
      res.status(404).json({ error: `Change request "${requestId}" not found` });
      return;
    }
    if (actorId !== target.riderId) {
      res.status(403).json({ error: "You can only cancel your own destination suggestion" });
      return;
    }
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

    const summary = `${target.riderLabel} canceled their destination suggestion`;
    const saved = sessionStore.save({
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      pendingRequests: (session.pendingRequests ?? []).filter((r) => r.id !== requestId),
      lastChangeSummary: summary,
    });
    const snapshot = snapshotStore.get();
    deps.onSessionPlanned?.(saved, snapshot, {
      event: "CHANGE_REQUEST_RESOLVED",
      actorLabel: target.riderLabel,
      changeSummary: summary,
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // POST /v1/sync/:code/riders/:targetRiderId/nudge (Host-only nudge for BOARDING_PROMPT / ASSUMED_MISSED)
  router.post("/sync/:code/riders/:targetRiderId/nudge", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const targetRiderId = String(req.params.targetRiderId ?? "").trim();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const hostId = requireHost(res, session, req);
    if (!hostId) return;

    if (targetRiderId === hostId) {
      res.status(400).json({ error: "Host cannot nudge themselves." });
      return;
    }
    const target = session.riders.find((r) => r.id === targetRiderId);
    if (!target) {
      res.status(404).json({ error: `Rider "${targetRiderId}" not found in sync` });
      return;
    }
    if (target.progress !== "BOARDING_PROMPT" && target.progress !== "ASSUMED_MISSED") {
      res.status(409).json({
        error: "You can only nudge a rider when their train is boarding or they missed a check-in.",
      });
      return;
    }
    if (target.lastNudgedAtMs != null && now - target.lastNudgedAtMs < 120_000) {
      const retryAfterSec = Math.ceil((120_000 - (now - target.lastNudgedAtMs)) / 1000);
      res.status(429).json({
        error: "Wait a couple of minutes before nudging this rider again.",
        retryAfterSec,
      });
      return;
    }

    const hostLabel = session.riders.find((r) => r.id === hostId)?.label ?? "Host";
    const summary = `${hostLabel} nudged ${target.label}`;
    const saved = sessionStore.save({
      ...session,
      updatedAtMs: now,
      revision: (session.revision ?? 1) + 1,
      riders: session.riders.map((r) =>
        r.id === targetRiderId ? { ...r, lastNudgedAtMs: now } : r,
      ),
      lastChangeSummary: summary,
    });
    const snapshot = snapshotStore.get();
    deps.onSessionPlanned?.(saved, snapshot, {
      event: "RIDER_PROGRESS",
      actorLabel: hostLabel,
      nudgedRiderId: targetRiderId,
      nudgedByLabel: hostLabel,
      pushSubKind: "NUDGE",
      changeSummary: summary,
    });

    res.json({
      session: saved,
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // POST /v1/sync/:code/plan
  router.post("/sync/:code/plan", (req, res) => {
    const now = nowMs();
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const session = sessionStore.get(code, now);
    if (!session) {
      res.status(404).json({ error: `Sync session "${code}" not found or expired` });
      return;
    }
    const actorId = authenticateRider(res, code, req);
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

    const parsed = planSyncBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    if (session.riders.length < 2) {
      res.status(400).json({ error: "At least 2 riders must join before planning sync" });
      return;
    }

    const body = parsed.data ?? {};
    const overridesRoomSettings =
      body.destination !== undefined ||
      body.nexusHint !== undefined ||
      body.priority !== undefined ||
      body.padding !== undefined ||
      body.serviceDate !== undefined ||
      body.timeSec !== undefined ||
      body.maxTransfersPerRider !== undefined ||
      body.searchWindowSec !== undefined ||
      body.includeBus !== undefined;
    if (overridesRoomSettings && actorId !== session.hostRiderId) {
      res.status(403).json({ error: "Only the host can change room plan settings" });
      return;
    }
    const destination =
      body.destination !== undefined ? body.destination.trim().toUpperCase() : session.destination;
    const nexusHint =
      body.nexusHint !== undefined ? body.nexusHint.trim().toUpperCase() : session.nexusHint;
    const priority = body.priority ?? session.priority;
    const padding = body.padding ?? session.padding;

    const clock = resolveClockInput(now, body.serviceDate, body.timeSec);
    const snapshot = snapshotStore.get();

    try {
      const nextRiders =
        session.status === "PAUSED"
          ? session.riders.map((r) =>
              r.progress === "BOARDED" ||
              r.progress === "ARRIVAL_PROMPT" ||
              r.progress === "ARRIVED"
                ? r
                : {
                    ...r,
                    progress: "WAITING" as const,
                    assumedMissedAtMs: null,
                    assumedMissedTripId: null,
                    ...(r.earliestDepartureSec !== undefined &&
                    r.earliestDepartureSec < clock.timeSec
                      ? { earliestDepartureSec: undefined }
                      : {}),
                  },
            )
          : session.riders;
      const baseUpdated: SyncSession = {
        ...session,
        updatedAtMs: now,
        revision: (session.revision ?? 1) + 1,
        riders: nextRiders,
        destination,
        nexusHint,
        priority,
        padding,
        consecutiveAutoMisses: 0,
        lastChangeSummary: overridesRoomSettings
          ? "Plan updated"
          : session.status === "PAUSED"
            ? "Sync resumed"
            : null,
      };
      const updated: SyncSession = {
        ...baseUpdated,
        ...recomputeSyncFields(baseUpdated, snapshot, clock, {
          maxTransfersPerRider: body.maxTransfersPerRider,
          searchWindowSec: body.searchWindowSec,
          fareCategory: body.fareCategory,
          includeBus: body.includeBus,
        }),
      };
      const saved = sessionStore.save(updated);
      deps.onSessionPlanned?.(saved, snapshot, { event: "PLANNED" });

      res.json({
        session: saved,
        itinerary: saved.itinerary,
        snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid sync plan request",
      });
    }
  });

  return router;
}
