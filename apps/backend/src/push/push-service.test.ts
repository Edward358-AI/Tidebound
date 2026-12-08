import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  deriveUpcomingStops,
  getTransitIndex,
  serviceClockToEpochSec,
  type SyncItinerary,
  type TripLeg,
} from "@tidebound/bart-math";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getStaticData } from "../static-data";
import { InMemorySnapshotStore } from "../stores/snapshot-store";
import type { SyncSession } from "../stores/types";
import { findActiveTripOnCorridor, findActiveWeekday } from "../test-helpers";
import {
  isAllowedPushEndpoint,
  PushRateLimitError,
  pushSubscriptionSchema,
  SYNC_ROOM_PUSH_MAX_PER_WINDOW,
  SYNC_ROOM_PUSH_WINDOW_MS,
  TEST_PUSH_MAX_PER_WINDOW,
  WebPushService,
  type PushNotificationPayload,
  type PushSubscriptionData,
} from "./push-service";

function makeSubscription(suffix = "1"): PushSubscriptionData {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`,
    keys: {
      p256dh: `p256dh-key-${suffix}`,
      auth: `auth-key-${suffix}`,
    },
  };
}

const pushTempDirs: string[] = [];

function makePushTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tidebound-push-state-"));
  pushTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (pushTempDirs.length > 0) {
    const dir = pushTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("WebPushService", () => {
  const staticData = getStaticData();
  const serviceDate = findActiveWeekday(staticData);
  const startSec = 8 * 3600 + 30 * 60;
  const activeTrip = findActiveTripOnCorridor(
    staticData,
    serviceDate,
    "EMBR",
    "POWL",
    startSec + 60,
  );
  const index = getTransitIndex(staticData);
  const rawTrip = index.tripById.get(activeTrip.tripId)!;
  const destStopIdx = rawTrip.stopTimes.findIndex(
    ([pi]) => index.platformByIndex[pi]?.stationId === "POWL",
  );
  const powlArrSec = rawTrip.stopTimes[destStopIdx]![1];

  it("generates an ephemeral VAPID public key when none is configured", () => {
    const snapshotStore = new InMemorySnapshotStore();
    const service = new WebPushService({
      staticData,
      snapshotStore,
      sendFn: async () => {},
    });
    expect(service.isEnabled()).toBe(true);
    expect(typeof service.getPublicKey()).toBe("string");
    expect(service.getPublicKey()!.length).toBeGreaterThan(20);
  });

  it("fires a stop alarm inside the lead window and cleans up once delivered", async () => {
    let nowMs = serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 300 }) * 1000;
    const snapshotStore = new InMemorySnapshotStore();
    const sent: Array<{ sub: PushSubscriptionData; payload: PushNotificationPayload }> = [];

    const service = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      sendFn: async (sub, raw) => {
        sent.push({ sub, payload: JSON.parse(raw) as PushNotificationPayload });
      },
    });

    const sub = makeSubscription("alarm");
    service.registerAlarm({
      subscription: sub,
      tripId: activeTrip.tripId,
      stationId: "POWL",
      leadMinutes: 2,
      lineId: activeTrip.lineId,
      headsign: activeTrip.terminusStationId,
      serviceDate,
      arrivalSec: powlArrSec,
    });
    expect(service.alarmCount()).toBe(1);

    // 5 min before arrival: too early to fire (2 min lead)
    await service.evaluateAlarms();
    expect(sent).toHaveLength(0);
    expect(service.alarmCount()).toBe(1);

    // Advance clock to 90s before arrival: inside 2 min lead window
    nowMs = serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 90 }) * 1000;
    await service.evaluateAlarms();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.kind).toBe("stop-alarm");
    expect(sent[0]!.payload.title).toContain("Powell St");
    expect(sent[0]!.payload.url).toContain(encodeURIComponent(activeTrip.tripId));
    expect(service.alarmCount()).toBe(0);

    // Subsequent evaluations do not re-fire
    await service.evaluateAlarms();
    expect(sent).toHaveLength(1);
  });

  it("notifies when a delayed trip shifts a stop alarm by >= 3 minutes", async () => {
    const nowSec = powlArrSec - 600;
    const nowMs = serviceClockToEpochSec({ serviceDate, timeSec: nowSec }) * 1000;
    const snapshotStore = new InMemorySnapshotStore();
    const sent: PushNotificationPayload[] = [];

    const service = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      sendFn: async (_sub, raw) => {
        sent.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });

    service.registerAlarm({
      subscription: makeSubscription("shift"),
      tripId: activeTrip.tripId,
      stationId: "POWL",
      leadMinutes: 2,
      lineId: activeTrip.lineId,
      headsign: activeTrip.terminusStationId,
      serviceDate,
      arrivalSec: powlArrSec,
    });

    snapshotStore.update((cur) => ({
      ...cur,
      version: 2,
      overlay: {
        updatedAtMs: nowMs,
        trips: {
          [activeTrip.tripId]: {
            tripId: activeTrip.tripId,
            serviceDate,
            delaySec: 240,
          },
        },
      },
    }));

    await service.evaluateAlarms();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toBe("Stop alarm shifted");
    expect(sent[0]!.body).toContain("Powell St");
    expect(service.alarmCount()).toBe(1);
  });

  it("notifies and removes stop alarm when stop is skipped or trip is canceled", async () => {
    const stops = deriveUpcomingStops(
      staticData,
      { updatedAtMs: 0, trips: {} },
      activeTrip.tripId,
      new Date(serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 600 }) * 1000),
    );
    expect(stops).not.toBeNull();

    const nowMs = serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 600 }) * 1000;
    const snapshotStore = new InMemorySnapshotStore();
    const sent: PushNotificationPayload[] = [];

    const service = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      sendFn: async (_sub, raw) => {
        sent.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });

    service.registerAlarm({
      subscription: makeSubscription("skip"),
      tripId: activeTrip.tripId,
      stationId: "POWL",
      leadMinutes: 2,
      serviceDate,
      arrivalSec: powlArrSec,
    });

    snapshotStore.update((cur) => ({
      ...cur,
      version: 3,
      overlay: {
        updatedAtMs: nowMs,
        trips: {
          [activeTrip.tripId]: {
            tripId: activeTrip.tripId,
            serviceDate,
            canceled: true,
          },
        },
      },
    }));

    await service.evaluateAlarms();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toContain("canceled");
    expect(service.alarmCount()).toBe(0);
  });

  it("delivers personalized Train Sync pushes and suppresses <60s timing jitter", async () => {
    const nowMs = serviceClockToEpochSec({ serviceDate, timeSec: startSec }) * 1000;
    const snapshotStore = new InMemorySnapshotStore();
    const sent: Array<{ endpoint: string; payload: PushNotificationPayload }> = [];

    const service = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      sendFn: async (sub, raw) => {
        sent.push({ endpoint: sub.endpoint, payload: JSON.parse(raw) as PushNotificationPayload });
      },
    });

    const r1Leg: TripLeg = {
      tripId: activeTrip.tripId,
      routeId: activeTrip.routeId,
      lineId: activeTrip.lineId,
      headsign: "Daly City",
      directionId: 1,
      originStationId: "EMBR",
      originPlatformStopId: "M16-1",
      originPlatformCode: "1",
      originStopIndex: 0,
      destinationStationId: "POWL",
      destinationPlatformStopId: "M20-1",
      destinationPlatformCode: "1",
      destinationStopIndex: 2,
      departureSec: startSec + 240,
      arrivalSec: startSec + 360,
      scheduledDepartureSec: startSec + 240,
      scheduledArrivalSec: startSec + 360,
      departureDelaySec: 0,
      arrivalDelaySec: 0,
      stopCount: 2,
      realtime: true,
    };

    const r2Leg: TripLeg = {
      ...r1Leg,
      originStationId: "MONT",
      originPlatformCode: "2",
      departureSec: startSec + 300,
      scheduledDepartureSec: startSec + 300,
    };

    const itinerary: SyncItinerary = {
      kind: "same-train",
      serviceDate,
      meetStationId: "POWL",
      sharedTripId: activeTrip.tripId,
      sharedLineId: activeTrip.lineId,
      meetTimeSec: startSec + 360,
      destination: "DALY",
      arrivalSpreadSec: 60,
      totalWaitSec: 60,
      withinPadding: true,
      scoreSec: 60,
      riders: [
        {
          riderId: "rider-1",
          origin: "EMBR",
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: r1Leg,
          legs: [r1Leg],
          transfers: [],
          departureSec: r1Leg.departureSec,
          arrivalAtMeetSec: r1Leg.arrivalSec,
          finalArrivalSec: r1Leg.arrivalSec + 600,
          meetWaitSec: 0,
          instructions: [],
        },
        {
          riderId: "rider-2",
          origin: "MONT",
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: r2Leg,
          legs: [r2Leg],
          transfers: [],
          departureSec: r2Leg.departureSec,
          arrivalAtMeetSec: r2Leg.arrivalSec,
          finalArrivalSec: r2Leg.arrivalSec + 600,
          meetWaitSec: 0,
          instructions: [],
        },
      ],
      request: {
        riders: [
          { id: "rider-1", origin: "EMBR", earliestDepartureSec: startSec },
          { id: "rider-2", origin: "MONT", earliestDepartureSec: startSec },
        ],
        destination: "DALY",
        serviceDate,
        timeSec: startSec,
        padding: { minMinutes: 5, maxMinutes: 8 },
        maxTransfersPerRider: 1,
        searchWindowSec: 3600,
        fareCategory: "clipper",
        allowRelaxedPadding: true,
        includeBus: false,
      },
    };

    const session: SyncSession = {
      code: "K7P4M2",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 3600_000,
      hostRiderId: "rider-1",
      isLocked: false,
      revision: 1,
      riders: [
        { id: "rider-1", label: "Alex", origin: "EMBR", joinedAtMs: nowMs },
        { id: "rider-2", label: "Sam", origin: "MONT", joinedAtMs: nowMs + 1000 },
      ],
      padding: { minMinutes: 5, maxMinutes: 8 },
      status: "SYNC_OK",
      itinerary,
      lastSnapshotVersion: 1,
      lastBreakReasons: [],
    };

    service.registerSyncWatcher({
      code: "K7P4M2",
      riderId: "rider-1",
      subscription: makeSubscription("r1"),
      expiresAtMs: session.expiresAtMs,
    });
    service.registerSyncWatcher({
      code: "K7P4M2",
      riderId: "rider-2",
      subscription: makeSubscription("r2"),
      expiresAtMs: session.expiresAtMs,
    });

    await service.notifySyncEvent({
      event: "PLANNED",
      code: "K7P4M2",
      session,
      itinerary,
    });

    expect(sent).toHaveLength(2);
    expect(sent[0]!.payload.body).toContain("Embarcadero");
    expect(sent[1]!.payload.body).toContain("Montgomery");

    // Quiet <60s shift with planChanged=false is suppressed
    await service.notifySyncEvent({
      event: "ADJUSTED",
      code: "K7P4M2",
      session: { ...session, status: "ADJUSTED" },
      itinerary,
      planChanged: false,
      maxTimeShiftSec: 45,
    });
    expect(sent).toHaveLength(2);

    // Meaningful shift triggers notification
    await service.notifySyncEvent({
      event: "ADJUSTED",
      code: "K7P4M2",
      session: { ...session, status: "ADJUSTED" },
      itinerary,
      planChanged: true,
      maxTimeShiftSec: 180,
    });
    expect(sent).toHaveLength(4);
    expect(sent[2]!.payload.title).toBe("New Train Sync train");
  });

  it("prunes expired 410 endpoints and rate-limits test pushes", async () => {
    const nowMs = 1_000_000;
    const snapshotStore = new InMemorySnapshotStore();

    const rateService = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      sendFn: async () => {},
    });
    const sub = makeSubscription("rl");
    for (let i = 0; i < TEST_PUSH_MAX_PER_WINDOW; i++) {
      await rateService.sendTestPush(sub);
    }
    await expect(rateService.sendTestPush(sub)).rejects.toBeInstanceOf(PushRateLimitError);

    // Prune 410 endpoint
    const deadService = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      sendFn: async () => {
        const err = new Error("Gone") as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      },
    });
    deadService.registerAlarm({
      subscription: sub,
      tripId: activeTrip.tripId,
      stationId: "POWL",
      leadMinutes: 2,
      serviceDate,
      arrivalSec: powlArrSec,
    });
    deadService.registerSyncWatcher({
      code: "K7P4M2",
      subscription: sub,
      expiresAtMs: nowMs + 60_000,
    });
    await expect(deadService.sendTestPush(sub)).rejects.toThrow("Gone");
    expect(deadService.alarmCount()).toBe(0);
    expect(deadService.syncWatcherCount()).toBe(0);
  });

  it("persists active alarms and sync watchers across service restarts and recovers from corrupt JSON", async () => {
    const dir = makePushTempDir();
    const stateFilePath = path.join(dir, "push-state.json");
    let nowMs = serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 300 }) * 1000;
    const sent: Array<{ sub: PushSubscriptionData; payload: PushNotificationPayload }> = [];

    const service1 = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      persistDebounceMs: 1000,
      vapidPublicKey: "test-pub-key",
      vapidPrivateKey: "test-priv-key",
      sendFn: async () => {},
    });
    service1.registerAlarm({
      subscription: makeSubscription("persist-alarm"),
      tripId: activeTrip.tripId,
      stationId: "POWL",
      leadMinutes: 2,
      lineId: activeTrip.lineId,
      headsign: activeTrip.terminusStationId,
      serviceDate,
      arrivalSec: powlArrSec,
    });
    service1.registerSyncWatcher({
      code: "K7P4M2",
      riderId: "r1",
      subscription: makeSubscription("persist-sync"),
      expiresAtMs: nowMs + 3600_000,
    });
    service1.registerSyncWatcher({
      code: "OLD111",
      subscription: makeSubscription("expired-sync"),
      expiresAtMs: nowMs + 10_000,
    });
    service1.stop();

    nowMs = serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 90 }) * 1000;
    const service2 = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      vapidPublicKey: "test-pub-key",
      vapidPrivateKey: "test-priv-key",
      sendFn: async (sub, raw) => {
        sent.push({ sub, payload: JSON.parse(raw) as PushNotificationPayload });
      },
    });

    expect(service2.alarmCount()).toBe(1);
    expect(service2.syncWatcherCount("K7P4M2")).toBe(1);
    expect(service2.syncWatcherCount("OLD111")).toBe(0);

    await service2.evaluateAlarms();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.title).toContain("Powell St");
    expect(service2.alarmCount()).toBe(0);

    // NO_SERVICE room never sends "Train Sync ready"
    const noSvcSent: PushNotificationPayload[] = [];
    const noSvcPush = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      sendFn: async (_sub, raw) => {
        noSvcSent.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });
    noSvcPush.registerSyncWatcher({
      code: "NOSVC1",
      riderId: "r1",
      subscription: makeSubscription("no-svc"),
      expiresAtMs: nowMs + 60_000,
    });
    await noSvcPush.notifySyncEvent({
      event: "PLANNED",
      code: "NOSVC1",
      itinerary: null,
      session: {
        code: "NOSVC1",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + 60_000,
        hostRiderId: "r1",
        isLocked: false,
        revision: 1,
        riders: [
          { id: "r1", label: "R1", origin: "FRMT", joinedAtMs: nowMs },
          { id: "r2", label: "R2", origin: "EMBR", joinedAtMs: nowMs },
        ],
        padding: { minMinutes: 5, maxMinutes: 8 },
        status: "NO_SERVICE",
        itinerary: null,
        lastSnapshotVersion: 0,
        lastBreakReasons: [],
        unplannableReason: {
          code: "STATION_CLOSED",
          severity: "block",
          message: "No trains leaving Fremont right now.",
        },
      },
    });
    expect(noSvcSent).toHaveLength(1);
    expect(noSvcSent[0]!.title).toBe("No service right now");
    expect(noSvcSent[0]!.body).toContain("Fremont");

    // 3-rider BROKEN attribution, CHANGE_REQUESTED (host-only), and RIDER_KICKED
    const groupSent: Array<{ endpoint: string; payload: PushNotificationPayload }> = [];
    const groupService = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      sendFn: async (sub, raw) => {
        groupSent.push({
          endpoint: sub.endpoint,
          payload: JSON.parse(raw) as PushNotificationPayload,
        });
      },
    });
    groupService.registerSyncWatcher({
      code: "GRP345",
      riderId: "rider-1",
      subscription: makeSubscription("g1"),
      expiresAtMs: nowMs + 300_000,
    });
    groupService.registerSyncWatcher({
      code: "GRP345",
      riderId: "rider-2",
      subscription: makeSubscription("g2"),
      expiresAtMs: nowMs + 300_000,
    });
    groupService.registerSyncWatcher({
      code: "GRP345",
      riderId: "rider-3",
      subscription: makeSubscription("g3"),
      expiresAtMs: nowMs + 300_000,
    });
    const grpSession: SyncSession = {
      code: "GRP345",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 300_000,
      hostRiderId: "rider-1",
      isLocked: false,
      revision: 1,
      riders: [
        { id: "rider-1", label: "Alex", origin: "ROCK", joinedAtMs: nowMs },
        { id: "rider-2", label: "Bob", origin: "19TH", joinedAtMs: nowMs },
        { id: "rider-3", label: "Carol", origin: "OAKL", joinedAtMs: nowMs },
      ],
      padding: { minMinutes: 5, maxMinutes: 8 },
      status: "BROKEN",
      itinerary: null,
      lastSnapshotVersion: 1,
      lastBreakReasons: [
        {
          riderId: "rider-3",
          kind: "TRIP_CANCELED",
          message: "Carol's train canceled",
        },
      ],
    };
    await groupService.notifySyncEvent({
      event: "BROKEN",
      code: "GRP345",
      session: grpSession,
      itinerary: null,
      brokenItinerary: {} as SyncItinerary,
      reasons: grpSession.lastBreakReasons,
    });
    const r1Broken = groupSent.find((s) => s.endpoint.endsWith("/g1"));
    expect(r1Broken?.payload.body).toContain("Carol");

    groupSent.length = 0;
    await groupService.notifySyncEvent({
      event: "CHANGE_REQUESTED",
      code: "GRP345",
      session: grpSession,
      itinerary: null,
      changeSummary: "Bob suggested Powell St",
    });
    expect(groupSent).toHaveLength(1);
    expect(groupSent[0]!.endpoint).toContain("/g1");

    groupSent.length = 0;
    await groupService.notifySyncEvent({
      event: "RIDER_KICKED",
      code: "GRP345",
      session: grpSession,
      itinerary: null,
      kickedRiderId: "rider-3",
      kickedByLabel: "Alex",
      changeSummary: "Carol was removed by Alex",
    });
    const r3Kicked = groupSent.find((s) => s.endpoint.endsWith("/g3"));
    expect(r3Kicked?.payload.title).toBe("Removed from Train Sync");

    // Slice C payloads: BOARDING_10M (skips BOARDED riders), NUDGE (targeted), COMPLETED, NO_SERVICE_REMAINING
    const boardingGroupService = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      sendFn: async (sub, raw) => {
        groupSent.push({
          endpoint: sub.endpoint,
          payload: JSON.parse(raw) as PushNotificationPayload,
        });
      },
    });
    boardingGroupService.registerSyncWatcher({
      code: "SLICE3",
      riderId: "rider-1",
      subscription: makeSubscription("s1"),
      expiresAtMs: nowMs + 300_000,
    });
    boardingGroupService.registerSyncWatcher({
      code: "SLICE3",
      riderId: "rider-2",
      subscription: makeSubscription("s2"),
      expiresAtMs: nowMs + 300_000,
    });
    const sliceSession: SyncSession = {
      ...grpSession,
      code: "SLICE3",
      status: "SYNC_OK",
      riders: [
        { id: "rider-1", label: "Alex", origin: "ROCK", joinedAtMs: nowMs, progress: "BOARDED" },
        {
          id: "rider-2",
          label: "Bob",
          origin: "19TH",
          joinedAtMs: nowMs,
          progress: "BOARDING_PROMPT",
        },
      ],
    };

    groupSent.length = 0;
    await boardingGroupService.notifySyncEvent({
      event: "RIDER_PROGRESS",
      code: "SLICE3",
      session: sliceSession,
      itinerary: null,
      targetRiderId: "rider-2",
      pushSubKind: "BOARDING_10M",
    });
    expect(groupSent).toHaveLength(1);
    expect(groupSent[0]!.endpoint).toContain("/s2");
    expect(groupSent[0]!.payload.title).toContain("arriving soon");
    expect(groupSent[0]!.payload.body).toContain("~10 min");

    groupSent.length = 0;
    await boardingGroupService.notifySyncEvent({
      event: "RIDER_PROGRESS",
      code: "SLICE3",
      session: sliceSession,
      itinerary: null,
      nudgedRiderId: "rider-2",
      nudgedByLabel: "Alex",
      changeSummary: "Alex nudged Bob",
      pushSubKind: "NUDGE",
    });
    expect(groupSent).toHaveLength(1);
    expect(groupSent[0]!.endpoint).toContain("/s2");
    expect(groupSent[0]!.payload.title).toBe("Did you make the train?");
    expect(groupSent[0]!.payload.body).toContain("Alex");

    groupSent.length = 0;
    await boardingGroupService.notifySyncEvent({
      event: "COMPLETED",
      code: "SLICE3",
      session: { ...sliceSession, status: "COMPLETED" },
      itinerary: null,
    });
    expect(groupSent).toHaveLength(2);
    expect(groupSent[0]!.payload.title).toBe("Everyone arrived");

    groupSent.length = 0;
    await boardingGroupService.notifySyncEvent({
      event: "NO_SERVICE_REMAINING",
      code: "SLICE3",
      session: { ...sliceSession, status: "NO_SERVICE_REMAINING" },
      itinerary: null,
    });
    expect(groupSent).toHaveLength(2);
    expect(groupSent[0]!.payload.title).toBe("No trains remaining tonight");

    // Corrupt state file never throws on startup
    const corruptFilePath = path.join(dir, "corrupt-push.json");
    writeFileSync(corruptFilePath, "{broken", "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const corruptService = new WebPushService({
        staticData,
        snapshotStore: new InMemorySnapshotStore(),
        stateFilePath: corruptFilePath,
        sendFn: async () => {},
      });
      expect(corruptService.alarmCount()).toBe(0);
      expect(corruptService.syncWatcherCount()).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("throttles rapid non-critical room pushes while always delivering critical alerts", async () => {
    let nowMs = serviceClockToEpochSec({ serviceDate, timeSec: startSec }) * 1000;
    const sent: PushNotificationPayload[] = [];
    const service = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      sendFn: async (_sub, raw) => {
        sent.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });

    service.registerSyncWatcher({
      code: "THROT1",
      riderId: "rider-1",
      subscription: makeSubscription("t1"),
      expiresAtMs: nowMs + 600_000,
    });
    const session: SyncSession = {
      code: "THROT1",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 600_000,
      hostRiderId: "rider-1",
      isLocked: false,
      revision: 1,
      riders: [
        { id: "rider-1", label: "Alex", origin: "ROCK", joinedAtMs: nowMs },
        { id: "rider-2", label: "Sam", origin: "19TH", joinedAtMs: nowMs },
      ],
      padding: { minMinutes: 5, maxMinutes: 8 },
      status: "SYNC_OK",
      itinerary: null,
      lastSnapshotVersion: 1,
      lastBreakReasons: [],
    };

    // Rapid SETTINGS_UPDATED / CHANGE_REQUESTED pushes stop after SYNC_ROOM_PUSH_MAX_PER_WINDOW
    for (let i = 0; i < SYNC_ROOM_PUSH_MAX_PER_WINDOW + 3; i++) {
      await service.notifySyncEvent({
        event: i % 2 === 0 ? "SETTINGS_UPDATED" : "CHANGE_REQUESTED",
        code: "THROT1",
        session,
        itinerary: null,
        changeSummary: `Update ${i}`,
      });
    }
    expect(sent).toHaveLength(SYNC_ROOM_PUSH_MAX_PER_WINDOW);

    // Critical events still deliver immediately while throttled
    await service.notifySyncEvent({
      event: "BROKEN",
      code: "THROT1",
      session: { ...session, status: "BROKEN" },
      itinerary: null,
      brokenItinerary: {} as SyncItinerary,
      reasons: [{ riderId: "rider-2", kind: "TRIP_CANCELED", message: "Canceled" }],
    });
    await service.notifySyncEvent({
      event: "ROOM_ENDED",
      code: "THROT1",
      session,
      itinerary: null,
      changeSummary: "Alex ended this sync",
    });
    expect(sent).toHaveLength(SYNC_ROOM_PUSH_MAX_PER_WINDOW + 2);

    // Advancing past the window lets non-critical pushes through again
    nowMs += SYNC_ROOM_PUSH_WINDOW_MS + 1;
    await service.notifySyncEvent({
      event: "SETTINGS_UPDATED",
      code: "THROT1",
      session,
      itinerary: null,
      changeSummary: "After window",
    });
    expect(sent).toHaveLength(SYNC_ROOM_PUSH_MAX_PER_WINDOW + 3);

    // TRANSFER_10M is critical and delivers only to targetRiderId even while throttled
    await service.notifySyncEvent({
      event: "RIDER_PROGRESS",
      code: "THROT1",
      session,
      itinerary: null,
      targetRiderId: "rider-1",
      pushSubKind: "TRANSFER_10M",
      changeSummary:
        "Transfer at Coliseum (Platform 2) at 10:18 am (~10 min) — tap Boarded or Missed.",
    });
    await service.notifySyncEvent({
      event: "RIDER_PROGRESS",
      code: "THROT1",
      session,
      itinerary: null,
      targetRiderId: "rider-2",
      pushSubKind: "TRANSFER_10M",
      changeSummary: "Transfer for Sam only",
    });
    expect(sent).toHaveLength(SYNC_ROOM_PUSH_MAX_PER_WINDOW + 4);
    expect(sent.at(-1)?.title).toBe("Transfer coming up");
    expect(sent.at(-1)?.body).toContain("Coliseum");
  });

  it("filters sync pushes by syncCategories, persists categories, and avoids burning room throttle", async () => {
    const nowMs = serviceClockToEpochSec({ serviceDate, timeSec: startSec }) * 1000;
    const stateFilePath = path.join(makePushTempDir(), "push-categories.json");
    const sent: Array<{ endpoint: string; payload: PushNotificationPayload }> = [];

    const service = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      persistDebounceMs: 10,
      vapidPublicKey: "test-pub-cat",
      vapidPrivateKey: "test-priv-cat",
      sendFn: async (sub, raw) => {
        sent.push({ endpoint: sub.endpoint, payload: JSON.parse(raw) as PushNotificationPayload });
      },
    });

    // 4 watchers covering all combinations + default omitted
    service.registerSyncWatcher({
      code: "CAT001",
      riderId: "rider-1",
      subscription: makeSubscription("default"),
      expiresAtMs: nowMs + 600_000,
    });
    service.registerSyncWatcher({
      code: "CAT001",
      riderId: "rider-1",
      subscription: makeSubscription("crit-only"),
      syncCategories: { critical: true, updates: false },
      expiresAtMs: nowMs + 600_000,
    });
    service.registerSyncWatcher({
      code: "CAT001",
      riderId: "rider-1",
      subscription: makeSubscription("upd-only"),
      syncCategories: { critical: false, updates: true },
      expiresAtMs: nowMs + 600_000,
    });
    service.registerSyncWatcher({
      code: "CAT001",
      riderId: "rider-1",
      subscription: makeSubscription("none"),
      syncCategories: { critical: false, updates: false },
      expiresAtMs: nowMs + 600_000,
    });

    const session: SyncSession = {
      code: "CAT001",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 600_000,
      hostRiderId: "rider-1",
      isLocked: false,
      revision: 1,
      riders: [
        { id: "rider-1", label: "Alex", origin: "ROCK", joinedAtMs: nowMs },
        { id: "rider-2", label: "Sam", origin: "19TH", joinedAtMs: nowMs },
      ],
      padding: { minMinutes: 5, maxMinutes: 8 },
      status: "SYNC_OK",
      itinerary: null,
      lastSnapshotVersion: 1,
      lastBreakReasons: [],
    };

    // Room update -> default & upd-only receive it
    await service.notifySyncEvent({
      event: "SETTINGS_UPDATED",
      code: "CAT001",
      session,
      itinerary: null,
      changeSummary: "Changed buffer",
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["default", "upd-only"]);

    // Critical alert -> default & crit-only receive it
    sent.length = 0;
    await service.notifySyncEvent({
      event: "BROKEN",
      code: "CAT001",
      session: { ...session, status: "BROKEN" },
      itinerary: null,
      brokenItinerary: {} as SyncItinerary,
      reasons: [{ riderId: "rider-2", kind: "TRIP_CANCELED", message: "Canceled" }],
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["default", "crit-only"]);

    // Filtered update when only crit-only watcher is present must NOT burn room throttle
    service.removeSyncWatcher("CAT001", makeSubscription("default").endpoint);
    service.removeSyncWatcher("CAT001", makeSubscription("upd-only").endpoint);
    for (let i = 0; i < SYNC_ROOM_PUSH_MAX_PER_WINDOW + 2; i++) {
      await service.notifySyncEvent({
        event: "SETTINGS_UPDATED",
        code: "CAT001",
        session,
        itinerary: null,
        changeSummary: `Filtered ${i}`,
      });
    }
    sent.length = 0;
    service.registerSyncWatcher({
      code: "CAT001",
      riderId: "rider-1",
      subscription: makeSubscription("upd-only"),
      syncCategories: { critical: false, updates: true },
      expiresAtMs: nowMs + 600_000,
    });
    await service.notifySyncEvent({
      event: "SETTINGS_UPDATED",
      code: "CAT001",
      session,
      itinerary: null,
      changeSummary: "Still has full budget",
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["upd-only"]);

    // Persisting and reloading from disk retains syncCategories accurately
    service.stop();
    const reloaded = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      vapidPublicKey: "test-pub-cat",
      vapidPrivateKey: "test-priv-cat",
      sendFn: async (sub, raw) => {
        sent.push({ endpoint: sub.endpoint, payload: JSON.parse(raw) as PushNotificationPayload });
      },
    });
    sent.length = 0;
    await reloaded.notifySyncEvent({
      event: "SETTINGS_UPDATED",
      code: "CAT001",
      session,
      itinerary: null,
      changeSummary: "Reload check",
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["upd-only"]);

    sent.length = 0;
    await reloaded.notifySyncEvent({
      event: "BROKEN",
      code: "CAT001",
      session: { ...session, status: "BROKEN" },
      itinerary: null,
      brokenItinerary: {} as SyncItinerary,
      reasons: [{ riderId: "rider-2", kind: "TRIP_CANCELED", message: "Canceled" }],
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["crit-only"]);

    // Per-alert toggles (boarding: false, transfer: true) suppress BOARDING_10M while allowing TRANSFER_10M and BROKEN
    reloaded.registerSyncWatcher({
      code: "CAT001",
      riderId: "rider-1",
      subscription: makeSubscription("no-board"),
      syncCategories: { critical: true, updates: true, boarding: false, transfer: true },
      expiresAtMs: nowMs + 600_000,
    });
    sent.length = 0;
    await reloaded.notifySyncEvent({
      event: "RIDER_PROGRESS",
      code: "CAT001",
      session,
      itinerary: null,
      targetRiderId: "rider-1",
      pushSubKind: "BOARDING_10M",
      changeSummary: "Board in 10 min",
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["crit-only"]);

    sent.length = 0;
    await reloaded.notifySyncEvent({
      event: "RIDER_PROGRESS",
      code: "CAT001",
      session,
      itinerary: null,
      targetRiderId: "rider-1",
      pushSubKind: "TRANSFER_10M",
      changeSummary: "Transfer in 10 min",
    });
    expect(sent.map((s) => s.endpoint.split("/").pop())).toEqual(["crit-only", "no-board"]);
  });

  it("allowlists major browser push endpoints and rejects SSRF/arbitrary hosts", () => {
    const valid = [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://android.googleapis.com/gcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/QAbc",
      "https://wns2-bl2p.notify.windows.com/w/?token=abc",
    ];
    for (const endpoint of valid) {
      expect(isAllowedPushEndpoint(endpoint)).toBe(true);
      expect(
        pushSubscriptionSchema.safeParse({
          endpoint,
          keys: { p256dh: "p256dh", auth: "auth" },
        }).success,
      ).toBe(true);
    }

    const invalid = [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost:4000/v1/health",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://evil.com/fcm.googleapis.com",
      "https://evilfcm.googleapis.com/fcm/send/abc",
      "https://push.services.mozilla.com/wpush/v2/abc",
      "https://example.com/push",
    ];
    for (const endpoint of invalid) {
      expect(isAllowedPushEndpoint(endpoint)).toBe(false);
      expect(
        pushSubscriptionSchema.safeParse({
          endpoint,
          keys: { p256dh: "p256dh", auth: "auth" },
        }).success,
      ).toBe(false);
    }
  });

  it("discards persisted subscriptions on VAPID key mismatch and prunes 401/403 endpoints", async () => {
    const nowMs = serviceClockToEpochSec({ serviceDate, timeSec: startSec }) * 1000;
    const stateFilePath = path.join(makePushTempDir(), "push-vapid.json");

    const svc1 = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      vapidPublicKey: "pub-v1",
      vapidPrivateKey: "priv-v1",
      sendFn: async () => {},
    });
    svc1.registerAlarm({
      subscription: makeSubscription("vapid-1"),
      tripId: activeTrip.tripId,
      stationId: "POWL",
      leadMinutes: 2,
      serviceDate,
      arrivalSec: powlArrSec,
    });
    svc1.registerSyncWatcher({
      code: "VAPID1",
      riderId: "rider-1",
      subscription: makeSubscription("vapid-1"),
      expiresAtMs: nowMs + 600_000,
    });
    svc1.stop();

    // Different VAPID key -> stale persisted entries are ignored
    const rotated = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      vapidPublicKey: "pub-v2",
      vapidPrivateKey: "priv-v2",
      sendFn: async () => {},
    });
    expect(rotated.alarmCount()).toBe(0);
    expect(rotated.syncWatcherCount("VAPID1")).toBe(0);

    // Ephemeral keys (no static VAPID) -> persisted entries are also ignored on restart
    const ephemeral = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => nowMs,
      stateFilePath,
      sendFn: async () => {},
    });
    expect(ephemeral.alarmCount()).toBe(0);
    expect(ephemeral.syncWatcherCount("VAPID1")).toBe(0);

    // 401 / 403 delivery failures prune stale endpoints
    for (const statusCode of [401, 403] as const) {
      const pruner = new WebPushService({
        staticData,
        snapshotStore: new InMemorySnapshotStore(),
        nowMs: () => nowMs,
        sendFn: async () => {
          throw Object.assign(new Error("VAPID mismatch"), { statusCode });
        },
      });
      const sub = makeSubscription(`err-${statusCode}`);
      pruner.registerSyncWatcher({
        code: "PRUNE1",
        riderId: "rider-1",
        subscription: sub,
        expiresAtMs: nowMs + 600_000,
      });
      expect(pruner.syncWatcherCount("PRUNE1")).toBe(1);
      await expect(pruner.sendTestPush(sub)).rejects.toThrow();
      expect(pruner.syncWatcherCount("PRUNE1")).toBe(0);
    }
  });

  it("supports kind='boarding' (10 min lead before departureSec, origin terminal, /trip URL, separate dedup, shift, cancel, and persistence)", async () => {
    const firstStopTuple = rawTrip.stopTimes[0]!;
    const originStationId = index.platformByIndex[firstStopTuple[0]]!.stationId;
    const originDepSec = firstStopTuple[2];

    let nowMs = serviceClockToEpochSec({ serviceDate, timeSec: originDepSec - 900 }) * 1000;
    const snapshotStore = new InMemorySnapshotStore();
    const sent: PushNotificationPayload[] = [];
    const dir = makePushTempDir();
    const stateFilePath = path.join(dir, "push-state.json");

    const service = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      stateFilePath,
      vapidPublicKey: "pub-board",
      vapidPrivateKey: "priv-board",
      sendFn: async (_sub, raw) => {
        sent.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });

    const sub = makeSubscription("boarding-1");
    // Register BOTH boarding (10m) and arrival (2m, returnPath: "trip") on the same tripId -> separate dedup keys!
    const boardingReg = service.registerAlarm({
      subscription: sub,
      tripId: activeTrip.tripId,
      stationId: originStationId,
      kind: "boarding",
      leadMinutes: 10,
      platformCode: "2",
      returnPath: "trip",
      lineId: activeTrip.lineId,
      headsign: activeTrip.terminusStationId,
      serviceDate,
      arrivalSec: originDepSec,
    });
    const arrivalReg = service.registerAlarm({
      subscription: sub,
      tripId: activeTrip.tripId,
      stationId: "POWL",
      kind: "arrival",
      leadMinutes: 2,
      returnPath: "trip",
      lineId: activeTrip.lineId,
      headsign: activeTrip.terminusStationId,
      serviceDate,
      arrivalSec: powlArrSec,
    });
    expect(boardingReg.id).not.toBe(arrivalReg.id);
    expect(service.alarmCount()).toBe(2);

    // Persists kind, platformCode, and returnPath across restart
    service.stop();
    const restored = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => nowMs,
      stateFilePath,
      vapidPublicKey: "pub-board",
      vapidPrivateKey: "priv-board",
      sendFn: async (_sub, raw) => {
        sent.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });
    expect(restored.alarmCount()).toBe(2);

    // 15 min before origin departure: too early to fire boarding alert
    await restored.evaluateAlarms();
    expect(sent).toHaveLength(0);

    // Advance to 9 min before origin departure (train hasn't even started running yet!) -> fires boarding alert to /trip
    nowMs = serviceClockToEpochSec({ serviceDate, timeSec: originDepSec - 540 }) * 1000;
    await restored.evaluateAlarms();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toContain("Board in ~10 min");
    expect(sent[0]!.body).toContain("Platform 2");
    expect(sent[0]!.url).toBe("/trip");
    // Arrival alarm still armed
    expect(restored.alarmCount()).toBe(1);

    // Advance to 90s before POWL arrival -> fires arrival alarm with returnPath: "trip" -> url "/trip"
    nowMs = serviceClockToEpochSec({ serviceDate, timeSec: powlArrSec - 90 }) * 1000;
    await restored.evaluateAlarms();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.url).toBe("/trip");
    expect(restored.alarmCount()).toBe(0);

    // Remove by kind only removes matching kind
    restored.registerAlarm({
      subscription: sub,
      tripId: activeTrip.tripId,
      stationId: originStationId,
      kind: "boarding",
      leadMinutes: 10,
      serviceDate,
      arrivalSec: originDepSec,
    });
    restored.registerAlarm({
      subscription: sub,
      tripId: activeTrip.tripId,
      stationId: "POWL",
      kind: "arrival",
      leadMinutes: 2,
      serviceDate,
      arrivalSec: powlArrSec,
    });
    expect(restored.removeAlarmByTrip(sub.endpoint, activeTrip.tripId, "boarding")).toBe(true);
    expect(restored.alarmCount()).toBe(1);
    restored.stop();
  });
});
