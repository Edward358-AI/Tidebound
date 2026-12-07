import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { deriveTrainPositions, EMPTY_OVERLAY, serviceClockToEpochSec } from "@tidebound/bart-math";
import express from "express";
import { io as createClient, type Socket } from "socket.io-client";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../config";
import { createV1Router } from "../routes/v1";
import { createBackendServer } from "../server";
import { getStaticData } from "../static-data";
import { InMemorySessionStore } from "../stores/session-store";
import { InMemorySnapshotStore } from "../stores/snapshot-store";
import { findActiveWeekday } from "../test-helpers";
import { attachRealtime } from "./socket";

function waitForEvent<T>(socket: Socket, event: string, timeoutMs = 4_000): Promise<T> {
  const timeoutErr = new Error(`Timed out waiting for socket event "${event}"`);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(timeoutErr);
    }, timeoutMs);
    const handler = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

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

describe("socket.io realtime sync & train tracking", () => {
  const staticData = getStaticData();
  const serviceDate = findActiveWeekday(staticData);
  const nowSec = 8 * 3600 + 30 * 60;
  const baseEpochMs = serviceClockToEpochSec({ serviceDate, timeSec: nowSec }) * 1000;

  it("delivers PLANNED, ADJUSTED, and BROKEN sync updates to two clients plus train:position pushes", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });

    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    let c1: Socket | undefined;
    let c2: Socket | undefined;

    try {
      // 1. Create & join sync session via REST (ROCK + 19TH -> EMBR)
      const createRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK", destination: "EMBR" }),
      });
      const { session, riderToken } = (await createRes.json()) as {
        session: { code: string };
        riderToken: string;
      };
      const code = session.code;

      await fetch(`${baseUrl}/v1/sync/${code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "19TH" }),
      });

      // 2. Connect two socket.io clients and subscribe both to the sync room
      c1 = createClient(baseUrl, { transports: ["websocket"] });
      c2 = createClient(baseUrl, { transports: ["websocket"] });
      await Promise.all([waitForConnect(c1), waitForConnect(c2)]);

      const state1P = waitForEvent<{ session: { code: string } }>(c1, "sync:state");
      const state2P = waitForEvent<{ session: { code: string } }>(c2, "sync:state");
      c1.emit("sync:subscribe", { code });
      c2.emit("sync:subscribe", { code });
      const [state1, state2] = await Promise.all([state1P, state2P]);
      expect(state1.session.code).toBe(code);
      expect(state2.session.code).toBe(code);

      // 3. Plan sync via REST -> both clients receive PLANNED broadcast
      const planned1P = waitForEvent<{
        event: string;
        itinerary: { sharedTripId: string; kind: string };
      }>(c1, "sync:update");
      const planned2P = waitForEvent<{
        event: string;
        itinerary: { sharedTripId: string; kind: string };
      }>(c2, "sync:update");

      const planRes = await fetch(`${baseUrl}/v1/sync/${code}/plan`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": riderToken },
        body: JSON.stringify({}),
      });
      expect(planRes.status).toBe(200);

      const [planned1, planned2] = await Promise.all([planned1P, planned2P]);
      expect(planned1.event).toBe("PLANNED");
      expect(planned2.event).toBe("PLANNED");
      const sharedTripId = planned1.itinerary.sharedTripId;
      expect(sharedTripId).toBeTruthy();
      expect(planned2.itinerary.sharedTripId).toBe(sharedTripId);

      // 4. Simulate an unrelated ETD poll (same overlay reference) -> must NOT emit or reset state
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        etdUpdatedAtMs: currentMs,
      }));

      // Simulate a 2-minute delay in SnapshotStore -> both clients receive ADJUSTED
      const adj1P = waitForEvent<{
        event: string;
        planChanged: boolean;
        maxTimeShiftSec: number;
      }>(c1, "sync:update");
      const adj2P = waitForEvent<{
        event: string;
        planChanged: boolean;
        maxTimeShiftSec: number;
      }>(c2, "sync:update");

      currentMs += 10_000;
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        overlay: {
          updatedAtMs: currentMs,
          trips: {
            [sharedTripId]: { tripId: sharedTripId, serviceDate, delaySec: 120 },
          },
        },
      }));

      const [adj1, adj2] = await Promise.all([adj1P, adj2P]);
      expect(adj1.event).toBe("ADJUSTED");
      expect(adj2.event).toBe("ADJUSTED");
      expect(adj1.maxTimeShiftSec).toBe(120);

      // 5. Simulate trip cancellation -> both clients receive BROKEN with replacement itinerary
      const brk1P = waitForEvent<{
        event: string;
        reasons: Array<{ kind: string }>;
        itinerary: { sharedTripId: string } | null;
      }>(c1, "sync:update");
      const brk2P = waitForEvent<{
        event: string;
        reasons: Array<{ kind: string }>;
        itinerary: { sharedTripId: string } | null;
      }>(c2, "sync:update");

      currentMs += 10_000;
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        overlay: {
          updatedAtMs: currentMs,
          trips: {
            [sharedTripId]: { tripId: sharedTripId, serviceDate, canceled: true },
          },
        },
      }));

      const [brk1, brk2] = await Promise.all([brk1P, brk2P]);
      expect(brk1.event).toBe("BROKEN");
      expect(brk2.event).toBe("BROKEN");
      expect(brk1.reasons[0]?.kind).toBe("TRIP_CANCELED");
      expect(brk1.itinerary?.sharedTripId).toBeTruthy();
      expect(brk1.itinerary?.sharedTripId).not.toBe(sharedTripId);

      // Once BROKEN, subsequent snapshot updates must not re-broadcast BROKEN every poll
      let extraSyncUpdates = 0;
      c1.on("sync:update", () => {
        extraSyncUpdates++;
      });

      // 6. Subscribe c1 to follow an active train and verify live position push on snapshot update
      const activeTrains = deriveTrainPositions(staticData, EMPTY_OVERLAY, new Date(currentMs));
      const followedTripId = activeTrains[0]!.tripId;

      const initPosP = waitForEvent<{
        tripId: string;
        train: {
          delaySec: number;
          speedMps?: number;
          computedAtMs?: number;
          upcomingStops: Array<{ stationId: string; delaySec: number }>;
        } | null;
      }>(c1, "train:position");
      c1.emit("train:subscribe", { tripId: followedTripId });
      const initPos = await initPosP;
      expect(initPos.tripId).toBe(followedTripId);
      expect(initPos.train?.delaySec).toBe(0);
      expect(typeof initPos.train?.speedMps).toBe("number");
      expect(initPos.train?.computedAtMs).toBe(currentMs);
      expect(initPos.train?.upcomingStops.length).toBeGreaterThan(0);

      const nextPosP = waitForEvent<{
        tripId: string;
        train: {
          delaySec: number;
          upcomingStops: Array<{ stationId: string; delaySec: number }>;
        } | null;
      }>(c1, "train:position");
      currentMs += 10_000;
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        overlay: {
          updatedAtMs: currentMs,
          trips: {
            ...cur.overlay.trips,
            [followedTripId]: { tripId: followedTripId, serviceDate, delaySec: 180 },
          },
        },
      }));
      const nextPos = await nextPosP;
      expect(nextPos.tripId).toBe(followedTripId);
      expect(nextPos.train?.delaySec).toBe(180);
      expect(nextPos.train?.upcomingStops[0]?.delaySec).toBe(180);
      expect(extraSyncUpdates).toBe(0);

      // Verify REST GET /v1/sync/:code preserves brokenReplacementItinerary across page refreshes
      const brokenRes = await fetch(`${baseUrl}/v1/sync/${code}`);
      expect(brokenRes.status).toBe(200);
      const brokenBody = (await brokenRes.json()) as {
        session: { status: string; brokenReplacementItinerary: { sharedTripId: string } | null };
      };
      expect(brokenBody.session.status).toBe("BROKEN");
      expect(brokenBody.session.brokenReplacementItinerary?.sharedTripId).toBe(
        brk1.itinerary?.sharedTripId,
      );
    } finally {
      c1?.disconnect();
      c2?.disconnect();
      await server.close();
    }
  });

  it("emits heldSec and heldSinceMs on train:position when a subscribed train stalls", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });

    let client: Socket | undefined;
    try {
      const port = await server.start(0);
      const candidate = deriveTrainPositions(staticData, EMPTY_OVERLAY, new Date(currentMs)).find(
        (t) => t.status === "IN_TRANSIT" && t.etaNextSec >= 180 && t.lineId !== "grey",
      )!;
      expect(candidate).toBeDefined();

      const t0 = currentMs;
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        overlay: {
          updatedAtMs: currentMs,
          trips: { [candidate.tripId]: { tripId: candidate.tripId, serviceDate, delaySec: 0 } },
        },
      }));

      client = createClient(`http://127.0.0.1:${port}`, { transports: ["websocket"] });
      await waitForConnect(client);

      const initPosP = waitForEvent<{
        tripId: string;
        train: { heldSec?: number; heldSinceMs?: number } | null;
      }>(client, "train:position");
      client.emit("train:subscribe", { tripId: candidate.tripId });
      const initPos = await initPosP;
      expect(initPos.train?.heldSec).toBeUndefined();

      const heldPosP = waitForEvent<{
        tripId: string;
        train: { heldSec?: number; heldSinceMs?: number } | null;
      }>(client, "train:position");
      currentMs += 300_000;
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        overlay: {
          updatedAtMs: currentMs,
          trips: { [candidate.tripId]: { tripId: candidate.tripId, serviceDate, delaySec: 300 } },
        },
      }));

      const heldPos = await heldPosP;
      expect(heldPos.tripId).toBe(candidate.tripId);
      expect(heldPos.train?.heldSec).toBe(300);
      expect(heldPos.train?.heldSinceMs).toBe(t0);
    } finally {
      client?.disconnect();
      await server.close();
    }
  });

  it("broadcasts RIDER_JOINED, RIDER_KICKED, and ROOM_ENDED updates to connected clients", async () => {
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off" }),
      staticData,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    let c1: Socket | undefined;
    try {
      const created = (await (
        await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Host" }),
        })
      ).json()) as { session: { code: string }; riderToken: string };
      const code = created.session.code;

      c1 = createClient(baseUrl, { transports: ["websocket"] });
      await waitForConnect(c1);
      const initState = waitForEvent<{ session: { code: string } }>(c1, "sync:state");
      c1.emit("sync:subscribe", { code });
      await initState;

      const joinedP = waitForEvent<{ event: string; session: { riders: unknown[] } }>(
        c1,
        "sync:update",
      );
      await fetch(`${baseUrl}/v1/sync/${code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "19TH", label: "Guest" }),
      });
      const joinedEvt = await joinedP;
      expect(joinedEvt.event).toBe("RIDER_JOINED");
      expect(joinedEvt.session.riders).toHaveLength(2);

      const kickedP = waitForEvent<{ event: string; kickedRiderId?: string }>(c1, "sync:update");
      await fetch(`${baseUrl}/v1/sync/${code}/riders/rider-2`, {
        method: "DELETE",
        headers: { "x-rider-token": created.riderToken },
      });
      const kickedEvt = await kickedP;
      expect(kickedEvt.event).toBe("RIDER_KICKED");
      expect(kickedEvt.kickedRiderId).toBe("rider-2");

      const endedP = waitForEvent<{ event: string }>(c1, "sync:update");
      await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "DELETE",
        headers: { "x-rider-token": created.riderToken },
      });
      const endedEvt = await endedP;
      expect(endedEvt.event).toBe("ROOM_ENDED");
    } finally {
      c1?.disconnect();
      await server.close();
    }
  });

  it("drives boarding prompts, ASSUMED_MISSED auto-commit, host nudge rate limits, and NO_SERVICE_REMAINING recovery", async () => {
    let currentMs = baseEpochMs;
    const sessionStore = new InMemorySessionStore({ nowMs: () => currentMs });
    const snapshotStore = new InMemorySnapshotStore();
    const broadcastRef: { fn?: Parameters<typeof createV1Router>[0]["onSessionPlanned"] } = {};

    const app = express();
    app.use(express.json());
    app.use(
      "/v1",
      createV1Router({
        staticData,
        snapshotStore,
        sessionStore,
        sessionTtlMs: 14_400_000,
        nowMs: () => currentMs,
        onSessionPlanned: (s, snap, meta) => broadcastRef.fn?.(s, snap, meta),
      }),
    );
    const httpServer = createServer(app);
    const realtime = attachRealtime(httpServer, {
      staticData,
      snapshotStore,
      sessionStore,
      corsOrigin: true,
      nowMs: () => currentMs,
      progressIntervalMs: 600_000,
    });
    broadcastRef.fn = realtime.broadcastPlanned;

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    let client: Socket | undefined;

    try {
      const created = (await (
        await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Alex" }),
        })
      ).json()) as { session: { code: string }; riderId: string; riderToken: string };
      const code = created.session.code;

      const joined = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "19TH", label: "Sam" }),
        })
      ).json()) as {
        session: {
          itinerary: {
            riders: Array<{
              riderId: string;
              legs: Array<{ tripId: string; departureSec: number }>;
            }>;
          };
        };
        riderId: string;
        riderToken: string;
      };

      client = createClient(baseUrl, { transports: ["websocket"] });
      await waitForConnect(client);
      const initP = waitForEvent(client, "sync:state");
      client.emit("sync:subscribe", { code });
      await initP;

      const samDepSec = joined.session.itinerary.riders.find((r) => r.riderId === joined.riderId)!
        .legs[0]!.departureSec;
      const samTripId = joined.session.itinerary.riders.find((r) => r.riderId === joined.riderId)!
        .legs[0]!.tripId;

      // Advance into BOARDING_PROMPT window (2 min before departure)
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: samDepSec - 120 }) * 1000;
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "BOARDED" }),
      });

      const boardingPromptP = waitForEvent<{
        event: string;
        session: { riders: Array<{ id: string; progress?: string }> };
      }>(client, "sync:update");
      realtime.evaluateNow();
      const boardingEvt = await boardingPromptP;
      expect(boardingEvt.event).toBe("RIDER_PROGRESS");
      expect(boardingEvt.session.riders.find((r) => r.id === joined.riderId)?.progress).toBe(
        "BOARDING_PROMPT",
      );

      // Advance past departure +2m -> ASSUMED_MISSED + standbyItinerary computed
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: samDepSec + 130 }) * 1000;
      const assumedP = waitForEvent<{
        event: string;
        session: {
          riders: Array<{
            id: string;
            progress?: string;
            assumedMissedTripId?: string | null;
            carPosition?: unknown;
            liveTrainStatus?: { trainLength?: number } | null;
          }>;
          standbyItinerary?: unknown;
        };
      }>(client, "sync:update");
      // Preserve Alex's trainLength & set a transient carPosition on Sam before commitMissed clears it
      const preCommitSession = sessionStore.get(code, currentMs)!;
      sessionStore.save({
        ...preCommitSession,
        riders: preCommitSession.riders.map((r) =>
          r.id === created.riderId
            ? {
                ...r,
                liveTrainStatus: r.liveTrainStatus
                  ? { ...r.liveTrainStatus, trainLength: 8 }
                  : {
                      tripId: samTripId,
                      lineId: "yellow",
                      headsign: "SFO",
                      status: "IN_TRANSIT",
                      nextStationId: "19TH",
                      etaNextSec: samDepSec + 60,
                      delaySec: 0,
                      trainLength: 8,
                    },
              }
            : { ...r, carPosition: { mode: "zone", value: "front" } },
        ),
      });
      realtime.evaluateNow();
      const assumedEvt = await assumedP;
      expect(assumedEvt.session.riders.find((r) => r.id === joined.riderId)?.progress).toBe(
        "ASSUMED_MISSED",
      );
      expect(
        assumedEvt.session.riders.find((r) => r.id === created.riderId)?.liveTrainStatus
          ?.trainLength,
      ).toBe(8);
      expect(
        assumedEvt.session.riders.find((r) => r.id === joined.riderId)?.assumedMissedTripId,
      ).toBe(samTripId);
      expect(assumedEvt.session.standbyItinerary).toBeTruthy();

      // Host nudge allowed during ASSUMED_MISSED; second immediate nudge rate-limited (429)
      const nudgeEventP = waitForEvent<{ nudgedRiderId?: string; nudgedByLabel?: string }>(
        client,
        "sync:update",
      );
      const nudge1 = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/nudge`, {
        method: "POST",
        headers: { "x-rider-token": created.riderToken },
      });
      expect(nudge1.status).toBe(200);
      const nudgeEvt = await nudgeEventP;
      expect(nudgeEvt.nudgedRiderId).toBe(joined.riderId);
      expect(nudgeEvt.nudgedByLabel).toBe("Alex");

      const nudge2 = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/nudge`, {
        method: "POST",
        headers: { "x-rider-token": created.riderToken },
      });
      expect(nudge2.status).toBe(429);

      // Advance past 75s grace period -> auto-commits next-train plan and clears stale carPosition
      currentMs += 80_000;
      const commitP = waitForEvent<{
        session: {
          riders: Array<{ id: string; progress?: string; carPosition?: unknown }>;
          itinerary: { riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }> };
        };
      }>(client, "sync:update");
      realtime.evaluateNow();
      const commitEvt = await commitP;
      expect(
        commitEvt.session.riders.find((r) => r.id === joined.riderId)?.carPosition ?? null,
      ).toBeNull();
      expect(
        commitEvt.session.itinerary.riders.find((r) => r.riderId === joined.riderId)?.legs[0]
          ?.tripId,
      ).not.toBe(samTripId);

      // Simulate went-dark end-of-service miss -> applyWentDarkOrBroken emits NO_SERVICE_REMAINING automatically,
      // then recovers to SYNC_OK when service returns on 60s re-eval.
      const beforeDarkSession = sessionStore.get(code, currentMs)!;
      const lateClockSec = 25 * 3600; // past end of service day
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: lateClockSec }) * 1000;
      sessionStore.save({
        ...beforeDarkSession,
        expiresAtMs: currentMs + 3_600_000,
        lastSnapshotVersion: snapshotStore.get().version,
        riders: beforeDarkSession.riders.map((r) =>
          r.id === joined.riderId
            ? {
                ...r,
                progress: "ASSUMED_MISSED",
                assumedMissedAtMs: currentMs - 90_000,
                assumedMissedTripId: samTripId,
              }
            : r,
        ),
      });
      const wentDarkP = waitForEvent<{ event: string; session: { status: string } }>(
        client,
        "sync:update",
      );
      realtime.evaluateNow();
      const wentDarkEvt = await wentDarkP;
      expect(wentDarkEvt.event).toBe("NO_SERVICE_REMAINING");
      expect(wentDarkEvt.session.status).toBe("NO_SERVICE_REMAINING");

      // Advance clock back to active daytime service + past 60s re-eval cooldown -> recovers cleanly
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: samDepSec + 300 }) * 1000;
      const darkSession = sessionStore.get(code, currentMs)!;
      sessionStore.save({
        ...darkSession,
        riders: darkSession.riders.map((r) => ({ ...r, earliestDepartureSec: undefined })),
        lastReevalAtMs: currentMs - 65_000,
      });
      const recoveredP = waitForEvent<{ event: string; session: { status: string } }>(
        client,
        "sync:update",
      );
      realtime.evaluateNow();
      const recoveredEvt = await recoveredP;
      expect(recoveredEvt.event).toBe("PLANNED");
      expect(recoveredEvt.session.status).toBe("SYNC_OK");
    } finally {
      client?.disconnect();
      await realtime.dispose();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("latches departedLegTripId when ETD hits Leaving on 10s tick and preserves it after ETD drops", async () => {
    let currentMs = baseEpochMs;
    const snapshotStore = new InMemorySnapshotStore();
    const sessionStore = new InMemorySessionStore();
    const broadcastRef: { fn?: typeof realtime.broadcastPlanned } = {};

    const app = express();
    app.use(express.json());
    app.use(
      "/v1",
      createV1Router({
        staticData,
        snapshotStore,
        sessionStore,
        sessionTtlMs: 14_400_000,
        nowMs: () => currentMs,
        onSessionPlanned: (s, snap, meta) => broadcastRef.fn?.(s, snap, meta),
      }),
    );
    const httpServer = createServer(app);
    const realtime = attachRealtime(httpServer, {
      staticData,
      snapshotStore,
      sessionStore,
      corsOrigin: true,
      nowMs: () => currentMs,
      progressIntervalMs: 600_000,
    });
    broadcastRef.fn = realtime.broadcastPlanned;

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    let client: Socket | undefined;

    try {
      const created = (await (
        await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Alex" }),
        })
      ).json()) as {
        session: { code: string };
        riderId: string;
        riderToken: string;
      };
      const code = created.session.code;
      const joined = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "19TH", label: "Sam" }),
        })
      ).json()) as {
        session: {
          itinerary: {
            riders: Array<{
              riderId: string;
              legs: Array<{
                tripId: string;
                lineId: string;
                departureSec: number;
                originPlatformCode: string;
              }>;
            }>;
          };
        };
      };

      const alexLeg = joined.session.itinerary.riders.find((r) => r.riderId === created.riderId)!
        .legs[0]!;

      client = createClient(baseUrl, { transports: ["websocket"] });
      await waitForConnect(client);
      const initP = waitForEvent(client, "sync:state");
      client.emit("sync:subscribe", { code });
      await initP;

      // Alex taps BOARDED 3 minutes early while ETD says 3 min -> departedLegTripId stays null
      currentMs =
        serviceClockToEpochSec({ serviceDate, timeSec: alexLeg.departureSec - 180 }) * 1000;
      snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        overlay: {
          updatedAtMs: currentMs,
          trips: { [alexLeg.tripId]: { tripId: alexLeg.tripId, serviceDate, delaySec: 0 } },
        },
        etdByStation: {
          ROCK: [
            {
              destinationStationId: "SFIA",
              destinationName: "SF Airport",
              minutes: 3,
              isLeaving: false,
              platformCode: alexLeg.originPlatformCode,
              lineId: alexLeg.lineId,
            },
          ],
        },
      }));
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: alexLeg.tripId }),
      });
      expect(
        sessionStore.get(code, currentMs)?.riders.find((r) => r.id === created.riderId)
          ?.departedLegTripId ?? null,
      ).toBeNull();

      // Train hits Leaving at ROCK -> 10s tick latches departedLegTripId = alexLeg.tripId
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: alexLeg.departureSec }) * 1000;
      snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        etdByStation: {
          ROCK: [
            {
              destinationStationId: "SFIA",
              destinationName: "SF Airport",
              minutes: 0,
              isLeaving: true,
              platformCode: alexLeg.originPlatformCode,
              lineId: alexLeg.lineId,
            },
          ],
        },
      }));
      const latchP = waitForEvent<{
        event: string;
        session: { riders: Array<{ id: string; departedLegTripId?: string | null }> };
      }>(client, "sync:update");
      realtime.evaluateNow();
      const latchEvt = await latchP;
      expect(latchEvt.session.riders.find((r) => r.id === created.riderId)?.departedLegTripId).toBe(
        alexLeg.tripId,
      );

      // ETD drops Leaving on next poll -> departedLegTripId remains latched
      currentMs += 15_000;
      snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        etdByStation: { ROCK: [] },
      }));
      realtime.evaluateNow();
      expect(
        sessionStore.get(code, currentMs)?.riders.find((r) => r.id === created.riderId)
          ?.departedLegTripId,
      ).toBe(alexLeg.tripId);
    } finally {
      client?.disconnect();
      await realtime.dispose();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("clamps stale unboarded earliestDepartureSec on BROKEN recovery so waiting riders never receive already-departed trains", async () => {
    let currentMs = baseEpochMs;
    const snapshotStore = new InMemorySnapshotStore();
    const sessionStore = new InMemorySessionStore({ nowMs: () => currentMs });
    const broadcastRef: { fn?: typeof realtime.broadcastPlanned } = {};

    const app = express();
    app.use(express.json());
    app.use(
      "/v1",
      createV1Router({
        staticData,
        snapshotStore,
        sessionStore,
        sessionTtlMs: 14_400_000,
        nowMs: () => currentMs,
        onSessionPlanned: (s, snap, meta) => broadcastRef.fn?.(s, snap, meta),
      }),
    );
    const httpServer = createServer(app);
    const realtime = attachRealtime(httpServer, {
      staticData,
      snapshotStore,
      sessionStore,
      nowMs: () => currentMs,
      progressIntervalMs: 60_000,
    });
    broadcastRef.fn = realtime.broadcastPlanned;

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    let client: Socket | undefined;

    try {
      const created = (await (
        await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Alex" }),
        })
      ).json()) as { session: { code: string }; riderId: string; riderToken: string };
      const code = created.session.code;

      const joined = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "19TH", label: "Sam" }),
        })
      ).json()) as {
        session: {
          itinerary: {
            riders: Array<{
              riderId: string;
              legs: Array<{ tripId: string; departureSec: number }>;
            }>;
          };
        };
        riderId: string;
        riderToken: string;
      };

      const samLeg = joined.session.itinerary.riders.find((r) => r.riderId === joined.riderId)!
        .legs[0]!;
      const alexLeg = joined.session.itinerary.riders.find((r) => r.riderId === created.riderId)!
        .legs[0]!;

      client = createClient(baseUrl, { transports: ["websocket"] });
      await waitForConnect(client);
      const initP = waitForEvent(client, "sync:state");
      client.emit("sync:subscribe", { code });
      await initP;

      // Alex boards early; Sam has a stale earliestDepartureSec in the past while room is BROKEN 10 minutes later
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: alexLeg.tripId }),
      });

      const laterClockSec = samLeg.departureSec + 180;
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: laterClockSec }) * 1000;
      const cur = sessionStore.get(code, currentMs)!;
      sessionStore.save({
        ...cur,
        status: "BROKEN",
        lastReevalAtMs: currentMs - 65_000,
        riders: cur.riders.map((r) =>
          r.id === joined.riderId
            ? {
                ...r,
                progress: "WAITING",
                earliestDepartureSec: samLeg.departureSec - 120,
              }
            : r,
        ),
      });

      const recoveredP = waitForEvent<{
        event: string;
        session: {
          status: string;
          riders: Array<{ id: string; progress?: string; boardedTripId?: string | null }>;
          itinerary: {
            riders: Array<{
              riderId: string;
              legs: Array<{ tripId: string; departureSec: number }>;
            }>;
          } | null;
        };
      }>(client, "sync:update");
      realtime.evaluateNow();
      const rec = await recoveredP;
      expect(rec.session.status).toBe("SYNC_OK");
      expect(rec.session.itinerary).not.toBeNull();
      const recoveredSamLeg0 = rec.session.itinerary!.riders.find(
        (rp) => rp.riderId === joined.riderId,
      )?.legs[0];
      expect(recoveredSamLeg0?.departureSec).toBeGreaterThanOrEqual(laterClockSec);
      const recoveredAlex = rec.session.riders.find((r) => r.id === created.riderId)!;
      expect(recoveredAlex.progress).toBe("BOARDED");
      expect(recoveredAlex.boardedTripId).toBe(alexLeg.tripId);
    } finally {
      client?.disconnect();
      await realtime.dispose();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("does not silently unboard boarded riders onto WAITING when an unattended waiting rider auto-misses into a split transfer", async () => {
    let currentMs = baseEpochMs;
    const snapshotStore = new InMemorySnapshotStore();
    const sessionStore = new InMemorySessionStore({ nowMs: () => currentMs });
    const broadcastRef: { fn?: typeof realtime.broadcastPlanned } = {};

    const app = express();
    app.use(express.json());
    app.use(
      "/v1",
      createV1Router({
        staticData,
        snapshotStore,
        sessionStore,
        sessionTtlMs: 14_400_000,
        nowMs: () => currentMs,
        onSessionPlanned: (s, snap, meta) => broadcastRef.fn?.(s, snap, meta),
      }),
    );
    const httpServer = createServer(app);
    const realtime = attachRealtime(httpServer, {
      staticData,
      snapshotStore,
      sessionStore,
      nowMs: () => currentMs,
      progressIntervalMs: 60_000,
    });
    broadcastRef.fn = realtime.broadcastPlanned;

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    let client: Socket | undefined;

    try {
      // G1 PITT & G2 CONC share direct Yellow Y1 -> EMBR; G3 DELN takes Red R1 -> MCAR -> Y1
      const created = (await (
        await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            origin: "PITT",
            destination: "EMBR",
            nexusHint: "MCAR",
            label: "G1",
            padding: { minMinutes: 2, maxMinutes: 25 },
          }),
        })
      ).json()) as { session: { code: string }; riderId: string; riderToken: string };
      const code = created.session.code;

      const j2 = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "CONC", label: "G2" }),
        })
      ).json()) as { riderId: string; riderToken: string };

      const j3 = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "DELN", label: "G3" }),
        })
      ).json()) as {
        session: {
          itinerary: {
            riders: Array<{
              riderId: string;
              legs: Array<{ tripId: string; departureSec: number }>;
            }>;
          };
        };
        riderId: string;
        riderToken: string;
      };

      const g1Plan0 = j3.session.itinerary.riders.find((r) => r.riderId === created.riderId)!;
      const g2Plan0 = j3.session.itinerary.riders.find((r) => r.riderId === j2.riderId)!;
      expect(g1Plan0.legs).toHaveLength(1);
      const g1Leg = g1Plan0.legs[0]!;
      const g2Leg = g2Plan0.legs[0]!;
      const g3Leg = j3.session.itinerary.riders.find((r) => r.riderId === j3.riderId)!.legs[0]!;
      const sharedTripId = g1Leg.tripId;
      expect(g2Leg.tripId).toBe(sharedTripId);

      client = createClient(baseUrl, { transports: ["websocket"] });
      await waitForConnect(client);
      const initP = waitForEvent(client, "sync:state");
      client.emit("sync:subscribe", { code });
      await initP;

      // G1 and G2 board inside their 10-minute boarding windows; G3 leaves ASHB unattended
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: g1Leg.departureSec - 60 }) * 1000;
      const b1 = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: sharedTripId }),
      });
      expect(b1.status).toBe(200);
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: g2Leg.departureSec - 60 }) * 1000;
      const b2 = await fetch(`${baseUrl}/v1/sync/${code}/riders/${j2.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": j2.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: sharedTripId }),
      });
      expect(b2.status).toBe(200);

      // Trigger G3 ASSUMED_MISSED then commit auto-miss synchronously via evaluateNow()
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: g3Leg.departureSec + 130 }) * 1000;
      realtime.evaluateNow();
      const assumed = sessionStore.get(code, currentMs)!;
      expect(assumed.riders.find((r) => r.id === j3.riderId)?.progress).toBe("ASSUMED_MISSED");
      currentMs += 80_000;
      realtime.evaluateNow();
      const committed = sessionStore.get(code, currentMs)!;
      expect(committed.status).toBe("ADJUSTED");
      expect(committed.itinerary).not.toBeNull();

      const g1AfterMiss = committed.itinerary!.riders.find(
        (rp) => rp.riderId === created.riderId,
      )!;
      expect(g1AfterMiss.legs.length).toBeGreaterThanOrEqual(2);
      // Advance past the newly invented transfer station arrival without G1 or G2 tapping anything
      const transferArrSec = g1AfterMiss.legs[0]!.arrivalSec;
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: transferArrSec + 45 }) * 1000;
      realtime.evaluateNow();
      const afterPass = sessionStore.get(code, currentMs)!;
      const g1State = afterPass.riders.find((r) => r.id === created.riderId)!;
      const g2State = afterPass.riders.find((r) => r.id === j2.riderId)!;
      expect(g1State.boardedTripId).toBe(sharedTripId);
      expect(g2State.boardedTripId).toBe(sharedTripId);
      expect(g1State.progress).toBe("ARRIVAL_PROMPT");
      expect(g2State.progress).toBe("ARRIVAL_PROMPT");
      expect(g1State.activeLegIndex).toBe(0);
      expect(g2State.activeLegIndex).toBe(0);
    } finally {
      client?.disconnect();
      await realtime.dispose();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
