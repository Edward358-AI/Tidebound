import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  DEFAULT_SYNC_PADDING,
  serviceClockToEpochSec,
  type SyncItinerary,
} from "@tidebound/bart-math";
import express from "express";
import { io as createClient, type Socket } from "socket.io-client";
import { describe, expect, it } from "vitest";

import { WebPushService, type PushNotificationPayload } from "./push/push-service";
import { attachRealtime } from "./realtime/socket";
import { createV1Router } from "./routes/v1";
import { getStaticData } from "./static-data";
import { InMemorySessionStore } from "./stores/session-store";
import { InMemorySnapshotStore } from "./stores/snapshot-store";
import type { RealtimeSnapshot, SyncSession } from "./stores/types";
import { findActiveTripOnCorridor, findActiveWeekday } from "./test-helpers";

function waitForConnect(socket: Socket, timeoutMs = 4_000): Promise<void> {
  if (socket.connected) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Socket connect timeout")), timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForEvent<T>(socket: Socket, event: string, timeoutMs = 4_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for "${event}"`));
    }, timeoutMs);
    const handler = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

async function createAuditHarness(initialMs: number) {
  const staticData = getStaticData();
  let currentMs = initialMs;
  const snapshotStore = new InMemorySnapshotStore();
  const sessionStore = new InMemorySessionStore({ nowMs: () => currentMs });
  const sentPushes: Array<{ endpoint: string; payload: PushNotificationPayload }> = [];

  const pushService = new WebPushService({
    staticData,
    snapshotStore,
    nowMs: () => currentMs,
    enabled: true,
    sendFn: async (sub, rawPayload) => {
      sentPushes.push({
        endpoint: sub.endpoint,
        payload: JSON.parse(rawPayload) as PushNotificationPayload,
      });
    },
  });

  const app = express();
  app.use(express.json());
  const broadcastRef: {
    fn?: (s: SyncSession, snap: RealtimeSnapshot, meta?: Record<string, unknown>) => void;
  } = {};
  const evaluateSessionRef: { fn?: (code: string) => SyncSession | null } = {};

  app.use(
    "/v1",
    createV1Router({
      staticData,
      snapshotStore,
      sessionStore,
      pushService,
      sessionTtlMs: 14_400_000,
      nowMs: () => currentMs,
      onSessionPlanned: (s, snap, meta) =>
        broadcastRef.fn?.(s, snap, meta as Record<string, unknown> | undefined),
      onEvaluateSession: (code) => evaluateSessionRef.fn?.(code) ?? null,
    }),
  );

  const httpServer = createServer(app);
  const realtime = attachRealtime(httpServer, {
    staticData,
    snapshotStore,
    sessionStore,
    sessionTtlMs: 14_400_000,
    corsOrigin: true,
    nowMs: () => currentMs,
    progressIntervalMs: 600_000,
    syncWatcherCount: (code) => pushService.syncWatcherCount(code),
    onSyncEvent: (evt) => {
      void pushService.notifySyncEvent(evt);
    },
  });
  broadcastRef.fn = realtime.broadcastPlanned;
  evaluateSessionRef.fn = realtime.evaluateSessionNow;

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const sockets: Socket[] = [];

  async function reqJson<T>(method: string, path: string, body?: unknown, token?: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { "x-rider-token": token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }

  return {
    staticData,
    snapshotStore,
    sessionStore,
    pushService,
    sentPushes,
    realtime,
    baseUrl,
    getNow: () => currentMs,
    setNow: (ms: number) => {
      currentMs = ms;
    },
    advanceMs: (delta: number) => {
      currentMs += delta;
    },
    pushOverlay: (
      version: number,
      trips: RealtimeSnapshot["overlay"]["trips"],
      etdByStation: RealtimeSnapshot["etdByStation"] = {},
    ) => {
      snapshotStore.update((cur) => ({
        ...cur,
        version,
        updatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        alertsUpdatedAtMs: currentMs,
        overlay: { updatedAtMs: currentMs, trips },
        etdByStation,
      }));
    },
    createRoom: (origin: string, destination = "EMBR", label = "Host") =>
      reqJson<{ session: SyncSession; riderId: string; riderToken: string }>("POST", "/v1/sync", {
        origin,
        destination,
        label,
      }),
    joinRoom: (code: string, origin: string, label = "Guest") =>
      reqJson<{ session: SyncSession; riderId: string; riderToken: string }>(
        "POST",
        `/v1/sync/${code}/join`,
        { origin, label },
      ),
    getRoom: (code: string) => reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`),
    patchRider: (code: string, riderId: string, body: Record<string, unknown>, token: string) =>
      reqJson<{ session: SyncSession; error?: string }>(
        "PATCH",
        `/v1/sync/${code}/riders/${riderId}`,
        body,
        token,
      ),
    progress: (code: string, riderId: string, body: Record<string, unknown>, token: string) =>
      reqJson<{ session: SyncSession; error?: string }>(
        "POST",
        `/v1/sync/${code}/riders/${riderId}/progress`,
        body,
        token,
      ),
    reqJson,
    connectSocket: async (code: string) => {
      const client = createClient(baseUrl, { transports: ["websocket"] });
      sockets.push(client);
      await waitForConnect(client);
      const stateP = waitForEvent<{ session: SyncSession }>(client, "sync:state");
      client.emit("sync:subscribe", { code });
      await stateP;
      return client;
    },
    dispose: async () => {
      for (const s of sockets) s.disconnect();
      await realtime.dispose();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

describe("SYNC_AUDIT regressions (backend)", () => {
  const staticData = getStaticData();
  const serviceDate = findActiveWeekday(staticData);
  const nowSec = 8 * 3600 + 30 * 60;
  const baseEpochMs = serviceClockToEpochSec({ serviceDate, timeSec: nowSec }) * 1000;

  // SYNC_AUDIT #2
  it("#2 commits ASSUMED_MISSED to standbyItinerary even when a live 10s poll tick fires", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const r2 = (await h.joinRoom(r1.session.code, "19TH", "Bob")).data;
      const code = r1.session.code;
      const r2Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r2.riderId)!.legs[0]!;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);

      // Put Bob past +2m departure into ASSUMED_MISSED
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: r2Leg0.departureSec + 130 }) * 1000);
      h.realtime.evaluateNow();
      const mid = (await h.getRoom(code)).data.session;
      expect(mid.riders.find((r) => r.id === r2.riderId)?.progress).toBe("ASSUMED_MISSED");
      expect(mid.standbyItinerary).toBeTruthy();

      // Advance past 75s grace, and fire a live snapshot poll tick (SYNC_OK branch)
      h.advanceMs(80_000);
      h.pushOverlay(1, {});

      const after = (await h.getRoom(code)).data.session;
      const newR2TripId = after.itinerary?.riders.find((r) => r.riderId === r2.riderId)?.legs[0]
        ?.tripId;
      expect(newR2TripId).toBeTruthy();
      expect(newR2TripId).not.toBe(r2Leg0.tripId);
      expect(after.riders.find((r) => r.id === r2.riderId)?.progress).not.toBe("MISSED");
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #3a
  it("#3a preserves an ARRIVED rider when another rider triggers a replan", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "POWL", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const r3 = (await h.joinRoom(code, "EMBR", "Cara")).data;
      const r3Legs = r3.session.itinerary!.riders.find((r) => r.riderId === r3.riderId)!.legs;

      for (let i = 0; i < r3Legs.length; i++) {
        h.setNow(
          serviceClockToEpochSec({ serviceDate, timeSec: r3Legs[i]!.departureSec - 300 }) * 1000,
        );
        await h.progress(code, r3.riderId, { action: "BOARDED" }, r3.riderToken);
        await h.progress(code, r3.riderId, { action: "ARRIVED" }, r3.riderToken);
      }
      expect(
        (await h.getRoom(code)).data.session.riders.find((r) => r.id === r3.riderId)?.progress,
      ).toBe("ARRIVED");

      const missedRes = await h.progress(code, r2.riderId, { action: "MISSED" }, r2.riderToken);
      expect(missedRes.status).toBe(200);
      const cara = missedRes.data.session.riders.find((r) => r.id === r3.riderId);
      expect(cara?.progress).toBe("ARRIVED");
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #3b
  it("#3b does not teleport a waiting transfer rider (activeLegIndex > 0) back to starting origin on replan", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("DUBL", "SFIA", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "RICH", "Bob")).data;
      const r1Plan = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!;
      expect(r1Plan.legs.length).toBeGreaterThanOrEqual(2);
      const transferStation = r1Plan.legs[0]!.destinationStationId;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      const atTransfer = await h.progress(code, r1.riderId, { action: "ARRIVED" }, r1.riderToken);
      const r1Mid = atTransfer.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1Mid.activeLegIndex).toBe(1);
      expect(r1Mid.progress).toBe("WAITING");

      const missed = await h.progress(code, r2.riderId, { action: "MISSED" }, r2.riderToken);
      const replannedR1 = missed.data.session.itinerary?.riders.find(
        (r) => r.riderId === r1.riderId,
      );
      expect(replannedR1?.legs[0]?.originStationId).toBe(transferStation);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #4
  it("#4 Catch next train on Leg 2+ keeps skippedTripId set and does not emit 'changed starting station'", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("DUBL", "SFIA", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "RICH", "Bob")).data;
      const r1Plan = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!;
      expect(r1Plan.legs.length).toBeGreaterThanOrEqual(2);
      const leg1 = r1Plan.legs[1]!;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      await h.progress(code, r1.riderId, { action: "ARRIVED" }, r1.riderToken);

      const skipped = await h.patchRider(
        code,
        r1.riderId,
        { readyMode: "CATCH_NEXT" },
        r1.riderToken,
      );
      expect(skipped.status).toBe(200);
      const updatedR1 = skipped.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(updatedR1.skippedTripId).toBe(leg1.tripId);
      expect(skipped.data.session.lastChangeSummary ?? "").not.toMatch(/changed starting station/i);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #8
  it("#8 UNDO_TRANSFER from LIKELY_ARRIVED stays undone across the next 10s tick", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      await h.progress(code, r2.riderId, { action: "BOARDED" }, r2.riderToken);
      // Tick 1: enters ARRIVAL_PROMPT; Tick 2: transitions ARRIVAL_PROMPT -> LIKELY_ARRIVED
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.arrivalSec - 180 }) * 1000);
      h.realtime.evaluateNow();
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.arrivalSec + 360 }) * 1000);
      h.realtime.evaluateNow();
      expect(
        (await h.getRoom(code)).data.session.riders.find((r) => r.id === r1.riderId)?.progress,
      ).toBe("LIKELY_ARRIVED");

      const undoRes = await h.progress(
        code,
        r1.riderId,
        { action: "UNDO_TRANSFER" },
        r1.riderToken,
      );
      expect(undoRes.status).toBe(200);

      h.advanceMs(10_000);
      h.realtime.evaluateNow();
      const after = (await h.getRoom(code)).data.session;
      expect(after.riders.find((r) => r.id === r1.riderId)?.progress).not.toBe("LIKELY_ARRIVED");
      expect(after.status).not.toBe("COMPLETED");
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #9
  it("#9 ghost-train detector moves off the unconfirmed trip instead of repeating ADJUSTED every 10s", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;
      const r2Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r2.riderId)!.legs[0]!;

      // Pick another unrelated active trip so overlay.trips is non-empty, omitting leg0.tripId
      const unrelated = findActiveTripOnCorridor(
        staticData,
        serviceDate,
        "EMBR",
        "POWL",
        nowSec + 180,
      );

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.departureSec - 600 }) * 1000);
      const client = await h.connectSocket(code);
      const events: Array<{ event: string }> = [];
      client.on("sync:update", (evt: { event: string }) => events.push(evt));

      const overlay: RealtimeSnapshot["overlay"]["trips"] = {
        [unrelated.tripId]: { tripId: unrelated.tripId, serviceDate, delaySec: 0 },
        ...(r2Leg0.tripId !== leg0.tripId
          ? { [r2Leg0.tripId]: { tripId: r2Leg0.tripId, serviceDate, delaySec: 0 } }
          : {}),
      };
      const etds = { ROCK: [] };

      // Poll 1: ghost detected on leg0.tripId -> should replan OFF leg0.tripId
      h.pushOverlay(1, overlay, etds);
      const after1 = (await h.getRoom(code)).data.session;
      const switchedTrip = after1.itinerary?.riders.find((r) => r.riderId === r1.riderId)?.legs[0]
        ?.tripId;
      expect(switchedTrip).not.toBe(leg0.tripId);

      // Poll 2 (+10s): must not spam a second ghost ADJUSTED replan
      events.length = 0;
      h.advanceMs(10_000);
      h.pushOverlay(2, overlay, etds);
      await new Promise((r) => setTimeout(r, 50));
      expect(events.filter((e) => e.event === "ADJUSTED")).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #10
  it("#10 joining when a BOARDED rider's train is canceled in overlay does not accept 200 and wipe room to NO_SERVICE", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      // Seed snapshot overlay with T1 canceled without bumping snapshot version (simulates race before next 10s poll tick)
      h.snapshotStore.update((cur) => ({
        ...cur,
        overlay: {
          updatedAtMs: h.getNow(),
          trips: { [leg0.tripId]: { tripId: leg0.tripId, serviceDate, canceled: true } },
        },
      }));

      const joinRes = await h.joinRoom(code, "MCAR", "Carol");
      const room = (await h.getRoom(code)).data.session;
      expect(joinRes.status >= 400 || room.itinerary !== null).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #12
  it("#12 blocks unauthenticated riderId spoofing on POST /v1/push/sync/:code", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;

      const reg = await h.reqJson("POST", `/v1/push/sync/${code}`, {
        riderId: r1.riderId,
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/attacker",
          keys: { p256dh: "a2V5", auth: "YXV0aA" },
        },
      });
      if (reg.status < 400) {
        const sug = await h.reqJson(
          "POST",
          `/v1/sync/${code}/requests`,
          { destination: "POWL" },
          r2.riderToken,
        );
        expect(sug.status).toBe(201);
        await new Promise((r) => setTimeout(r, 30));
        expect(
          h.sentPushes.some((p) => p.endpoint === "https://fcm.googleapis.com/fcm/send/attacker"),
        ).toBe(false);
      } else {
        expect(reg.status).toBeGreaterThanOrEqual(401);
      }
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #13
  it("#13 prevents a non-host guest from wiping the room via POST /v1/sync/:code/plan", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;

      const res = await h.reqJson<{ session: SyncSession }>(
        "POST",
        `/v1/sync/${code}/plan`,
        { serviceDate: "20200101", timeSec: 0 },
        r2.riderToken,
      );
      const room = (await h.getRoom(code)).data.session;
      expect(res.status === 400 || res.status === 403 || room.itinerary !== null).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #14
  it("#14 skips saving and bumping revision on no-op SYNC_OK live poll ticks", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      await h.joinRoom(code, "19TH", "Bob");

      h.pushOverlay(1, {});
      const rev1 = (await h.getRoom(code)).data.session.revision ?? 1;

      h.advanceMs(10_000);
      h.pushOverlay(2, {});
      const rev2 = (await h.getRoom(code)).data.session.revision ?? 1;
      expect(rev2).toBe(rev1);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #16a
  it("#16a clears stale lockedTrip after UNDO_BOARDED so canceling the old train recovers cleanly", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const oldTripId = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!
        .tripId;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      await h.patchRider(code, r2.riderId, { origin: "MCAR" }, r2.riderToken);
      await h.progress(code, r1.riderId, { action: "UNDO_BOARDED" }, r1.riderToken);

      h.pushOverlay(1, { [oldTripId]: { tripId: oldTripId, serviceDate, canceled: true } });

      const after = (await h.getRoom(code)).data.session;
      const activePlan: SyncItinerary | null | undefined =
        after.brokenReplacementItinerary ?? (after.status !== "BROKEN" ? after.itinerary : null);
      const newTripId = activePlan?.riders.find((r) => r.riderId === r1.riderId)?.legs[0]?.tripId;
      expect(newTripId).toBeTruthy();
      expect(newTripId).not.toBe(oldTripId);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #17a
  it("#17a rejects BOARDED check-in with a nonexistent or mismatched tripId", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      await h.joinRoom(code, "19TH", "Bob");

      const badBoard = await h.progress(
        code,
        r1.riderId,
        { action: "BOARDED", tripId: "NONEXISTENT_TRIP_999" },
        r1.riderToken,
      );
      expect(badBoard.status).toBeGreaterThanOrEqual(400);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #17b
  it("#17b canceling Leg 1 does not boot a BOARDED rider off their running Leg-0 train", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("DUBL", "SFIA", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "RICH", "Bob")).data;
      const r1Legs = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs;
      expect(r1Legs.length).toBeGreaterThanOrEqual(2);
      const tripA = r1Legs[0]!.tripId;
      const tripB = r1Legs[1]!.tripId;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      h.pushOverlay(1, { [tripB]: { tripId: tripB, serviceDate, canceled: true } });

      const after = (await h.getRoom(code)).data.session;
      const alice = after.riders.find((r) => r.id === r1.riderId)!;
      expect(alice.progress).toBe("BOARDED");
      expect(alice.boardedTripId).toBe(tripA);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #2 (multi-rider simultaneous auto-miss)
  it("#2 commits all auto-missed riders cleanly when multiple riders expire on the same tick", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const r3 = (await h.joinRoom(code, "MCAR", "Cara")).data;
      const r2Leg0 = r3.session.itinerary!.riders.find((r) => r.riderId === r2.riderId)!.legs[0]!;
      const r3Leg0 = r3.session.itinerary!.riders.find((r) => r.riderId === r3.riderId)!.legs[0]!;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);

      const pastDepSec = Math.max(r2Leg0.departureSec, r3Leg0.departureSec) + 130;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: pastDepSec }) * 1000);
      h.realtime.evaluateNow();

      const mid = (await h.getRoom(code)).data.session;
      expect(mid.riders.find((r) => r.id === r2.riderId)?.progress).toBe("ASSUMED_MISSED");
      expect(mid.riders.find((r) => r.id === r3.riderId)?.progress).toBe("ASSUMED_MISSED");

      h.advanceMs(80_000);
      h.pushOverlay(1, {});

      const after = (await h.getRoom(code)).data.session;
      expect(after.riders.find((r) => r.id === r2.riderId)?.progress).not.toBe("MISSED");
      expect(after.riders.find((r) => r.id === r3.riderId)?.progress).not.toBe("MISSED");
      expect(after.itinerary).toBeTruthy();
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT #12 (per-room 15 watcher cap + authenticated token delivery)
  it("#12 caps push watchers at 15 per room and delivers host-only pushes when x-rider-token authenticates host", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;

      const regHost = await h.reqJson(
        "POST",
        `/v1/push/sync/${code}`,
        {
          subscription: {
            endpoint: "https://fcm.googleapis.com/fcm/send/host-0",
            keys: { p256dh: "a2V5", auth: "YXV0aA" },
          },
        },
        r1.riderToken,
      );
      expect(regHost.status).toBe(201);

      const sug = await h.reqJson(
        "POST",
        `/v1/sync/${code}/requests`,
        { destination: "POWL" },
        r2.riderToken,
      );
      expect(sug.status).toBe(201);
      await new Promise((r) => setTimeout(r, 30));
      expect(
        h.sentPushes.some((p) => p.endpoint === "https://fcm.googleapis.com/fcm/send/host-0"),
      ).toBe(true);

      for (let i = 1; i < 15; i++) {
        const res = await h.reqJson("POST", `/v1/push/sync/${code}`, {
          subscription: {
            endpoint: `https://fcm.googleapis.com/fcm/send/guest-${i}`,
            keys: { p256dh: "a2V5", auth: "YXV0aA" },
          },
        });
        expect(res.status).toBe(201);
      }

      const overCap = await h.reqJson("POST", `/v1/push/sync/${code}`, {
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/guest-15",
          keys: { p256dh: "a2V5", auth: "YXV0aA" },
        },
      });
      expect(overCap.status).toBe(503);
    } finally {
      await h.dispose();
    }
  });

  // SYNC_AUDIT Appendix #2
  it("Appendix #2 ADJUSTED push body does not say 'Board at X instead of X' when only another rider shifted", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const r1Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;
      const r2Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r2.riderId)!.legs[0]!;
      expect(r1Leg0.departureSec).toBe(r1Leg0.scheduledDepartureSec);

      const push = new WebPushService({
        staticData,
        snapshotStore: h.snapshotStore,
        nowMs: h.getNow,
        enabled: true,
        sendFn: async (sub, raw) => {
          h.sentPushes.push({
            endpoint: sub.endpoint,
            payload: JSON.parse(raw) as PushNotificationPayload,
          });
        },
      });
      push.registerSyncWatcher({
        code,
        riderId: r1.riderId,
        subscription: {
          endpoint: "https://fcm.googleapis.com/fcm/send/alice-2",
          keys: { p256dh: "a2V5", auth: "YXV0aA" },
        },
        expiresAtMs: r2.session.expiresAtMs,
      });
      await push.notifySyncEvent({
        event: "ADJUSTED",
        code,
        session: {
          ...r2.session,
          status: "ADJUSTED",
          lastChangeSummary: `${r2Leg0.headsign} shifted`,
        },
        itinerary: r2.session.itinerary!,
        planChanged: false,
        maxTimeShiftSec: 120,
      });

      const msg = h.sentPushes.find(
        (p) => p.endpoint === "https://fcm.googleapis.com/fcm/send/alice-2",
      );
      expect(msg).toBeDefined();
      expect(msg!.payload.body).not.toContain("instead of");
    } finally {
      await h.dispose();
    }
  });

  // Bug 1: Mid-transfer rider must never teleport back to join origin on live tick replan
  it("Bug 1: advances rider.origin on transfer and preserves it across live-tick rival replanning", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("DUBL", "SFIA", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "RICH", "Bob")).data;
      const r1Plan = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!;
      expect(r1Plan.legs.length).toBeGreaterThanOrEqual(2);
      const transferStation = r1Plan.legs[0]!.destinationStationId;

      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      const arrived = await h.progress(code, r1.riderId, { action: "ARRIVED" }, r1.riderToken);
      const r1Mid = arrived.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1Mid.activeLegIndex).toBe(1);
      expect(r1Mid.origin).toBe(transferStation);

      // Trigger a significant delay on Leg 1 so socket tick runs replanSync with checkRival: true
      const leg1 = r1Plan.legs[1]!;
      h.advanceMs(30_000);
      h.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        tripUpdatesUpdatedAtMs: h.getNow(),
        overlay: {
          ...cur.overlay,
          trips: {
            ...cur.overlay.trips,
            [leg1.tripId]: { tripId: leg1.tripId, serviceDate, delaySec: 240 },
          },
        },
      }));
      h.realtime.evaluateNow();

      const afterRes = await h.reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
      const r1After = afterRes.data.session.riders.find((r) => r.id === r1.riderId)!;
      const r1AfterPlan = afterRes.data.session.itinerary!.riders.find(
        (r) => r.riderId === r1.riderId,
      )!;
      expect(r1After.origin).toBe(transferStation);
      expect(r1AfterPlan.legs[0]!.originStationId).toBe(transferStation);
    } finally {
      await h.dispose();
    }
  });

  // F-7 (backend): Delayed skippedTripId must stay excluded across live poll ticks
  it("F-7: does not snap back onto a Catch-next skipped train when it gets delayed", async () => {
    const eveningSec = 21 * 3600 + 30 * 60;
    const h = await createAuditHarness(
      serviceClockToEpochSec({ serviceDate, timeSec: eveningSec }) * 1000,
    );
    try {
      const probe = (await h.createRoom("ROCK", "EMBR", "Probe")).data;
      const probe2 = (await h.joinRoom(probe.session.code, "19TH", "Bob")).data;
      const depSec = probe2.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      // Evening trains run ~20 min apart; 13 min before depSec gives > 10 min with no earlier train
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depSec - 13 * 60 }) * 1000);

      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const skippedTripId = r2.session.itinerary!.riders[0]!.legs[0]!.tripId;

      const catchNext = await h.reqJson<{ session: SyncSession }>(
        "PATCH",
        `/v1/sync/${code}/riders/${r1.riderId}`,
        { readyMode: "CATCH_NEXT" },
        r1.riderToken,
      );
      expect(catchNext.status).toBe(200);
      expect(catchNext.data.session.itinerary!.sharedTripId).not.toBe(skippedTripId);

      // Delay the skipped trip by +180s and delay the new trip slightly to trigger rival replanning
      const currentTripId = catchNext.data.session.itinerary!.sharedTripId!;
      h.advanceMs(30_000);
      h.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        tripUpdatesUpdatedAtMs: h.getNow(),
        overlay: {
          ...cur.overlay,
          trips: {
            ...cur.overlay.trips,
            [skippedTripId]: { tripId: skippedTripId, serviceDate, delaySec: 180 },
            [currentTripId]: { tripId: currentTripId, serviceDate, delaySec: 60 },
          },
        },
      }));
      h.realtime.evaluateNow();

      const afterRes = await h.reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
      expect(afterRes.data.session.itinerary!.sharedTripId).not.toBe(skippedTripId);
      const r1After = afterRes.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1After.skippedTripId).toBe(skippedTripId);
    } finally {
      await h.dispose();
    }
  });

  // Bug 4: ADJUSTED updates summary on planChanged and suppresses rapid ADJUSTED -> SYNC_OK flip-flop (< 60s)
  it("Bug 4: updates lastChangeSummary when ADJUSTED changes the plan and holds ADJUSTED for 60s against transient SYNC_OK oscillation", async () => {
    const h = await createAuditHarness(
      serviceClockToEpochSec({ serviceDate, timeSec: 8 * 3600 + 30 * 60 }) * 1000,
    );
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const origTripId = r2.session.itinerary!.sharedTripId!;
      const origDepSec = r2.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      // Set clock > 12 min before departure and delay original train by +15 min so rival train takes over
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: origDepSec - 15 * 60 }) * 1000);
      h.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        tripUpdatesUpdatedAtMs: h.getNow(),
        overlay: {
          ...cur.overlay,
          trips: {
            ...cur.overlay.trips,
            [origTripId]: { tripId: origTripId, serviceDate, delaySec: 900 },
          },
        },
      }));
      h.realtime.evaluateNow();

      const adjustedRes = await h.reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
      expect(adjustedRes.data.session.status).toBe("ADJUSTED");
      expect(adjustedRes.data.session.lastChangeSummary).toMatch(/Plan updated/i);
      const newTripId = adjustedRes.data.session.itinerary!.sharedTripId!;
      expect(newTripId).not.toBe(origTripId);

      // Simulate a brief +120s delay then clearance within 20s (< 60s hold): status stays ADJUSTED
      h.advanceMs(15_000);
      h.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        tripUpdatesUpdatedAtMs: h.getNow(),
        overlay: {
          ...cur.overlay,
          trips: {
            ...cur.overlay.trips,
            [newTripId]: { tripId: newTripId, serviceDate, delaySec: 0 },
          },
        },
      }));
      h.realtime.evaluateNow();

      const heldRes = await h.reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
      expect(heldRes.data.session.status).toBe("ADJUSTED");
    } finally {
      await h.dispose();
    }
  });

  // E-5: Joining inside T-10m preserves BOARDING_PROMPT instead of flashing WAITING on reconcile
  it("E-5: preserves BOARDING_PROMPT for riders already inside T-10m when a new rider joins", async () => {
    const h = await createAuditHarness(
      serviceClockToEpochSec({ serviceDate, timeSec: 8 * 3600 + 30 * 60 }) * 1000,
    );
    try {
      const probe = (await h.createRoom("MCAR", "EMBR", "Probe")).data;
      const probe2 = (await h.joinRoom(probe.session.code, "19TH", "Bob")).data;
      const depSec = probe2.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      // Set clock to T-6 min before departure so r1/r2 are inside BOARDING_LEAD_SEC when r3 joins
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depSec - 360 }) * 1000);

      const r1 = (await h.createRoom("MCAR", "EMBR", "Alice")).data;
      const code = r1.session.code;
      await h.joinRoom(code, "19TH", "Bob");
      h.realtime.evaluateNow();

      const beforeJoin = await h.reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
      const r1Before = beforeJoin.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1Before.progress).toBe("BOARDING_PROMPT");

      await h.joinRoom(code, "12TH", "Cara");
      const afterJoin = await h.reqJson<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
      const r1After = afterJoin.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1After.progress).toBe("BOARDING_PROMPT");
    } finally {
      await h.dispose();
    }
  });

  // S-1 (spec.md): Reject BOARDED check-in when train is > BOARDING_LEAD_SEC away
  it("S-1: rejects BOARDED check-in with 409 when departure is more than BOARDING_LEAD_SEC away", async () => {
    const eveningSec = 20 * 3600 + 30 * 60;
    const h = await createAuditHarness(
      serviceClockToEpochSec({ serviceDate, timeSec: eveningSec }) * 1000,
    );
    try {
      const probe = (await h.createRoom("ROCK", "EMBR", "Probe")).data;
      const probe2 = (await h.joinRoom(probe.session.code, "19TH", "Bob")).data;
      const depSec = probe2.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      // Set clock 15 min before departure (outside 10-min BOARDING_LEAD_SEC)
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depSec - 15 * 60 }) * 1000);

      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      await h.joinRoom(code, "19TH", "Bob");

      const earlyBoard = await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      expect(earlyBoard.status).toBe(409);

      const current = (await h.getRoom(code)).data.session;
      expect(current.riders.find((r) => r.id === r1.riderId)?.progress).toBe("WAITING");
    } finally {
      await h.dispose();
    }
  });

  // S-3 (spec.md): Clear/replace stale lastChangeSummary after POST /plan and timing-only ADJUSTED
  it("S-3: replaces or clears stale rider-action lastChangeSummary across POST /plan and timing-only ADJUSTED ticks", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("FTVL", "WCRK", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "DBRK", "Bob")).data;
      const r2Legs = r2.session.itinerary!.riders.find((r) => r.riderId === r2.riderId)!.legs;
      expect(r2Legs.length).toBeGreaterThanOrEqual(2);
      const leg0 = r2Legs[0]!;
      const leg1 = r2Legs[1]!;

      // Board leg 0 -> arrive leg 0 -> board leg 1 ("Bob boarded their transfer train")
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.departureSec - 300 }) * 1000);
      await h.progress(code, r2.riderId, { action: "BOARDED" }, r2.riderToken);
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.arrivalSec + 40 }) * 1000);
      await h.progress(code, r2.riderId, { action: "ARRIVED" }, r2.riderToken);
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg1.departureSec - 300 }) * 1000);
      const boardTransfer = await h.progress(
        code,
        r2.riderId,
        { action: "BOARDED" },
        r2.riderToken,
      );
      expect(boardTransfer.data.session.lastChangeSummary).toContain(
        "boarded their transfer train",
      );

      // Host replans via POST /plan -> stale transfer summary must clear
      const replanRes = await h.reqJson<{ session: SyncSession }>(
        "POST",
        `/v1/sync/${code}/plan`,
        {},
        r1.riderToken,
      );
      expect(replanRes.status).toBe(200);
      expect(replanRes.data.session.lastChangeSummary ?? "").not.toMatch(
        /boarded their transfer train/i,
      );

      const replanLegTripId =
        replanRes.data.session.itinerary?.riders.find((r) => r.riderId === r2.riderId)?.legs[0]
          ?.tripId ?? leg1.tripId;

      // Small +120s live delay -> timing-only ADJUSTED tick must not show stale action text
      h.advanceMs(15_000);
      h.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        tripUpdatesUpdatedAtMs: h.getNow(),
        overlay: {
          ...cur.overlay,
          trips: {
            ...cur.overlay.trips,
            [replanLegTripId]: { tripId: replanLegTripId, serviceDate, delaySec: 120 },
          },
        },
      }));
      h.realtime.evaluateNow();

      const afterAdj = (await h.getRoom(code)).data.session;
      expect(afterAdj.status).toBe("ADJUSTED");
      expect(afterAdj.lastChangeSummary ?? "").not.toMatch(/boarded their transfer train/i);
    } finally {
      await h.dispose();
    }
  });

  // S-8 / F-5 (spec.md): Room-wide cooldown prevents sequential Catch next train cascading within 30s
  it("S-8 (F-5): enforces CATCH_NEXT cooldown across riders in the same room", async () => {
    const eveningSec = 20 * 3600 + 30 * 60;
    const h = await createAuditHarness(
      serviceClockToEpochSec({ serviceDate, timeSec: eveningSec }) * 1000,
    );
    try {
      const probe = (await h.createRoom("MCAR", "DBRK", "Probe")).data;
      const probe2 = (await h.joinRoom(probe.session.code, "12TH", "Bob")).data;
      const depSec = probe2.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depSec - 15 * 60 }) * 1000);

      const r1 = (await h.createRoom("MCAR", "DBRK", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "12TH", "Bob")).data;

      const firstCatch = await h.patchRider(
        code,
        r1.riderId,
        { readyMode: "CATCH_NEXT" },
        r1.riderToken,
      );
      expect(firstCatch.status).toBe(200);

      h.advanceMs(10_000);
      const secondCatch = await h.patchRider(
        code,
        r2.riderId,
        { readyMode: "CATCH_NEXT" },
        r2.riderToken,
      );
      expect(secondCatch.status).toBe(429);
    } finally {
      await h.dispose();
    }
  });

  // N-2a (spec.md E-3): NO_SERVICE_REMAINING preserves boarded rider's itinerary leg
  it("N-2a: preserves boarded rider's active leg when another rider misses the last train (NO_SERVICE_REMAINING)", async () => {
    const lateSec = 24 * 3600 + 36 * 60;
    const h = await createAuditHarness(
      serviceClockToEpochSec({ serviceDate, timeSec: lateSec }) * 1000,
    );
    try {
      const r1 = (await h.createRoom("WOAK", "ROCK", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "12TH", "Bob")).data;
      const r1Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: r1Leg0.departureSec - 120 }) * 1000);
      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);

      // R2 misses the last train of the night -> NO_SERVICE_REMAINING
      const missed = await h.progress(code, r2.riderId, { action: "MISSED" }, r2.riderToken);
      expect(missed.status).toBe(200);
      expect(missed.data.session.status).toBe("NO_SERVICE_REMAINING");

      const r1After = missed.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1After.progress).toBe("BOARDED");
      expect(r1After.boardedTripId).toBe(r1Leg0.tripId);

      const r1Plan = missed.data.session.itinerary?.riders.find((r) => r.riderId === r1.riderId);
      const r2Plan = missed.data.session.itinerary?.riders.find((r) => r.riderId === r2.riderId);
      expect(r1Plan?.legs.length).toBeGreaterThanOrEqual(1);
      expect(r2Plan?.legs).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  });

  // N-2b (spec.md E-3): Remaining BOARDED rider keeps progress & boardedTripId after partner leaves
  it("N-2b: preserves remaining rider's BOARDED state when partner leaves the sync", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const r1Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: r1Leg0.departureSec - 120 }) * 1000);
      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);

      const leaveRes = await h.reqJson<{ deletedRoom: boolean; session: SyncSession }>(
        "DELETE",
        `/v1/sync/${code}/riders/${r2.riderId}`,
        undefined,
        r2.riderToken,
      );
      expect(leaveRes.status).toBe(200);
      expect(leaveRes.data.session.status).toBe("WAITING");
      const r1After = leaveRes.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1After.progress).toBe("BOARDED");
      expect(r1After.boardedTripId).toBe(r1Leg0.tripId);
    } finally {
      await h.dispose();
    }
  });

  // N-6b (spec.md E-2): COMPLETED via ADJUSTED branch sets "Everyone arrived" summary
  it("N-6b: sets Everyone arrived summary when room completes during an ADJUSTED tick", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const r1Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;
      const r2Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r2.riderId)!.legs[0]!;

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: r1Leg0.departureSec - 120 }) * 1000);
      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      await h.progress(code, r2.riderId, { action: "BOARDED" }, r2.riderToken);

      // Advance so r1 arrives manually and r2 enters ARRIVAL_PROMPT
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: r2Leg0.arrivalSec - 60 }) * 1000);
      h.realtime.evaluateNow();
      await h.progress(code, r1.riderId, { action: "ARRIVED" }, r1.riderToken);

      // Advance past arrival + quiet threshold + push +120s delay so tick hits ADJUSTED + allArrived
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: r2Leg0.arrivalSec + 450 }) * 1000);
      h.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        tripUpdatesUpdatedAtMs: h.getNow(),
        overlay: {
          ...cur.overlay,
          trips: {
            ...cur.overlay.trips,
            [r2Leg0.tripId]: { tripId: r2Leg0.tripId, serviceDate, delaySec: 120 },
          },
        },
      }));
      h.realtime.evaluateNow();

      const done = (await h.getRoom(code)).data.session;
      expect(done.status).toBe("COMPLETED");
      expect(done.lastChangeSummary).toMatch(/Everyone arrived/i);
    } finally {
      await h.dispose();
    }
  });

  it("rejects self-edit origin equal to destination and protects a boarded partner from being unboarded", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("19TH", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "ROCK", "Bob")).data;
      const r1Leg0 = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!.legs[0]!;

      const depClockSec = r1Leg0.departureSec - 30;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depClockSec }) * 1000);
      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);

      const sameDest = await h.reqJson<{ error?: string; code?: string }>(
        "PATCH",
        `/v1/sync/${code}/riders/${r2.riderId}`,
        { origin: "EMBR" },
        r2.riderToken,
      );
      expect(sameDest.status).toBe(400);
      expect(sameDest.data.code).toBe("SAME_STATIONS");

      const bumpPartner = await h.reqJson<{ error?: string }>(
        "PATCH",
        `/v1/sync/${code}/riders/${r2.riderId}`,
        { origin: "ANTC", earliestDepartureSec: depClockSec + 5400 },
        r2.riderToken,
      );
      expect(bumpPartner.status).toBe(409);

      const latest = (await h.getRoom(code)).data.session;
      const r1After = latest.riders.find((r) => r.id === r1.riderId)!;
      expect(r1After.progress).toBe("BOARDED");
      expect(r1After.boardedTripId).toBe(r1Leg0.tripId);
    } finally {
      await h.dispose();
    }
  });

  it("clears the new host's pending destination request on host transfer and host succession", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("12TH", "POWL", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const r3 = (await h.joinRoom(code, "MCAR", "Cara")).data;

      // r2 suggests CIVC, then r1 transfers host to r2
      const suggest = await h.reqJson<{
        request: { id: string };
        session: SyncSession;
      }>("POST", `/v1/sync/${code}/requests`, { destination: "CIVC" }, r2.riderToken);
      expect(suggest.status).toBe(201);
      expect(suggest.data.session.pendingRequests).toHaveLength(1);

      const xfer = await h.reqJson<{ session: SyncSession }>(
        "POST",
        `/v1/sync/${code}/host`,
        { nextHostRiderId: r2.riderId },
        r1.riderToken,
      );
      expect(xfer.status).toBe(200);
      expect(xfer.data.session.hostRiderId).toBe(r2.riderId);
      expect(xfer.data.session.pendingRequests).toEqual([]);

      // Self-resolution of that old request ID is also blocked
      const selfResolve = await h.reqJson<{ error?: string }>(
        "POST",
        `/v1/sync/${code}/requests/${suggest.data.request.id}/resolve`,
        { decision: "APPROVE" },
        r2.riderToken,
      );
      expect(selfResolve.status).toBeGreaterThanOrEqual(400);

      // Next, r3 (guest) suggests MONT and r2 (host) leaves so r1 or r3 succeeds as host;
      // verify new host's own pending request is pruned on succession too
      const s2 = await h.reqJson<{ request: { id: string } }>(
        "POST",
        `/v1/sync/${code}/requests`,
        { destination: "MONT" },
        r3.riderToken,
      );
      expect(s2.status).toBe(201);
      // Remove r1 so r3 is next in line when r2 leaves
      await h.reqJson("DELETE", `/v1/sync/${code}/riders/${r1.riderId}`, undefined, r2.riderToken);
      const leaveHost = await h.reqJson<{ session: SyncSession }>(
        "DELETE",
        `/v1/sync/${code}/riders/${r2.riderId}`,
        undefined,
        r2.riderToken,
      );
      expect(leaveHost.status).toBe(200);
      expect(leaveHost.data.session.hostRiderId).toBe(r3.riderId);
      expect(leaveHost.data.session.pendingRequests).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it("preserves rider initialOrigin across transfer arrival and updates it only on explicit station edit", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("FTVL", "ROCK", "C1")).data;
      const code = r1.session.code;
      expect((r1.session.riders[0] as { initialOrigin?: string }).initialOrigin).toBe("FTVL");

      const r2 = (await h.joinRoom(code, "EMBR", "C2")).data;
      const r1Plans = r2.session.itinerary!.riders.find((r) => r.riderId === r1.riderId)!;
      expect(r1Plans.legs.length).toBeGreaterThanOrEqual(2);
      const leg0 = r1Plans.legs[0]!;

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.departureSec - 60 }) * 1000);
      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      const xfer = await h.progress(code, r1.riderId, { action: "ARRIVED" }, r1.riderToken);
      const r1AfterXfer = xfer.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1AfterXfer.origin).not.toBe("FTVL");
      expect((r1AfterXfer as { initialOrigin?: string }).initialOrigin).toBe("FTVL");

      const editRes = await h.reqJson<{ session: SyncSession }>(
        "PATCH",
        `/v1/sync/${code}/riders/${r1.riderId}`,
        { origin: "COLS" },
        r1.riderToken,
      );
      expect(editRes.status).toBe(200);
      const r1AfterEdit = editRes.data.session.riders.find((r) => r.id === r1.riderId)!;
      expect(r1AfterEdit.origin).toBe("COLS");
      expect((r1AfterEdit as { initialOrigin?: string }).initialOrigin).toBe("COLS");
    } finally {
      await h.dispose();
    }
  });

  // T-55: Idle slot & TTL cleanup
  it("T-55: scales TTL across solo WAITING, active group, leave-to-solo, COMPLETED, and UNDO_TRANSFER", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const soloLifetime = r1.session.expiresAtMs - h.getNow();
      expect(soloLifetime).toBeGreaterThanOrEqual(30 * 60_000);
      expect(soloLifetime).toBeLessThanOrEqual(45 * 60_000);

      h.advanceMs(60_000);
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      expect(r2.session.expiresAtMs).toBe(h.getNow() + 14_400_000);

      // Leave back to solo WAITING shrinks TTL down into solo range
      h.advanceMs(60_000);
      const kick = await h.reqJson<{ session: SyncSession }>(
        "DELETE",
        `/v1/sync/${code}/riders/${r2.riderId}`,
        undefined,
        r1.riderToken,
      );
      expect(kick.status).toBe(200);
      const backToSoloLifetime = kick.data.session.expiresAtMs - h.getNow();
      expect(backToSoloLifetime).toBeGreaterThanOrEqual(30 * 60_000);
      expect(backToSoloLifetime).toBeLessThanOrEqual(45 * 60_000);

      // Rejoin and complete -> COMPLETED shrinks TTL to 20-30 min, UNDO_TRANSFER restores 4h window
      h.advanceMs(60_000);
      const r3 = (await h.joinRoom(code, "19TH", "Carol")).data;
      const dep0 = r3.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: dep0 - 120 }) * 1000);
      await h.progress(code, r1.riderId, { action: "BOARDED" }, r1.riderToken);
      await h.progress(code, r3.riderId, { action: "BOARDED" }, r3.riderToken);
      await h.progress(code, r1.riderId, { action: "ARRIVED" }, r1.riderToken);
      const done = await h.progress(code, r3.riderId, { action: "ARRIVED" }, r3.riderToken);
      expect(done.data.session.status).toBe("COMPLETED");
      const completedLifetime = done.data.session.expiresAtMs - h.getNow();
      expect(completedLifetime).toBeGreaterThanOrEqual(20 * 60_000);
      expect(completedLifetime).toBeLessThanOrEqual(30 * 60_000);

      const undoRes = await h.progress(
        code,
        r3.riderId,
        { action: "UNDO_TRANSFER" },
        r3.riderToken,
      );
      expect(undoRes.status).toBe(200);
      expect(undoRes.data.session.status).toBe("SYNC_OK");
      expect(undoRes.data.session.expiresAtMs).toBeGreaterThan(h.getNow() + 60 * 60_000);
    } finally {
      await h.dispose();
    }
  });

  it("T-55: evicts oldest solo WAITING or COMPLETED room at MAX_ACTIVE_SYNC_SESSIONS before 503", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      // Seed 999 active 2-rider rooms + 1 stale solo WAITING room in sessionStore
      for (let i = 0; i < 999; i++) {
        const code = `A${String(i).padStart(5, "0")}`;
        h.sessionStore.create({
          code,
          createdAtMs: baseEpochMs,
          updatedAtMs: baseEpochMs + i,
          expiresAtMs: baseEpochMs + 14_400_000,
          hostRiderId: "r1",
          isLocked: false,
          revision: 1,
          riders: [
            { id: "r1", label: "A", origin: "ROCK", joinedAtMs: baseEpochMs },
            { id: "r2", label: "B", origin: "19TH", joinedAtMs: baseEpochMs },
          ],
          padding: { ...DEFAULT_SYNC_PADDING },
          status: "SYNC_OK",
          itinerary: null,
          lastSnapshotVersion: 1,
          lastBreakReasons: [],
        });
      }
      h.sessionStore.create({
        code: "OLDEST",
        createdAtMs: baseEpochMs - 60_000,
        updatedAtMs: baseEpochMs - 60_000,
        expiresAtMs: baseEpochMs + 30 * 60_000,
        hostRiderId: "r1",
        isLocked: false,
        revision: 1,
        riders: [{ id: "r1", label: "Solo", origin: "ROCK", joinedAtMs: baseEpochMs - 60_000 }],
        padding: { ...DEFAULT_SYNC_PADDING },
        status: "WAITING",
        itinerary: null,
        lastSnapshotVersion: 1,
        lastBreakReasons: [],
      });

      const created = await h.createRoom("ROCK", "EMBR", "Fresh");
      expect(created.status).toBe(201);
      expect(h.sessionStore.get("OLDEST", h.getNow())).toBeNull();

      // Upgrade the newly created solo room to a 2-rider active room -> now all 1,000 are active 2+ rider rooms -> next create returns 503
      await h.joinRoom(created.data.session.code, "19TH", "Partner");
      const fullRes = await h.createRoom("ROCK", "EMBR", "Blocked");
      expect(fullRes.status).toBe(503);
    } finally {
      await h.dispose();
    }
  });

  // T-54: Auto-pause & 0-watcher skip + lazy catch-up
  it("T-54: pauses room after 2 unconfirmed auto-misses with 0 boarded riders and resumes cleanly via POST /plan", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;

      // Miss 1: advance past both riders' leg0 + grace window -> ASSUMED_MISSED -> commit -> ADJUSTED (consecutiveAutoMisses = 1)
      const plan1 = r2.session.itinerary!;
      const maxDep1 = Math.max(...plan1.riders.map((rp) => rp.legs[0]?.departureSec ?? nowSec));
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: maxDep1 + 100 }) * 1000);
      h.realtime.evaluateNow();
      h.advanceMs(80_000);
      h.realtime.evaluateNow();

      const afterFirstMiss = (await h.getRoom(code)).data.session;
      expect(afterFirstMiss.status).toBe("ADJUSTED");
      expect(afterFirstMiss.consecutiveAutoMisses).toBe(1);

      // Miss 2: advance past new plan departures + grace window -> auto-pauses into PAUSED
      const plan2 = afterFirstMiss.itinerary!;
      const maxDep2 = Math.max(...plan2.riders.map((rp) => rp.legs[0]?.departureSec ?? nowSec));
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: maxDep2 + 100 }) * 1000);
      h.realtime.evaluateNow();
      h.advanceMs(80_000);
      h.realtime.evaluateNow();

      const paused = (await h.getRoom(code)).data.session;
      expect(paused.status).toBe("PAUSED");
      expect(paused.consecutiveAutoMisses).toBeGreaterThanOrEqual(2);

      // Subsequent ticks do nothing while PAUSED
      const pausedRev = paused.revision;
      h.advanceMs(120_000);
      h.realtime.evaluateNow();
      expect((await h.getRoom(code)).data.session.revision).toBe(pausedRev);

      // 1-tap Resume via POST /v1/sync/:code/plan unpauses back to live sync
      const resumed = await h.reqJson<{ session: SyncSession }>(
        "POST",
        `/v1/sync/${code}/plan`,
        {},
        r1.riderToken,
      );
      expect(resumed.status).toBe(200);
      expect(["SYNC_OK", "ADJUSTED"]).toContain(resumed.data.session.status);
      expect(resumed.data.session.consecutiveAutoMisses).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  it("T-54: skips background ticks when 0 sockets and 0 push watchers exist, and lazily catches up on subscribe or GET", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const tripId = r2.session.itinerary!.riders[0]!.legs[0]!.tripId;
      const depSec = r2.session.itinerary!.riders[0]!.legs[0]!.departureSec;

      // Update snapshot overlay while 0 sockets & 0 push watchers are attached
      const initialRev = r2.session.revision;
      const initialSnapVer = r2.session.lastSnapshotVersion;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depSec - 300 }) * 1000);
      h.pushOverlay(initialSnapVer + 1, {
        [tripId]: { tripId, serviceDate, delaySec: 180 },
      });
      h.realtime.evaluateNow({ respectObservers: true });

      // Raw store must remain untouched while unobserved
      const inStore = h.sessionStore.get(code, h.getNow())!;
      expect(inStore.revision).toBe(initialRev);
      expect(inStore.lastSnapshotVersion).toBe(initialSnapVer);

      // GET /v1/sync/:code lazily catches up and surfaces the +180s delay
      const fetched = (await h.getRoom(code)).data.session;
      expect(fetched.lastSnapshotVersion).toBe(initialSnapVer + 1);
      expect(fetched.status).toBe("ADJUSTED");
    } finally {
      await h.dispose();
    }
  });

  it("T-54: keeps background ticks active when a push watcher is registered, and catches up on sync:subscribe", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("ROCK", "EMBR", "Alice")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "19TH", "Bob")).data;
      const tripId1 = r2.session.itinerary!.riders[0]!.legs[0]!.tripId;
      const depSec1 = r2.session.itinerary!.riders[0]!.legs[0]!.departureSec;

      // Register a push watcher -> background tick MUST still run even with 0 sockets
      h.pushService.registerSyncWatcher({
        code,
        riderId: r1.riderId,
        subscription: {
          endpoint: "https://push.example/watcher-t54",
          keys: { p256dh: "k1", auth: "a1" },
        },
        expiresAtMs: h.getNow() + 300_000,
      });
      const v0 = r2.session.lastSnapshotVersion;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: depSec1 - 300 }) * 1000);
      h.pushOverlay(v0 + 1, {
        [tripId1]: { tripId: tripId1, serviceDate, delaySec: 180 },
      });
      h.realtime.evaluateNow({ respectObservers: true });
      const watchedAfter = h.sessionStore.get(code, h.getNow())!;
      expect(watchedAfter.lastSnapshotVersion).toBe(v0 + 1);

      // Remove push watcher -> next overlay change is skipped while unobserved, then caught up on sync:subscribe
      h.pushService.removeSyncWatchersForCode(code);
      const revBeforeSkip = watchedAfter.revision;
      h.advanceMs(5_000);
      h.pushOverlay(v0 + 2, {
        [tripId1]: { tripId: tripId1, serviceDate, delaySec: 240 },
      });
      h.realtime.evaluateNow({ respectObservers: true });
      expect(h.sessionStore.get(code, h.getNow())!.revision).toBe(revBeforeSkip);

      const client = createClient(h.baseUrl, { transports: ["websocket"] });
      try {
        await waitForConnect(client);
        const stateP = waitForEvent<{ session: SyncSession }>(client, "sync:state");
        client.emit("sync:subscribe", { code });
        const subState = await stateP;
        expect(subState.session.lastSnapshotVersion).toBe(v0 + 2);
      } finally {
        client.disconnect();
      }
    } finally {
      await h.dispose();
    }
  });

  it("rejects post-transfer MISSED_STOP before the previous train reaches the transfer station", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("LAKE", "ORIN", "H1")).data;
      const code = r1.session.code;
      await h.joinRoom(code, "EMBR", "H2");
      const sess = h.sessionStore.get(code, h.getNow())!;
      const h1Leg0 = sess.itinerary!.riders.find((rp) => rp.riderId === r1.riderId)!.legs[0]!;
      expect(sess.itinerary!.riders.find((rp) => rp.riderId === r1.riderId)!.legs.length).toBeGreaterThanOrEqual(2);

      // H1 boards leg 0 right around departure, then calls ARRIVED early before train reaches transfer stop
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: h1Leg0.departureSec }) * 1000);
      const bRes = await fetch(`${h.baseUrl}/v1/sync/${code}/riders/${r1.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r1.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: h1Leg0.tripId }),
      });
      expect(bRes.status).toBe(200);

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: h1Leg0.departureSec + 5 }) * 1000);
      const arrEarly = await fetch(`${h.baseUrl}/v1/sync/${code}/riders/${r1.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r1.riderToken },
        body: JSON.stringify({ action: "ARRIVED" }),
      });
      expect(arrEarly.status).toBe(200);

      // Post-transfer MISSED_STOP while leg 0 train is still well short of the transfer station MUST 409
      const preTargetMiss = await fetch(
        `${h.baseUrl}/v1/sync/${code}/riders/${r1.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": r1.riderToken },
          body: JSON.stringify({ action: "MISSED_STOP" }),
        },
      );
      expect(preTargetMiss.status).toBe(409);
    } finally {
      await h.dispose();
    }
  });

  it("advances and replans on UNDO_TRANSFER from MISSED_STOP when the overshot train has finished instead of replaying the dead ride", async () => {
    const h = await createAuditHarness(baseEpochMs);
    try {
      const r1 = (await h.createRoom("LAKE", "ORIN", "H1")).data;
      const code = r1.session.code;
      const r2 = (await h.joinRoom(code, "EMBR", "H2")).data;
      const sess = h.sessionStore.get(code, h.getNow())!;
      const h1Plan = sess.itinerary!.riders.find((rp) => rp.riderId === r1.riderId)!;
      const leg0 = h1Plan.legs[0]!;
      const leg1 = h1Plan.legs[1]!;

      // H1 boards leg 0, arrives past transfer, taps MISSED_STOP
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.departureSec }) * 1000);
      await fetch(`${h.baseUrl}/v1/sync/${code}/riders/${r1.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r1.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: leg0.tripId }),
      });

      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: leg0.arrivalSec + 45 }) * 1000);
      await fetch(`${h.baseUrl}/v1/sync/${code}/riders/${r1.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r1.riderToken },
        body: JSON.stringify({ action: "MISSED_STOP" }),
      });

      // Jump 2 hours forward: leg0 train is completely finished and leg1 departed long ago
      const twoHoursLaterSec = leg1.departureSec + 7200;
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: twoHoursLaterSec }) * 1000);
      const undoRes = await fetch(`${h.baseUrl}/v1/sync/${code}/riders/${r1.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r1.riderToken },
        body: JSON.stringify({ action: "UNDO_TRANSFER" }),
      });
      expect(undoRes.status).toBe(200);
      const undoBody = (await undoRes.json()) as { session: SyncSession };
      const h1After = undoBody.session.riders.find((r) => r.id === r1.riderId)!;
      expect(h1After.progress).toBe("WAITING");
      expect(h1After.boardedTripId ?? null).toBeNull();
      expect(h1After.origin).toBe(leg0.destinationStationId);
      expect(h1After.missedStopRecovery ?? null).toBeNull();
      const nextH1Leg = undoBody.session.itinerary?.riders.find((rp) => rp.riderId === r1.riderId)
        ?.legs[0];
      expect(nextH1Leg?.departureSec).toBeGreaterThanOrEqual(twoHoursLaterSec);

      // Also guard LIKELY_ARRIVED UNDO_TRANSFER long after final train ended
      const h2Leg = undoBody.session.itinerary?.riders.find((rp) => rp.riderId === r2.riderId)
        ?.legs[0] ?? sess.itinerary!.riders.find((rp) => rp.riderId === r2.riderId)!.legs[0]!;
      const curSess = h.sessionStore.get(code, h.getNow())!;
      h.sessionStore.save({
        ...curSess,
        expiresAtMs: h.getNow() + 14_400_000,
        riders: curSess.riders.map((r) =>
          r.id === r2.riderId
            ? {
                ...r,
                progress: "LIKELY_ARRIVED",
                boardedTripId: h2Leg.tripId,
                departedLegTripId: h2Leg.tripId,
              }
            : r,
        ),
      });
      h.setNow(serviceClockToEpochSec({ serviceDate, timeSec: h2Leg.arrivalSec + 5400 }) * 1000);
      const staleUndo = await fetch(`${h.baseUrl}/v1/sync/${code}/riders/${r2.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r2.riderToken },
        body: JSON.stringify({ action: "UNDO_TRANSFER" }),
      });
      expect(staleUndo.status).toBe(409);
    } finally {
      await h.dispose();
    }
  });
});
