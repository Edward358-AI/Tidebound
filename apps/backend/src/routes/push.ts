import { Router } from "express";

import { PushCapacityError, PushRateLimitError } from "../push/push-service";
import { getClientIp } from "../rate-limit";
import type { V1Context } from "./v1-context";
import {
  pushAlarmBodySchema,
  pushAlarmDeleteBodySchema,
  pushSyncBodySchema,
  pushSyncDeleteBodySchema,
  pushTestBodySchema,
  sendValidationError,
} from "./v1-schemas";

export function createPushRouter(ctx: V1Context): Router {
  const router = Router();
  const {
    deps,
    sessionStore,
    nowMs,
    index,
    pushIpLimiter,
    enforceRateLimit,
    readRiderToken,
  } = ctx;

  // GET /v1/push/config
  router.get("/push/config", (_req, res) => {
    res.set("Cache-Control", "no-store");
    const pushService = deps.pushService;
    res.json({
      enabled: pushService?.isEnabled() ?? false,
      publicKey: pushService?.getPublicKey() ?? null,
    });
  });

  // POST /v1/push/alarms
  router.post("/push/alarms", (req, res) => {
    const pushService = deps.pushService;
    if (!pushService || !pushService.isEnabled()) {
      res.status(503).json({ error: "Background push notifications are unavailable." });
      return;
    }
    if (
      !enforceRateLimit(
        res,
        pushIpLimiter,
        getClientIp(req),
        nowMs(),
        "Too many push requests. Wait a moment and try again.",
      )
    ) {
      return;
    }
    const parsed = pushAlarmBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const stationId = parsed.data.stationId.toUpperCase();
    if (!index.stationById.has(stationId)) {
      res.status(400).json({ error: `Unknown station "${stationId}"` });
      return;
    }

    try {
      const registered = pushService.registerAlarm({
        subscription: parsed.data.subscription,
        tripId: parsed.data.tripId,
        stationId,
        kind: parsed.data.kind,
        leadMinutes: parsed.data.leadMinutes,
        platformCode: parsed.data.platformCode,
        returnPath: parsed.data.returnPath,
        lineId: parsed.data.lineId,
        headsign: parsed.data.headsign,
        serviceDate: parsed.data.serviceDate,
        arrivalSec: parsed.data.arrivalSec,
      });
      res.status(201).json(registered);
    } catch (err) {
      if (err instanceof PushCapacityError) {
        res.status(503).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // DELETE /v1/push/alarms/:id
  router.delete("/push/alarms/:id", (req, res) => {
    const id = String(req.params.id ?? "").trim();
    const removed = deps.pushService?.removeAlarmById(id) ?? false;
    res.json({ removed });
  });

  // DELETE /v1/push/alarms
  router.delete("/push/alarms", (req, res) => {
    const parsed = pushAlarmDeleteBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const removed =
      deps.pushService?.removeAlarmByTrip(
        parsed.data.endpoint,
        parsed.data.tripId,
        parsed.data.kind,
      ) ?? false;
    res.json({ removed });
  });

  // POST /v1/push/sync/:code
  router.post("/push/sync/:code", (req, res) => {
    const pushService = deps.pushService;
    if (!pushService || !pushService.isEnabled()) {
      res.status(503).json({ error: "Background push notifications are unavailable." });
      return;
    }
    const now = nowMs();
    if (
      !enforceRateLimit(
        res,
        pushIpLimiter,
        getClientIp(req),
        now,
        "Too many push requests. Wait a moment and try again.",
      )
    ) {
      return;
    }
    const parsed = pushSyncBodySchema.safeParse(req.body);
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

    const token = readRiderToken(req);
    let verifiedRiderId: string | undefined;
    if (token) {
      const authedRiderId = sessionStore.getRiderIdByToken(code, token);
      if (!authedRiderId) {
        res.status(403).json({ error: "Invalid rider token for this sync room" });
        return;
      }
      verifiedRiderId = authedRiderId;
    }

    try {
      pushService.registerSyncWatcher({
        code,
        riderId: verifiedRiderId,
        subscription: parsed.data.subscription,
        syncCategories: parsed.data.syncCategories,
        expiresAtMs: session.expiresAtMs,
      });
      res.status(201).json({ code, expiresAtMs: session.expiresAtMs });
    } catch (err) {
      if (err instanceof PushCapacityError) {
        res.status(503).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  // DELETE /v1/push/sync/:code
  router.delete("/push/sync/:code", (req, res) => {
    const parsed = pushSyncDeleteBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const code = String(req.params.code ?? "")
      .trim()
      .toUpperCase();
    const removed = deps.pushService?.removeSyncWatcher(code, parsed.data.endpoint) ?? false;
    res.json({ removed });
  });

  // POST /v1/push/test
  router.post("/push/test", async (req, res) => {
    const pushService = deps.pushService;
    if (!pushService || !pushService.isEnabled()) {
      res.status(503).json({ error: "Background push notifications are unavailable." });
      return;
    }
    if (
      !enforceRateLimit(
        res,
        pushIpLimiter,
        getClientIp(req),
        nowMs(),
        "Too many push requests. Wait a moment and try again.",
      )
    ) {
      return;
    }
    const parsed = pushTestBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    try {
      await pushService.sendTestPush(parsed.data.subscription);
      res.json({ sent: true });
    } catch (err) {
      if (err instanceof PushRateLimitError) {
        res.status(429).json({ error: err.message });
        return;
      }
      const status =
        err && typeof err === "object" ? (err as { statusCode?: unknown }).statusCode : undefined;
      if (status === 404 || status === 410) {
        res.status(410).json({ error: "Push subscription expired. Re-enable notifications." });
        return;
      }
      res.status(502).json({
        error: "Could not deliver test notification.",
      });
    }
  });

  return router;
}
