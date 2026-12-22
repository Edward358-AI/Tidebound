import {
  deriveTrainPositions,
  EMPTY_OVERLAY,
  planSync,
  serviceClockToEpochSec,
  toServiceClock,
  type Disruption,
  type deriveDisruptions,
} from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../config";
import { DisruptionWatcher } from "../disruptions/watcher";
import { WebPushService, type PushNotificationPayload } from "../push/push-service";
import { createBackendServer } from "../server";
import { getStaticData } from "../static-data";
import { InMemorySessionStore } from "../stores/session-store";
import { InMemorySnapshotStore } from "../stores/snapshot-store";
import { findActiveTripOnCorridor, findActiveWeekday } from "../test-helpers";
import { MAX_ACTIVE_SYNC_SESSIONS, MAX_RIDERS_PER_SYNC_SESSION } from "./v1";

describe("REST /v1 routes", () => {
  const staticData = getStaticData();
  const serviceDate = findActiveWeekday(staticData);
  const nowSec = 8 * 3600 + 30 * 60;
  const baseEpochMs = serviceClockToEpochSec({ serviceDate, timeSec: nowSec }) * 1000;

  it("serves stations, fares, departures (with ETD->tripId resolution), trips, trains, alerts, and sync lifecycle", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });

    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    try {
      // Seed snapshot with a TripUpdate delay, ETD at EMBR, and one line alert + one elevator alert
      const embrTrip = findActiveTripOnCorridor(
        staticData,
        serviceDate,
        "EMBR",
        "POWL",
        nowSec + 180,
      );
      const delaySec = 120;
      const expectedMins = Math.round((embrTrip.originDepSec + delaySec - nowSec) / 60);

      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 1,
        updatedAtMs: currentMs - 4_000,
        tripUpdatesUpdatedAtMs: currentMs - 4_000,
        etdUpdatedAtMs: currentMs - 4_000,
        alertsUpdatedAtMs: currentMs - 4_000,
        overlay: {
          updatedAtMs: currentMs - 4_000,
          trips: {
            [embrTrip.tripId]: {
              tripId: embrTrip.tripId,
              serviceDate,
              delaySec,
            },
          },
        },
        etdByStation: {
          EMBR: [
            {
              destinationStationId: embrTrip.terminusStationId,
              destinationName: embrTrip.terminusStationId,
              minutes: expectedMins,
              isLeaving: expectedMins === 0,
              platformCode: embrTrip.originPlatformCode,
              lineId: embrTrip.lineId,
            },
          ],
        },
        alerts: [
          {
            id: "a-1",
            source: "gtfs-rt",
            header: "Delays on corridor",
            description: "Expect 5 minute delays.",
            affectedLineIds: [embrTrip.lineId],
            affectedStationIds: [],
            activePeriods: [],
          },
          {
            id: "a-elev",
            source: "elevator",
            header: "ELEVATOR Advisory",
            description: "EMBR elevator out",
            affectedLineIds: [],
            affectedStationIds: ["EMBR"],
            activePeriods: [],
          },
        ],
      }));

      // 1. GET /v1/stations
      const stnRes = await fetch(`${baseUrl}/v1/stations?transferOnly=true`);
      expect(stnRes.status).toBe(200);
      const stnBody = (await stnRes.json()) as {
        stations: Array<{ id: string; isTransfer: boolean }>;
      };
      expect(stnBody.stations.length).toBeGreaterThan(0);
      expect(stnBody.stations.every((s) => s.isTransfer)).toBe(true);

      // 2. GET /v1/fare (+ 400 on unknown station)
      const fareRes = await fetch(`${baseUrl}/v1/fare?orig=EMBR&dest=MCAR&category=clipper`);
      expect(fareRes.status).toBe(200);
      const fareBody = (await fareRes.json()) as {
        fare: { cents: number; category: string };
        allCategories: Record<string, number>;
      };
      expect(fareBody.fare.cents).toBeGreaterThan(0);
      expect(fareBody.allCategories["senior"]).toBeLessThanOrEqual(fareBody.fare.cents);

      const badFareRes = await fetch(`${baseUrl}/v1/fare?orig=NOPE&dest=MCAR`);
      expect(badFareRes.status).toBe(400);

      // 3. GET /v1/departures/:station
      const depRes = await fetch(`${baseUrl}/v1/departures/EMBR`);
      expect(depRes.status).toBe(200);
      const depBody = (await depRes.json()) as {
        departures: Array<{
          resolved: {
            tripId: string;
            isLastTrain: boolean;
            nextAfterSec: number | null;
            scheduledHeadwaySec: number | null;
          } | null;
        }>;
        scheduled: unknown[];
        alerts: Array<{ id: string }>;
        snapshot: { ageMs: number; stale: boolean };
      };
      expect(depBody.departures[0]?.resolved?.tripId).toBe(embrTrip.tripId);
      expect(typeof depBody.departures[0]?.resolved?.isLastTrain).toBe("boolean");
      expect(depBody.departures[0]?.resolved).toHaveProperty("nextAfterSec");
      expect(depBody.departures[0]?.resolved).toHaveProperty("scheduledHeadwaySec");
      expect(depBody.alerts.length).toBeGreaterThanOrEqual(1);
      expect(depBody.snapshot.ageMs).toBe(4_000);
      expect(depBody.snapshot.stale).toBe(false);
      expect(depBody.scheduled).toEqual([]);

      // OAK has no ETD countdowns, so its board comes from the timetable.
      const oakBody = (await (await fetch(`${baseUrl}/v1/departures/OAKL`)).json()) as {
        departures: unknown[];
        scheduled: Array<{
          lineId: string;
          realtime: boolean;
          destinationStationId: string;
          isLastTrain: boolean;
          nextAfterSec: number | null;
        }>;
      };
      expect(oakBody.departures).toEqual([]);
      expect(oakBody.scheduled.length).toBeGreaterThan(0);
      for (const d of oakBody.scheduled) {
        expect(d.lineId).toBe("grey");
        expect(d.realtime).toBe(false);
        expect(d.destinationStationId).toBe("COLS");
        expect(typeof d.isLastTrain).toBe("boolean");
        expect("nextAfterSec" in d).toBe(true);
      }

      const missingStnRes = await fetch(`${baseUrl}/v1/departures/XXXX`);
      expect(missingStnRes.status).toBe(404);

      // 4. POST /v1/trip (+ validation + alert annotation)
      const tripRes = await fetch(`${baseUrl}/v1/trip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "ROCK",
          destination: "EMBR",
          mode: "departAt",
          maxResults: 2,
        }),
      });
      expect(tripRes.status).toBe(200);
      const tripBody = (await tripRes.json()) as {
        itineraries: Array<{
          legs: Array<{ lineId: string }>;
          warnings: Array<{ id: string }>;
        }>;
      };
      expect(tripBody.itineraries.length).toBeGreaterThan(0);
      if (tripBody.itineraries[0]!.legs.some((l) => l.lineId === embrTrip.lineId)) {
        expect(tripBody.itineraries[0]!.warnings.some((w) => w.id === "a-1")).toBe(true);
      }

      const badTripRes = await fetch(`${baseUrl}/v1/trip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK" }),
      });
      expect(badTripRes.status).toBe(400);

      // 4b. POST /v1/trip avoidElevatorOutages prefers alternate transfer stations when available (T-38)
      const baseXferRes = await fetch(`${baseUrl}/v1/trip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "RICH",
          destination: "DALY",
          serviceDate,
          timeSec: 10 * 3600,
          mode: "departAt",
          maxResults: 1,
        }),
      });
      const baseXferBody = (await baseXferRes.json()) as {
        itineraries: Array<{ transfers: Array<{ stationId: string }> }>;
      };
      const firstXferStn = baseXferBody.itineraries[0]?.transfers[0]?.stationId;
      expect(firstXferStn).toBeDefined();

      // Inject an elevator outage at `firstXferStn`
      const prevAlerts = server.snapshotStore.get().alerts;
      server.snapshotStore.update((cur) => ({
        ...cur,
        alerts: [
          ...prevAlerts,
          {
            id: "elev-test-1",
            source: "elevator",
            header: `Elevator out at ${firstXferStn}`,
            description: "Platform elevator out of service",
            activePeriods: [],
            affectedLineIds: [],
            affectedStationIds: [firstXferStn!],
          },
        ],
      }));
      const avoidRes = await fetch(`${baseUrl}/v1/trip`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "RICH",
          destination: "DALY",
          serviceDate,
          timeSec: 10 * 3600,
          mode: "departAt",
          maxResults: 1,
          avoidElevatorOutages: true,
        }),
      });
      expect(avoidRes.status).toBe(200);
      const avoidBody = (await avoidRes.json()) as {
        itineraries: Array<{
          transfers: Array<{ stationId: string }>;
          warnings: Array<{ id: string; source: string }>;
        }>;
      };
      expect(avoidBody.itineraries).toHaveLength(1);
      expect(avoidBody.itineraries[0]!.transfers.some((t) => t.stationId === firstXferStn)).toBe(
        false,
      );
      server.snapshotStore.update((cur) => ({ ...cur, alerts: prevAlerts }));

      // 5. GET /v1/trains & GET /v1/trains/:tripId
      // With live TripUpdates present, GET /v1/trains keeps live trips and schedule-only lines
      // (grey/OAK), omitting unconfirmed ghost trips on realtime lines.
      const trainsRes = await fetch(`${baseUrl}/v1/trains`);
      expect(trainsRes.status).toBe(200);
      const trainsBody = (await trainsRes.json()) as {
        trains: Array<{
          tripId: string;
          lineId: string;
          headsign: string;
          realtime: boolean;
          approximate: boolean;
          speedMps?: number;
          computedAtMs?: number;
        }>;
        count: number;
      };
      expect(trainsBody.count).toBeGreaterThanOrEqual(1);
      const liveEmbr = trainsBody.trains.find((t) => t.tripId === embrTrip.tripId);
      expect(liveEmbr).toBeDefined();
      expect(liveEmbr!.realtime).toBe(true);
      expect(liveEmbr!.headsign).not.toContain(" / SF / ");
      expect(typeof liveEmbr!.speedMps).toBe("number");
      expect(liveEmbr!.computedAtMs).toBe(currentMs);
      expect(trainsBody.trains.every((t) => t.realtime || t.lineId === "grey")).toBe(true);
      const activeId = liveEmbr!.tripId;

      const singleTrainRes = await fetch(`${baseUrl}/v1/trains/${encodeURIComponent(activeId)}`);
      expect(singleTrainRes.status).toBe(200);
      const singleTrainBody = (await singleTrainRes.json()) as {
        train: {
          tripId: string;
          speedMps?: number;
          computedAtMs?: number;
          upcomingStops: Array<{
            stationId: string;
            platformCode: string;
            arrivalSec: number;
            scheduledArrivalSec: number;
            delaySec: number;
            skipped: boolean;
          }>;
        };
      };
      expect(singleTrainBody.train.tripId).toBe(activeId);
      expect(typeof singleTrainBody.train.speedMps).toBe("number");
      expect(singleTrainBody.train.computedAtMs).toBe(currentMs);
      expect(singleTrainBody.train.upcomingStops.length).toBeGreaterThan(0);
      expect(singleTrainBody.train.upcomingStops[0]!).toMatchObject({
        stationId: expect.any(String),
        platformCode: expect.any(String),
        arrivalSec: expect.any(Number),
        scheduledArrivalSec: expect.any(Number),
        delaySec: expect.any(Number),
        skipped: false,
      });
      const missingTrainRes = await fetch(`${baseUrl}/v1/trains/NO_SUCH_TRIP`);
      expect(missingTrainRes.status).toBe(404);

      // 6. GET /v1/alerts?source=elevator and line filter isolation (#14)
      const alertsRes = await fetch(`${baseUrl}/v1/alerts?source=elevator&stationId=EMBR`);
      expect(alertsRes.status).toBe(200);
      const alertsBody = (await alertsRes.json()) as { alerts: Array<{ id: string }> };
      expect(alertsBody.alerts.map((a) => a.id)).toEqual(["a-elev"]);

      const lineAlertsRes = await fetch(
        `${baseUrl}/v1/alerts?lineId=${encodeURIComponent(embrTrip.lineId)}`,
      );
      expect(lineAlertsRes.status).toBe(200);
      const lineAlertsBody = (await lineAlertsRes.json()) as { alerts: Array<{ id: string }> };
      expect(lineAlertsBody.alerts.map((a) => a.id)).toEqual(["a-1"]);

      // 6b. GET /v1/overlay
      const overlayRes = await fetch(`${baseUrl}/v1/overlay`);
      expect(overlayRes.status).toBe(200);
      const overlayBody = (await overlayRes.json()) as {
        overlay: {
          updatedAtMs?: number;
          trips: Record<string, { tripId: string; serviceDate?: string; delaySec?: number }>;
        };
        snapshot: { version: number; ageMs: number; stale: boolean };
      };
      expect(overlayBody.overlay.trips[embrTrip.tripId]).toMatchObject({
        tripId: embrTrip.tripId,
        serviceDate,
        delaySec,
      });
      expect(overlayBody.snapshot).toMatchObject({
        version: 1,
        ageMs: 4_000,
        stale: false,
      });

      // 7. Sync REST lifecycle: create -> join -> get -> plan -> TTL expiry
      const createSyncRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Alice" }),
      });
      expect(createSyncRes.status).toBe(201);
      const createSyncBody = (await createSyncRes.json()) as {
        session: { code: string; status: string; riders: Array<{ id: string }> };
        riderId: string;
        riderToken: string;
      };
      const code = createSyncBody.session.code;
      expect(code).toMatch(/^[A-Z0-9]{6}$/);
      expect(createSyncBody.session.status).toBe("WAITING");

      // Planning without x-rider-token returns 401; with token and < 2 riders returns 400
      expect(
        (
          await fetch(`${baseUrl}/v1/sync/${code}/plan`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(401);
      const earlyPlanRes = await fetch(`${baseUrl}/v1/sync/${code}/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rider-token": createSyncBody.riderToken,
        },
        body: JSON.stringify({}),
      });
      expect(earlyPlanRes.status).toBe(400);

      const joinRes = await fetch(`${baseUrl}/v1/sync/${code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "19TH", label: "Bob" }),
      });
      expect(joinRes.status).toBe(200);
      const joinBody = (await joinRes.json()) as { riderToken: string };

      // Non-host cannot override destination via /plan (403)
      expect(
        (
          await fetch(`${baseUrl}/v1/sync/${code}/plan`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-rider-token": joinBody.riderToken,
            },
            body: JSON.stringify({ destination: "POWL" }),
          })
        ).status,
      ).toBe(403);

      const planRes = await fetch(`${baseUrl}/v1/sync/${code}/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rider-token": createSyncBody.riderToken,
        },
        body: JSON.stringify({}),
      });
      expect(planRes.status).toBe(200);
      const planBody = (await planRes.json()) as {
        session: { status: string };
        itinerary: { kind: string; sharedTripId: string } | null;
      };
      expect(planBody.session.status).toBe("SYNC_OK");
      expect(planBody.itinerary?.kind).toBe("same-train");

      const getSyncRes = await fetch(`${baseUrl}/v1/sync/${code}`);
      expect(getSyncRes.status).toBe(200);

      // Advance past 4h TTL -> session expires cleanly with 404
      currentMs += 4 * 3600 * 1000 + 1000;
      const expiredRes = await fetch(`${baseUrl}/v1/sync/${code}`);
      expect(expiredRes.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("enforces sync rider and session caps and separates per-feed staleness (#6, #8)", async () => {
    const now = baseEpochMs;
    const snapshotStore = new InMemorySnapshotStore();
    snapshotStore.update((cur) => ({
      ...cur,
      version: 1,
      updatedAtMs: now,
      etdUpdatedAtMs: now,
      tripUpdatesUpdatedAtMs: now - 120_000,
      alertsUpdatedAtMs: now - 45_000,
    }));
    const sessionStore = new InMemorySessionStore();
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      snapshotStore,
      sessionStore,
      nowMs: () => now,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    try {
      const depBody = (await (await fetch(`${baseUrl}/v1/departures/EMBR`)).json()) as {
        snapshot: { stale: boolean };
      };
      const trainsBody = (await (await fetch(`${baseUrl}/v1/trains`)).json()) as {
        snapshot: { stale: boolean };
      };
      const alertsFreshBody = (await (await fetch(`${baseUrl}/v1/alerts`)).json()) as {
        snapshot: { stale: boolean; ageMs: number };
      };
      expect(depBody.snapshot.stale).toBe(false);
      expect(trainsBody.snapshot.stale).toBe(true);
      expect(alertsFreshBody.snapshot.ageMs).toBe(45_000);
      expect(alertsFreshBody.snapshot.stale).toBe(false);

      snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        alertsUpdatedAtMs: now - 200_000,
      }));
      const alertsStaleBody = (await (await fetch(`${baseUrl}/v1/alerts`)).json()) as {
        snapshot: { stale: boolean; ageMs: number };
      };
      expect(alertsStaleBody.snapshot.ageMs).toBe(200_000);
      expect(alertsStaleBody.snapshot.stale).toBe(true);

      const createRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK" }),
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { code: string } };
      for (let i = 2; i <= MAX_RIDERS_PER_SYNC_SESSION; i++) {
        const jr = await fetch(`${baseUrl}/v1/sync/${session.code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "19TH" }),
        });
        expect(jr.status).toBe(200);
      }
      const tooManyRiders = await fetch(`${baseUrl}/v1/sync/${session.code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "19TH" }),
      });
      expect(tooManyRiders.status).toBe(400);

      for (let i = 1; i < MAX_ACTIVE_SYNC_SESSIONS; i++) {
        sessionStore.create({
          code: `CAP${String(i).padStart(3, "0")}`,
          createdAtMs: now,
          updatedAtMs: now,
          expiresAtMs: now + 3_600_000,
          hostRiderId: "rider-1",
          isLocked: false,
          revision: 1,
          riders: [
            { id: "rider-1", label: "R1", origin: "ROCK", joinedAtMs: now },
            { id: "rider-2", label: "R2", origin: "19TH", joinedAtMs: now },
          ],
          padding: { minMinutes: 5, maxMinutes: 8 },
          status: "SYNC_OK",
          itinerary: null,
          lastSnapshotVersion: 1,
          lastBreakReasons: [],
        });
      }
      const capRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK" }),
      });
      expect(capRes.status).toBe(503);
    } finally {
      await server.close();
    }
  });

  describe("disruptions on GET /v1/trains", () => {
    const config = loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" });
    const mark = (lineId: string): Disruption => ({
      id: `closed:${lineId}:both:A-B`,
      kind: "no-service",
      cause: "schedule",
      lineId,
      directionId: null,
      stationIds: ["WOAK", "EMBR"],
      alertIds: [],
      sinceMs: 0,
    });

    async function trainsWith(derive: typeof deriveDisruptions, query = "") {
      const snapshotStore = new InMemorySnapshotStore();
      const disruptionWatcher = new DisruptionWatcher({
        staticData,
        snapshotStore,
        nowMs: () => baseEpochMs,
        derive,
        logError: () => {},
      });
      const server = createBackendServer({
        config,
        staticData,
        snapshotStore,
        disruptionWatcher,
        nowMs: () => baseEpochMs,
        enablePoller: false,
      });
      const boundPort = await server.start(0);
      try {
        const res = await fetch(`http://127.0.0.1:${boundPort}/v1/trains${query}`);
        expect(res.status).toBe(200);
        return (await res.json()) as { count: number; disruptions: Disruption[] };
      } finally {
        await server.close();
      }
    }

    it("sends the watcher's disruptions, filtered by lineId", async () => {
      const body = await trainsWith(() => [mark("yellow"), mark("red")], "?lineId=yellow");
      expect(body.disruptions.map((d) => d.lineId)).toEqual(["yellow"]);
    });

    it("still sends trains when the disruption math fails", async () => {
      const body = await trainsWith(() => {
        throw new Error("boom");
      });
      expect(body.disruptions).toEqual([]);
      expect(body.count).toBeGreaterThan(10);
    });
  });

  it("falls back to full timetable on GET /v1/trains when live overlay is empty", async () => {
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    try {
      const res = await fetch(`http://127.0.0.1:${boundPort}/v1/trains`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { count: number };
      expect(body.count).toBeGreaterThan(10);
    } finally {
      await server.close();
    }
  });

  it("handles /v1/push config, test rate-limits, alarm registration, and sync watcher lifecycle", async () => {
    const snapshotStore = new InMemorySnapshotStore();
    const delivered: PushNotificationPayload[] = [];
    const pushService = new WebPushService({
      staticData,
      snapshotStore,
      nowMs: () => baseEpochMs,
      sendFn: async (_sub, raw) => {
        delivered.push(JSON.parse(raw) as PushNotificationPayload);
      },
    });

    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      snapshotStore,
      pushService,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/route-test",
      keys: { p256dh: "p256dh-test-key", auth: "auth-test-key" },
    };

    try {
      const cfgRes = await fetch(`${baseUrl}/v1/push/config`);
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.headers.get("cache-control")).toBe("no-store");
      const cfgBody = (await cfgRes.json()) as { enabled: boolean; publicKey: string | null };
      expect(cfgBody.enabled).toBe(true);
      expect(typeof cfgBody.publicKey).toBe("string");

      const alarmRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription,
          tripId: "trip-push-1",
          stationId: "POWL",
          leadMinutes: 2,
          lineId: "yellow",
          headsign: "SFO",
        }),
      });
      expect(alarmRes.status).toBe(201);
      const alarmBody = (await alarmRes.json()) as { id: string; expiresAtMs: number };
      expect(pushService.alarmCount()).toBe(1);

      const delAlarmRes = await fetch(`${baseUrl}/v1/push/alarms/${alarmBody.id}`, {
        method: "DELETE",
      });
      expect(delAlarmRes.status).toBe(200);
      expect(pushService.alarmCount()).toBe(0);

      // Boarding push alarm (kind: "boarding", leadMinutes: 10, platformCode, returnPath: "trip")
      const badBoardingRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription,
          tripId: "trip-push-2",
          stationId: "EMBR",
          kind: "boarding",
          leadMinutes: 2,
        }),
      });
      expect(badBoardingRes.status).toBe(400);

      const badArrivalLeadRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription,
          tripId: "trip-push-2",
          stationId: "EMBR",
          kind: "arrival",
          leadMinutes: 10,
        }),
      });
      expect(badArrivalLeadRes.status).toBe(400);

      const boardingRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription,
          tripId: "trip-push-2",
          stationId: "EMBR",
          kind: "boarding",
          leadMinutes: 10,
          platformCode: "1",
          returnPath: "trip",
          lineId: "yellow",
          headsign: "SFO",
        }),
      });
      expect(boardingRes.status).toBe(201);
      const arrivalSameTripRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription,
          tripId: "trip-push-2",
          stationId: "POWL",
          kind: "arrival",
          leadMinutes: 2,
          returnPath: "trip",
        }),
      });
      expect(arrivalSameTripRes.status).toBe(201);
      expect(pushService.alarmCount()).toBe(2);

      const delBoardingRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          tripId: "trip-push-2",
          kind: "boarding",
        }),
      });
      expect(delBoardingRes.status).toBe(200);
      expect(pushService.alarmCount()).toBe(1);

      const delRemainingRes = await fetch(`${baseUrl}/v1/push/alarms`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          tripId: "trip-push-2",
        }),
      });
      expect(delRemainingRes.status).toBe(200);
      expect(pushService.alarmCount()).toBe(0);

      // Create a sync session, register a watcher, plan it, and verify push delivery
      const createSyncRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "EMBR", label: "Alice", destination: "DALY" }),
      });
      const created = (await createSyncRes.json()) as {
        session: { code: string };
        riderId: string;
        riderToken: string;
      };
      await fetch(`${baseUrl}/v1/sync/${created.session.code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "MONT", label: "Bob" }),
      });

      const syncPushRes = await fetch(`${baseUrl}/v1/push/sync/${created.session.code}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subscription, riderId: created.riderId }),
      });
      expect(syncPushRes.status).toBe(201);
      expect(pushService.syncWatcherCount(created.session.code)).toBe(1);

      const planPushRes = await fetch(`${baseUrl}/v1/sync/${created.session.code}/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rider-token": created.riderToken,
        },
        body: JSON.stringify({ serviceDate, timeSec: nowSec }),
      });
      expect(planPushRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 20));
      expect(delivered.some((p) => p.kind === "sync")).toBe(true);

      const delSyncPushRes = await fetch(`${baseUrl}/v1/push/sync/${created.session.code}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      });
      expect(delSyncPushRes.status).toBe(200);
      expect(pushService.syncWatcherCount(created.session.code)).toBe(0);

      // Re-subscribe with critical-only syncCategories -> PLANNED update should be filtered out
      const critOnlyPushRes = await fetch(`${baseUrl}/v1/push/sync/${created.session.code}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription,
          riderId: created.riderId,
          syncCategories: { critical: true, updates: false },
        }),
      });
      expect(critOnlyPushRes.status).toBe(201);
      delivered.length = 0;
      await fetch(`${baseUrl}/v1/sync/${created.session.code}/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rider-token": created.riderToken,
        },
        body: JSON.stringify({ serviceDate, timeSec: nowSec }),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(delivered.some((p) => p.kind === "sync")).toBe(false);
      await fetch(`${baseUrl}/v1/push/sync/${created.session.code}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      });

      const testRes = await fetch(`${baseUrl}/v1/push/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subscription }),
      });
      expect(testRes.status).toBe(200);
      expect(delivered.some((p) => p.kind === "test")).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("exposes heldSec and heldSinceMs on GET /v1/trains and GET /v1/trains/:tripId when held", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    try {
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

      const listRes = await fetch(`${baseUrl}/v1/trains`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        trains: Array<{ tripId: string; heldSec?: number; heldSinceMs?: number }>;
        disruptions: Disruption[];
      };
      const listed = listBody.trains.find((t) => t.tripId === candidate.tripId);
      expect(listed?.heldSec).toBe(300);
      expect(listed?.heldSinceMs).toBe(t0);
      expect(listBody.disruptions.some((d) => d.cause === "held-train")).toBe(true);

      const detailRes = await fetch(`${baseUrl}/v1/trains/${encodeURIComponent(candidate.tripId)}`);
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        train: { tripId: string; heldSec?: number; heldSinceMs?: number };
      };
      expect(detailBody.train.heldSec).toBe(300);
      expect(detailBody.train.heldSinceMs).toBe(t0);
    } finally {
      await server.close();
    }
  });

  it("validates sync availability via GET /v1/sync/check, blocks closed stations, and returns NO_SERVICE on unplannable /plan", async () => {
    // 2:30 AM post-midnight (no active BART service)
    const closedMs = serviceClockToEpochSec({ serviceDate, timeSec: 26 * 3600 + 1800 }) * 1000;
    const closedServer = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => closedMs,
      enablePoller: false,
    });
    const closedPort = await closedServer.start(0);
    const closedUrl = `http://127.0.0.1:${closedPort}`;
    try {
      const checkRes = await fetch(`${closedUrl}/v1/sync/check?origin=FRMT&destination=EMBR`);
      expect(checkRes.status).toBe(200);
      const checkBody = (await checkRes.json()) as {
        canProceed: boolean;
        issues: Array<{ code: string; message: string }>;
        plannedItinerary?: unknown;
      };
      expect(checkBody.canProceed).toBe(false);
      expect(checkBody.issues[0]?.code).toBe("STATION_CLOSED");
      expect("plannedItinerary" in checkBody).toBe(false);

      // Invalid calendar date returns 400 (never 500)
      const badDateCheck = await fetch(
        `${closedUrl}/v1/sync/check?origin=FRMT&serviceDate=99999999`,
      );
      expect(badDateCheck.status).toBe(400);

      const createBlocked = await fetch(`${closedUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "FRMT", destination: "EMBR" }),
      });
      expect(createBlocked.status).toBe(400);
      const errBody = (await createBlocked.json()) as { code: string; error: string };
      expect(errBody.code).toBe("STATION_CLOSED");

      // Join on closed server rejects cleanly with 400
      closedServer.sessionStore.create({
        code: "JOINOK",
        createdAtMs: closedMs,
        updatedAtMs: closedMs,
        expiresAtMs: closedMs + 3_600_000,
        hostRiderId: "rider-1",
        isLocked: false,
        revision: 1,
        riders: [{ id: "rider-1", label: "R1", origin: "ROCK", joinedAtMs: closedMs }],
        padding: { minMinutes: 5, maxMinutes: 8 },
        status: "WAITING",
        itinerary: null,
        lastSnapshotVersion: 0,
        lastBreakReasons: [],
      });
      const joinBlocked = await fetch(`${closedUrl}/v1/sync/JOINOK/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "FRMT" }),
      });
      expect(joinBlocked.status).toBe(400);
    } finally {
      await closedServer.close();
    }

    // Daytime check with impossible corridor on /plan produces NO_SERVICE (not generic BROKEN)
    const dayServer = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const dayPort = await dayServer.start(0);
    const dayUrl = `http://127.0.0.1:${dayPort}`;
    try {
      const okCheck = await fetch(`${dayUrl}/v1/sync/check?origin=ROCK&destination=EMBR`);
      expect(okCheck.status).toBe(200);
      const okBody = (await okCheck.json()) as { canProceed: boolean };
      expect(okBody.canProceed).toBe(true);

      const sameStationCreate = await fetch(`${dayUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "DUBL", destination: "DUBL" }),
      });
      expect(sameStationCreate.status).toBe(400);

      const createdNoDest = (await (
        await fetch(`${dayUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK" }),
        })
      ).json()) as { session: { code: string } };
      const sameOrigCheck = await fetch(
        `${dayUrl}/v1/sync/check?origin=ROCK&code=${createdNoDest.session.code}`,
      );
      expect(sameOrigCheck.status).toBe(200);
      const sameOrigBody = (await sameOrigCheck.json()) as {
        canProceed: boolean;
        issues: Array<{ code: string }>;
      };
      expect(sameOrigBody.canProceed).toBe(false);
      expect(sameOrigBody.issues[0]?.code).toBe("SAME_ORIGIN_NO_DEST");

      const created = (await (
        await fetch(`${dayUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK", destination: "EMBR" }),
        })
      ).json()) as { session: { code: string }; riderToken: string };
      await fetch(`${dayUrl}/v1/sync/${created.session.code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "19TH" }),
      });
      // Request a 1:30 AM/2:30 AM plan service window cleanly on /plan
      const noSvcRes = await fetch(`${dayUrl}/v1/sync/${created.session.code}/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rider-token": created.riderToken,
        },
        body: JSON.stringify({ timeSec: 26 * 3600 + 1800 }),
      });
      expect(noSvcRes.status).toBe(200);
      const noSvcBody = (await noSvcRes.json()) as {
        session: { status: string; unplannableReason?: { code: string } | null };
        itinerary: unknown;
      };
      expect(noSvcBody.itinerary).toBeNull();
      expect(noSvcBody.session.status).toBe("NO_SERVICE");
      expect(noSvcBody.session.unplannableReason?.code).toBe("STATION_CLOSED");
    } finally {
      await dayServer.close();
    }
  });

  it("enforces host/rider tokens, 4-rider auto-replan, lock/kick/succession, rider edits, and change requests", async () => {
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    try {
      // 1. Host creates sync -> receives riderToken (and GET never leaks tokens)
      const createRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Alex" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        session: {
          code: string;
          hostRiderId: string;
          isLocked: boolean;
          revision: number;
          status: string;
          riders: Array<{ id: string }>;
        };
        riderId: string;
        riderToken: string;
      };
      const code = created.session.code;
      expect(created.riderId).toBe("rider-1");
      expect(created.riderToken.length).toBeGreaterThan(10);
      expect(created.session.hostRiderId).toBe("rider-1");

      const publicGet = (await (await fetch(`${baseUrl}/v1/sync/${code}`)).json()) as {
        session: Record<string, unknown>;
      };
      expect(JSON.stringify(publicGet.session)).not.toContain(created.riderToken);

      // 2. Riders 2..4 join -> auto-replan kicks in on 2nd and expands cleanly up to 4 riders
      const tokens = new Map<string, string>([[created.riderId, created.riderToken]]);
      const joinStations = ["19TH", "RICH", "DUBL"];
      for (let i = 0; i < joinStations.length; i++) {
        const jr = await fetch(`${baseUrl}/v1/sync/${code}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: joinStations[i], label: `Friend ${i + 2}` }),
        });
        expect(jr.status).toBe(200);
        const jb = (await jr.json()) as {
          riderId: string;
          riderToken: string;
          session: { status: string; riders: unknown[]; itinerary: { riders: unknown[] } | null };
        };
        tokens.set(jb.riderId, jb.riderToken);
        expect(jb.session.status).toBe("SYNC_OK");
        expect(jb.session.riders).toHaveLength(i + 2);
        expect(jb.session.itinerary?.riders).toHaveLength(i + 2);
      }

      // 5th rider rejected when full (4/4)
      const fullRes = await fetch(`${baseUrl}/v1/sync/${code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "POWL" }),
      });
      expect(fullRes.status).toBe(400);

      // 3. Token auth: missing=401, non-host=403 on host routes, wrong rider=403 on self routes
      const hostTok = tokens.get("rider-1")!;
      const r2Tok = tokens.get("rider-2")!;
      const r3Tok = tokens.get("rider-3")!;
      expect(
        (
          await fetch(`${baseUrl}/v1/sync/${code}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ destination: "POWL" }),
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/v1/sync/${code}`, {
            method: "PATCH",
            headers: { "content-type": "application/json", "x-rider-token": r2Tok },
            body: JSON.stringify({ destination: "POWL" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/v1/sync/${code}/riders/rider-2`, {
            method: "PATCH",
            headers: { "content-type": "application/json", "x-rider-token": r3Tok },
            body: JSON.stringify({ origin: "ORIN" }),
          })
        ).status,
      ).toBe(403);

      // 4. Rider 2 edits their own station -> room replans
      const selfEditRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/rider-2`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": r2Tok },
        body: JSON.stringify({ origin: "ORIN", label: "Maya" }),
      });
      expect(selfEditRes.status).toBe(200);
      const selfEditBody = (await selfEditRes.json()) as {
        session: { riders: Array<{ id: string; origin: string; label: string }>; status: string };
      };
      expect(selfEditBody.session.riders.find((r) => r.id === "rider-2")).toMatchObject({
        origin: "ORIN",
        label: "Maya",
      });
      expect(selfEditBody.session.status).toBe("SYNC_OK");

      // 5. Non-host rider suggests destination change -> Host sees impact & approves -> room replans
      const reqRes = await fetch(`${baseUrl}/v1/sync/${code}/requests`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r2Tok },
        body: JSON.stringify({ destination: "POWL" }),
      });
      expect(reqRes.status).toBe(201);
      const reqBody = (await reqRes.json()) as {
        request: { id: string; destination: string; compatible: boolean; impactSummary: string };
      };
      expect(reqBody.request.destination).toBe("POWL");
      expect(reqBody.request.compatible).toBe(true);
      expect(reqBody.request.impactSummary.length).toBeGreaterThan(0);

      // Non-host cannot approve, only host can approve
      const approveRes = await fetch(
        `${baseUrl}/v1/sync/${code}/requests/${reqBody.request.id}/resolve`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": hostTok },
          body: JSON.stringify({ decision: "APPROVE" }),
        },
      );
      expect(approveRes.status).toBe(200);
      const approveBody = (await approveRes.json()) as {
        session: { destination?: string; pendingRequests?: unknown[] };
      };
      expect(approveBody.session.destination).toBe("POWL");
      expect(approveBody.session.pendingRequests).toHaveLength(0);

      // 6. Host edits buffer, priority, kicks rider-4 -> locks room -> join blocked with 403
      const bufferRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": hostTok },
        body: JSON.stringify({ padding: { minMinutes: 2, maxMinutes: 5 } }),
      });
      expect(bufferRes.status).toBe(200);
      const bufferBody = (await bufferRes.json()) as {
        session: {
          padding: { minMinutes: number; maxMinutes: number };
          lastChangeSummary?: string;
        };
      };
      expect(bufferBody.session.padding).toEqual({ minMinutes: 2, maxMinutes: 5 });
      expect(bufferBody.session.lastChangeSummary).toContain("changed buffer to 2–5 min");

      const prioRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": hostTok },
        body: JSON.stringify({ priority: "fastest" }),
      });
      expect(prioRes.status).toBe(200);
      const prioBody = (await prioRes.json()) as {
        session: { priority?: string };
      };
      expect(prioBody.session.priority).toBe("fastest");

      const kickRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/rider-4`, {
        method: "DELETE",
        headers: { "x-rider-token": hostTok },
      });
      expect(kickRes.status).toBe(200);
      const lockRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": hostTok },
        body: JSON.stringify({ isLocked: true }),
      });
      expect(lockRes.status).toBe(200);
      const lockedJoin = await fetch(`${baseUrl}/v1/sync/${code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "FRMT" }),
      });
      expect(lockedJoin.status).toBe(403);

      // 6b. Host edits nexusHint -> succeeds and enforces 30s cooldown on subsequent nexus changes only
      const nexusRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": hostTok },
        body: JSON.stringify({ nexusHint: "WOAK" }),
      });
      expect(nexusRes.status).toBe(200);
      const nexusBody = (await nexusRes.json()) as {
        session: { nexusHint?: string; lastNexusChangeAtMs?: number };
      };
      expect(nexusBody.session.nexusHint).toBe("WOAK");
      expect(typeof nexusBody.session.lastNexusChangeAtMs).toBe("number");

      const nexusCooldownRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": hostTok },
        body: JSON.stringify({ nexusHint: null }),
      });
      expect(nexusCooldownRes.status).toBe(429);
      const nexusCooldownBody = (await nexusCooldownRes.json()) as {
        error: string;
        retryAfterSec?: number;
      };
      expect(nexusCooldownBody.retryAfterSec).toBeGreaterThan(0);

      const unlockRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": hostTok },
        body: JSON.stringify({ isLocked: false }),
      });
      expect(unlockRes.status).toBe(200);

      // 7. Host leaves -> auto-succession promotes rider-2 ("Maya")
      const hostLeaveRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/rider-1`, {
        method: "DELETE",
        headers: { "x-rider-token": hostTok },
      });
      expect(hostLeaveRes.status).toBe(200);
      const hostLeaveBody = (await hostLeaveRes.json()) as {
        session: { hostRiderId: string; riders: Array<{ id: string }> };
      };
      expect(hostLeaveBody.session.hostRiderId).toBe("rider-2");
      expect(hostLeaveBody.session.riders).toHaveLength(2);

      // 8. Manual transfer from rider-2 to rider-3, then new host ends sync for everyone
      const xferRes = await fetch(`${baseUrl}/v1/sync/${code}/host`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": r2Tok },
        body: JSON.stringify({ nextHostRiderId: "rider-3" }),
      });
      expect(xferRes.status).toBe(200);

      const endRes = await fetch(`${baseUrl}/v1/sync/${code}`, {
        method: "DELETE",
        headers: { "x-rider-token": r3Tok },
      });
      expect(endRes.status).toBe(200);
      expect((await fetch(`${baseUrl}/v1/sync/${code}`)).status).toBe(404);

      // 9. Request decline, requester self-cancel, and last rider leaving deletes the room
      const soloRes = (await (
        await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "SoloHost" }),
        })
      ).json()) as { session: { code: string }; riderToken: string };
      const soloCode = soloRes.session.code;
      const g2 = (await (
        await fetch(`${baseUrl}/v1/sync/${soloCode}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ origin: "19TH", label: "SoloGuest" }),
        })
      ).json()) as { riderId: string; riderToken: string };

      const decReq = (await (
        await fetch(`${baseUrl}/v1/sync/${soloCode}/requests`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": g2.riderToken },
          body: JSON.stringify({ destination: "POWL" }),
        })
      ).json()) as { request: { id: string } };
      const declined = await fetch(
        `${baseUrl}/v1/sync/${soloCode}/requests/${decReq.request.id}/resolve`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": soloRes.riderToken },
          body: JSON.stringify({ decision: "DECLINE" }),
        },
      );
      expect(declined.status).toBe(200);

      const selfReq = (await (
        await fetch(`${baseUrl}/v1/sync/${soloCode}/requests`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": g2.riderToken },
          body: JSON.stringify({ destination: "MONT" }),
        })
      ).json()) as { request: { id: string } };
      const canceledSelf = await fetch(
        `${baseUrl}/v1/sync/${soloCode}/requests/${selfReq.request.id}`,
        { method: "DELETE", headers: { "x-rider-token": g2.riderToken } },
      );
      expect(canceledSelf.status).toBe(200);

      const kickLast = await fetch(`${baseUrl}/v1/sync/${soloCode}/riders/${g2.riderId}`, {
        method: "DELETE",
        headers: { "x-rider-token": soloRes.riderToken },
      });
      expect(kickLast.status).toBe(200);
      const leaveLast = await fetch(`${baseUrl}/v1/sync/${soloCode}/riders/rider-1`, {
        method: "DELETE",
        headers: { "x-rider-token": soloRes.riderToken },
      });
      expect(leaveLast.status).toBe(200);
      expect((await leaveLast.json()) as { deletedRoom: boolean }).toMatchObject({
        deletedRoom: true,
      });
      expect((await fetch(`${baseUrl}/v1/sync/${soloCode}`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("handles Slice C rider progress check-ins, dynamic rollback, missed-stop recovery, nudge guards, and completion", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });
    const port = await server.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;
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
            meetStationId: string;
            riders: Array<{
              riderId: string;
              legs: Array<{ tripId: string; departureSec: number }>;
            }>;
          };
        };
        riderId: string;
        riderToken: string;
      };

      const samInitialTrip = joined.session.itinerary.riders.find(
        (r) => r.riderId === joined.riderId,
      )!.legs[0]!.tripId;

      // Non-self progress mutation rejected
      const forbiddenProgress = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "BOARDED" }),
        },
      );
      expect(forbiddenProgress.status).toBe(403);

      // Nudge before boarding window rejected with 409; self-nudge rejected with 400
      const selfNudge = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/nudge`, {
        method: "POST",
        headers: { "x-rider-token": created.riderToken },
      });
      expect(selfNudge.status).toBe(400);
      const earlyNudge = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/nudge`, {
        method: "POST",
        headers: { "x-rider-token": created.riderToken },
      });
      expect(earlyNudge.status).toBe(409);

      // Sam marks BOARDED -> persists across replan
      const boardedRes = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "BOARDED" }),
        },
      );
      expect(boardedRes.status).toBe(200);
      const boardedBody = (await boardedRes.json()) as {
        session: {
          riders: Array<{ id: string; progress?: string; boardedTripId?: string | null }>;
        };
      };
      const samBoarded = boardedBody.session.riders.find((r) => r.id === joined.riderId);
      expect(samBoarded?.progress).toBe("BOARDED");
      expect(samBoarded?.boardedTripId).toBe(samInitialTrip);

      // Explicit replan keeps BOARDED rider locked
      const replanRes = await fetch(`${baseUrl}/v1/sync/${code}/plan`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({}),
      });
      expect(replanRes.status).toBe(200);
      const replanBody = (await replanRes.json()) as {
        session: {
          riders: Array<{ id: string; progress?: string; boardedTripId?: string | null }>;
          itinerary: { riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }> };
        };
      };
      expect(replanBody.session.riders.find((r) => r.id === joined.riderId)?.progress).toBe(
        "BOARDED",
      );
      expect(
        replanBody.session.itinerary.riders.find((r) => r.riderId === joined.riderId)?.legs[0]
          ?.tripId,
      ).toBe(samInitialTrip);

      // MISSED while BOARDED returns 409 until UNDO_BOARDED
      const blockedMissed = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "MISSED" }),
        },
      );
      expect(blockedMissed.status).toBe(409);

      const undoBoarded = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "UNDO_BOARDED" }),
        },
      );
      expect(undoBoarded.status).toBe(200);

      // Mark MISSED -> replans onto later train with 5-minute undo window
      const missedRes = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "MISSED" }),
        },
      );
      expect(missedRes.status).toBe(200);
      const missedBody = (await missedRes.json()) as {
        session: {
          riders: Array<{
            id: string;
            assumedMissedTripId?: string | null;
            undoDeadlineMs?: number | null;
          }>;
          itinerary: { riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }> };
        };
      };
      expect(
        missedBody.session.riders.find((r) => r.id === joined.riderId)?.assumedMissedTripId,
      ).toBe(samInitialTrip);
      expect(
        missedBody.session.itinerary.riders.find((r) => r.riderId === joined.riderId)?.legs[0]
          ?.tripId,
      ).not.toBe(samInitialTrip);

      // Tap MADE_IT inside 5-min window -> dynamically rolls group back onto samInitialTrip
      currentMs += 60_000;
      const madeItRes = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "MADE_IT" }),
        },
      );
      expect(madeItRes.status).toBe(200);
      const madeItBody = (await madeItRes.json()) as {
        session: {
          riders: Array<{ id: string; progress?: string; boardedTripId?: string | null }>;
          itinerary: { riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }> };
        };
      };
      expect(madeItBody.session.riders.find((r) => r.id === joined.riderId)?.progress).toBe(
        "BOARDED",
      );
      expect(
        madeItBody.session.itinerary.riders.find((r) => r.riderId === joined.riderId)?.legs[0]
          ?.tripId,
      ).toBe(samInitialTrip);

      // MISSED_STOP computes return guidance, UNDO_TRANSFER restores BOARDED
      const missedStopRes = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "MISSED_STOP" }),
        },
      );
      expect(missedStopRes.status).toBe(200);
      const missedStopBody = (await missedStopRes.json()) as {
        session: {
          riders: Array<{
            id: string;
            progress?: string;
            missedStopRecovery?: { targetStationId: string } | null;
          }>;
        };
      };
      expect(missedStopBody.session.riders.find((r) => r.id === joined.riderId)?.progress).toBe(
        "MISSED_STOP",
      );
      expect(
        missedStopBody.session.riders.find((r) => r.id === joined.riderId)?.missedStopRecovery
          ?.targetStationId,
      ).toBeTruthy();

      const undoTransfer = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "UNDO_TRANSFER" }),
        },
      );
      expect(undoTransfer.status).toBe(200);

      // Changing origin resets BOARDED progress cleanly back to WAITING
      const patchOriginRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({ origin: "12TH" }),
      });
      expect(patchOriginRes.status).toBe(200);
      const patchOriginBody = (await patchOriginRes.json()) as {
        session: {
          riders: Array<{ id: string; progress?: string; boardedTripId?: string | null }>;
        };
      };
      expect(patchOriginBody.session.riders.find((r) => r.id === joined.riderId)?.progress).toBe(
        "WAITING",
      );

      // Premature ARRIVED or unboarded carPosition returns 409; idempotent repeat BOARDED does not bump revision
      const prematureCar = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({ carPosition: { mode: "zone", value: "front" } }),
      });
      expect(prematureCar.status).toBe(409);

      const readyLater = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({ earliestDepartureSec: nowSec + 600 }),
      });
      expect(readyLater.status).toBe(200);
      const readyNow = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({ earliestDepartureSec: null }),
      });
      expect(readyNow.status).toBe(200);
      const readyNowBody = (await readyNow.json()) as {
        session: { riders: Array<{ id: string; earliestDepartureSec?: number }> };
      };
      expect(
        readyNowBody.session.riders.find((r) => r.id === joined.riderId)?.earliestDepartureSec,
      ).toBeUndefined();

      // Re-sending Ready: Now when already Now must not emit "updated their name"
      const readyNowRepeat = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ earliestDepartureSec: null }),
        })
      ).json()) as { session: { lastChangeSummary?: string } };
      expect(readyNowRepeat.session.lastChangeSummary).not.toContain("updated their name");

      // Readiness edit succeeds while another rider is already BOARDED
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "BOARDED" }),
      });
      const patchWhileOtherBoarded = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ earliestDepartureSec: nowSec + 300 }),
        },
      );
      expect(patchWhileOtherBoarded.status).toBe(200);
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({ earliestDepartureSec: null }),
      });

      const prematureArrived = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "ARRIVED" }),
        },
      );
      expect(prematureArrived.status).toBe(409);

      const alexBoard1 = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "BOARDED" }),
        })
      ).json()) as { session: { revision: number } };
      const alexBoard2 = (await (
        await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "BOARDED" }),
        })
      ).json()) as { session: { revision: number } };
      expect(alexBoard2.session.revision).toBe(alexBoard1.session.revision);

      await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({
          action: "BOARDED",
          carPosition: { mode: "car", car: 3, totalCars: 8 },
        }),
      });

      // Slice D: ready-time bump/clear & carPosition updates
      const carUpdate = await fetch(`${baseUrl}/v1/sync/${code}/riders/${joined.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
        body: JSON.stringify({ carPosition: { mode: "zone", value: "middle" } }),
      });
      expect(carUpdate.status).toBe(200);
      const carUpdateBody = (await carUpdate.json()) as {
        session: {
          riders: Array<{ id: string; carPosition?: { mode: string; value?: string } | null }>;
        };
      };
      expect(
        carUpdateBody.session.riders.find((r) => r.id === joined.riderId)?.carPosition,
      ).toEqual({
        mode: "zone",
        value: "middle",
      });

      // Both boarded riders arrive -> room status transitions to COMPLETED
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "ARRIVED" }),
      });
      const samArriveRes = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${joined.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": joined.riderToken },
          body: JSON.stringify({ action: "ARRIVED" }),
        },
      );
      expect(samArriveRes.status).toBe(200);
      const samArriveBody = (await samArriveRes.json()) as { session: { status: string } };
      expect(samArriveBody.session.status).toBe("COMPLETED");
    } finally {
      await server.close();
    }
  });

  it("enforces in-memory rate limits on sync endpoints without blocking leave/end", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    try {
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 1,
        updatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        alertsUpdatedAtMs: currentMs,
      }));

      // 1) POST /v1/sync allows 10 creates / 10 min per IP, isolates other IPs, resets after window
      let roomCode = "";
      let hostToken = "";
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseUrl}/v1/sync`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.10",
          },
          body: JSON.stringify({ origin: "ROCK", label: `Host${i}` }),
        });
        expect(res.status).toBe(201);
        if (i === 0) {
          const data = (await res.json()) as { session: { code: string }; riderToken: string };
          roomCode = data.session.code;
          hostToken = data.riderToken;
        }
      }
      const blockedCreate = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.10",
        },
        body: JSON.stringify({ origin: "ROCK" }),
      });
      expect(blockedCreate.status).toBe(429);
      expect(Number(blockedCreate.headers.get("retry-after"))).toBeGreaterThan(0);
      const blockedBody = (await blockedCreate.json()) as { error: string; retryAfterSec: number };
      expect(blockedBody.retryAfterSec).toBeGreaterThan(0);

      // Different IP is unaffected
      const otherIpCreate = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.99",
        },
        body: JSON.stringify({ origin: "ROCK" }),
      });
      expect(otherIpCreate.status).toBe(201);

      // Advancing past 10 minutes restores create quota for the first IP
      currentMs += 10 * 60_000 + 1;
      const recoveredCreate = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.10",
        },
        body: JSON.stringify({ origin: "ROCK" }),
      });
      expect(recoveredCreate.status).toBe(201);

      // 2) Destination suggestion flood: bad tokens return 403 without burning rider quota; 4th valid request in 60s returns 429
      const joinRes = await fetch(`${baseUrl}/v1/sync/${roomCode}/join`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.20",
        },
        body: JSON.stringify({ origin: "19TH", label: "Sam" }),
      });
      expect(joinRes.status).toBe(200);
      const joined = (await joinRes.json()) as { riderToken: string };

      for (let i = 0; i < 4; i++) {
        const badReq = await fetch(`${baseUrl}/v1/sync/${roomCode}/requests`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-rider-token": "wrong-token",
          },
          body: JSON.stringify({ destination: "POWL" }),
        });
        expect(badReq.status).toBe(403);
      }

      const suggestStations = ["POWL", "CIVC", "DALY"];
      for (const dest of suggestStations) {
        const okReq = await fetch(`${baseUrl}/v1/sync/${roomCode}/requests`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-rider-token": joined.riderToken,
          },
          body: JSON.stringify({ destination: dest }),
        });
        expect(okReq.status).toBe(201);
      }
      const blockedSuggest = await fetch(`${baseUrl}/v1/sync/${roomCode}/requests`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rider-token": joined.riderToken,
        },
        body: JSON.stringify({ destination: "MONT" }),
      });
      expect(blockedSuggest.status).toBe(429);

      // 3) Per-rider mutation cap (20 / 60s) blocks the 21st PATCH, while DELETE room still succeeds
      for (let i = 0; i < 20; i++) {
        const patchRes = await fetch(`${baseUrl}/v1/sync/${roomCode}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-rider-token": hostToken,
          },
          body: JSON.stringify({ isLocked: i % 2 === 0 }),
        });
        expect(patchRes.status).toBe(200);
      }
      const blockedPatch = await fetch(`${baseUrl}/v1/sync/${roomCode}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-rider-token": hostToken,
        },
        body: JSON.stringify({ isLocked: true }),
      });
      expect(blockedPatch.status).toBe(429);

      const endRoomRes = await fetch(`${baseUrl}/v1/sync/${roomCode}`, {
        method: "DELETE",
        headers: { "x-rider-token": hostToken },
      });
      expect(endRoomRes.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("handles On time / Catch next train toggle, 30s cooldown, rollback, and <= 10 min boarding cutoff", async () => {
    // Evening trains run ~20 min apart; 13 min before leg0 leaves >10 min with no earlier train
    const eveningSec = 21 * 3600 + 30 * 60;
    const testPlan = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: eveningSec,
    });
    expect(testPlan).not.toBeNull();
    const leg0 = testPlan!.riders[0]!.legs[0]!;
    const baseClock = toServiceClock(new Date(baseEpochMs));
    let currentMs = baseEpochMs + (leg0.departureSec - 13 * 60 - baseClock.timeSec) * 1000;

    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });
    const port = await server.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;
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
      };

      const initialLeg = joined.session.itinerary.riders.find((r) => r.riderId === created.riderId)!
        .legs[0]!;
      expect(initialLeg.departureSec - toServiceClock(new Date(currentMs)).timeSec).toBeGreaterThan(
        600,
      );

      // 1. Toggle to CATCH_NEXT -> sets skippedTripId + earliestDepartureSec, replans to later train
      const catchNextRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ readyMode: "CATCH_NEXT" }),
      });
      expect(catchNextRes.status).toBe(200);
      const catchNextBody = (await catchNextRes.json()) as {
        session: {
          riders: Array<{
            id: string;
            earliestDepartureSec?: number;
            skippedTripId?: string | null;
          }>;
          itinerary: {
            riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }>;
          };
        };
      };
      const alexAfterSkip = catchNextBody.session.riders.find((r) => r.id === created.riderId)!;
      expect(alexAfterSkip.skippedTripId).toBe(initialLeg.tripId);
      expect(alexAfterSkip.earliestDepartureSec).toBe(initialLeg.departureSec + 1);
      const nextLegTrip = catchNextBody.session.itinerary.riders.find(
        (r) => r.riderId === created.riderId,
      )!.legs[0]!.tripId;
      expect(nextLegTrip).not.toBe(initialLeg.tripId);

      // 2. Immediate toggle back to ON_TIME within 30s returns 429
      currentMs += 5_000;
      const cooldownRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ readyMode: "ON_TIME" }),
      });
      expect(cooldownRes.status).toBe(429);
      expect(Number(cooldownRes.headers.get("retry-after"))).toBeGreaterThan(0);

      // 3. After 30s, ON_TIME clears skip state and restores earlier train
      currentMs += 26_000;
      const backOnTimeRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ readyMode: "ON_TIME" }),
      });
      expect(backOnTimeRes.status).toBe(200);
      const backBody = (await backOnTimeRes.json()) as {
        session: {
          riders: Array<{
            id: string;
            earliestDepartureSec?: number;
            skippedTripId?: string | null;
          }>;
          itinerary: {
            riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }>;
          };
        };
      };
      const alexRestored = backBody.session.riders.find((r) => r.id === created.riderId)!;
      expect(alexRestored.skippedTripId ?? null).toBeNull();
      expect(alexRestored.earliestDepartureSec).toBeUndefined();
      expect(
        backBody.session.itinerary.riders.find((r) => r.riderId === created.riderId)!.legs[0]!
          .tripId,
      ).toBe(initialLeg.tripId);

      // 4. Inside T-10m window -> CATCH_NEXT rejected with 409
      const secNow = toServiceClock(new Date(currentMs)).timeSec;
      currentMs += (initialLeg.departureSec - 540 - secNow) * 1000;
      const cutoffRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ readyMode: "CATCH_NEXT" }),
      });
      expect(cutoffRes.status).toBe(409);
    } finally {
      await server.close();
    }
  });

  it("tracks departedLegTripId on early BOARDED / UNDO_BOARDED and supports post-transfer MISSED_STOP recovery", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    try {
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 1,
        updatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        alertsUpdatedAtMs: currentMs,
      }));

      // Create 2-rider trip requiring a transfer (DUBL -> SFIA + RICH)
      const createRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "DUBL", destination: "SFIA", label: "Alex" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        session: { code: string };
        riderId: string;
        riderToken: string;
      };
      const code = created.session.code;

      const joinRes = await fetch(`${baseUrl}/v1/sync/${code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "RICH", label: "Sam" }),
      });
      expect(joinRes.status).toBe(200);
      const joined = (await joinRes.json()) as {
        session: {
          itinerary: {
            riders: Array<{
              riderId: string;
              legs: Array<{
                tripId: string;
                originStationId: string;
                departureSec: number;
                arrivalSec: number;
              }>;
            }>;
          };
        };
      };

      const alexPlan = joined.session.itinerary.riders.find((r) => r.riderId === created.riderId)!;
      expect(alexPlan.legs.length).toBeGreaterThanOrEqual(2);
      const leg0 = alexPlan.legs[0]!;

      // 1. Early BOARDED 3 min before departure with live 3-min ETD -> boardedTripId set, departedLegTripId null
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: leg0.departureSec - 180 }) * 1000;
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: currentMs,
        etdUpdatedAtMs: currentMs,
        tripUpdatesUpdatedAtMs: currentMs,
        etdByStation: {
          [leg0.originStationId]: [
            {
              destinationStationId: "DALY",
              destinationName: "Daly City",
              minutes: 3,
              isLeaving: false,
              platformCode: "1",
              lineId: "blue",
            },
          ],
        },
      }));
      const earlyBoardRes = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "BOARDED", tripId: leg0.tripId }),
        },
      );
      expect(earlyBoardRes.status).toBe(200);
      const earlyBoardBody = (await earlyBoardRes.json()) as {
        session: {
          riders: Array<{
            id: string;
            boardedTripId?: string | null;
            departedLegTripId?: string | null;
            previousBoardedTripId?: string | null;
            activeLegIndex?: number;
            progress?: string;
          }>;
        };
      };
      const alexEarly = earlyBoardBody.session.riders.find((r) => r.id === created.riderId)!;
      expect(alexEarly.boardedTripId).toBe(leg0.tripId);
      expect(alexEarly.departedLegTripId ?? null).toBeNull();

      // UNDO_BOARDED clears both boardedTripId and departedLegTripId
      const undoRes = await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "UNDO_BOARDED" }),
      });
      expect(undoRes.status).toBe(200);
      const undoBody = (await undoRes.json()) as typeof earlyBoardBody;
      const alexUndone = undoBody.session.riders.find((r) => r.id === created.riderId)!;
      expect(alexUndone.boardedTripId ?? null).toBeNull();
      expect(alexUndone.departedLegTripId ?? null).toBeNull();

      // 2. Simulate rider already arrived at transfer (activeLegIndex: 1, WAITING, previousBoardedTripId: leg0.tripId, inside undo window)
      await fetch(`${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
        body: JSON.stringify({ action: "BOARDED", tripId: leg0.tripId }),
      });
      currentMs = serviceClockToEpochSec({ serviceDate, timeSec: leg0.arrivalSec + 40 }) * 1000;
      const arrivedLeg0 = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "ARRIVED" }),
        },
      );
      expect(arrivedLeg0.status).toBe(200);
      const handoffBody = (await arrivedLeg0.json()) as typeof earlyBoardBody;
      const alexAtTransfer = handoffBody.session.riders.find((r) => r.id === created.riderId)!;
      expect(alexAtTransfer.activeLegIndex).toBe(1);
      expect(alexAtTransfer.boardedTripId ?? null).toBeNull();
      expect(alexAtTransfer.previousBoardedTripId).toBe(leg0.tripId);

      // Tapping MISSED_STOP from transfer WAITING puts rider back onto leg0.tripId!
      const postTransferMiss = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "MISSED_STOP" }),
        },
      );
      expect(postTransferMiss.status).toBe(200);
      const missedBody = (await postTransferMiss.json()) as typeof earlyBoardBody;
      const alexOvershot = missedBody.session.riders.find((r) => r.id === created.riderId)!;
      expect(alexOvershot.activeLegIndex).toBe(0);
      expect(alexOvershot.progress).toBe("MISSED_STOP");
      expect(alexOvershot.boardedTripId).toBe(leg0.tripId);
      expect(alexOvershot.departedLegTripId).toBe(leg0.tripId);

      // Expired undo window rejects post-transfer MISSED_STOP with 409
      const liveSess = server.sessionStore.get(code, currentMs)!;
      server.sessionStore.save({
        ...liveSess,
        riders: liveSess.riders.map((r) =>
          r.id === created.riderId
            ? {
                ...r,
                activeLegIndex: 1,
                progress: "WAITING",
                boardedTripId: null,
                previousBoardedTripId: leg0.tripId,
                undoDeadlineMs: currentMs - 1_000,
              }
            : r,
        ),
      });
      const expiredMiss = await fetch(
        `${baseUrl}/v1/sync/${code}/riders/${created.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": created.riderToken },
          body: JSON.stringify({ action: "MISSED_STOP" }),
        },
      );
      expect(expiredMiss.status).toBe(409);
    } finally {
      await server.close();
    }
  });

  it("blocks non-push endpoints, masks 502 test errors, and rate-limits GET /v1/sync/:code", async () => {
    const pushService = new WebPushService({
      staticData,
      snapshotStore: new InMemorySnapshotStore(),
      nowMs: () => baseEpochMs,
      enabled: true,
      sendFn: async () => {
        throw new Error("ECONNREFUSED 10.0.0.5:8080 secret internal detail");
      },
    });
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      pushService,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    try {
      const ssrfTest = await fetch(`${baseUrl}/v1/push/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription: {
            endpoint: "https://127.0.0.1/internal",
            keys: { p256dh: "p256dh-test-key", auth: "auth-test-key" },
          },
        }),
      });
      expect(ssrfTest.status).toBe(400);

      const errTest = await fetch(`${baseUrl}/v1/push/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscription: {
            endpoint: "https://fcm.googleapis.com/fcm/send/err-502",
            keys: { p256dh: "p256dh-test-key", auth: "auth-test-key" },
          },
        }),
      });
      expect(errTest.status).toBe(502);
      const errBody = (await errTest.json()) as { error: string };
      expect(errBody.error).toBe("Could not deliver test notification.");
      expect(errBody.error).not.toContain("10.0.0.5");

      for (let i = 0; i < 60; i++) {
        const res = await fetch(`${baseUrl}/v1/sync/ZZZZZZ`);
        expect(res.status).toBe(404);
      }
      const limited = await fetch(`${baseUrl}/v1/sync/ZZZZZZ`);
      expect(limited.status).toBe(429);
    } finally {
      await server.close();
    }
  });

  it("supports manual train override for waiting/synced riders with strict 3-minute undo lock-in", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    try {
      // 1. Solo WAITING room: host at ROCK overrides onto a train before friend joins
      const soloRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK", label: "Edward", destination: "EMBR" }),
      });
      expect(soloRes.status).toBe(201);
      const solo = (await soloRes.json()) as {
        session: {
          code: string;
          status: string;
          riders: Array<{
            id: string;
            progress?: string;
            boardedTripId?: string | null;
            manualOverride?: boolean;
            manualOverrideUndoDeadlineMs?: number | null;
          }>;
        };
        riderId: string;
        riderToken: string;
      };

      const unauthOverrideList = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/override-trains`,
      );
      expect(unauthOverrideList.status).toBe(401);

      const soloListRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/override-trains`,
        { headers: { "x-rider-token": solo.riderToken } },
      );
      expect(soloListRes.status).toBe(200);
      const soloList = (await soloListRes.json()) as {
        stationId: string;
        trains: Array<{ tripId: string; departureSec: number; deltaSec: number }>;
      };
      expect(soloList.stationId).toBe("ROCK");
      expect(soloList.trains.length).toBeGreaterThan(0);

      const chosenSoloTrip = soloList.trains[0]!;
      const soloOverrideRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "OVERRIDE_TRAIN", tripId: chosenSoloTrip.tripId }),
        },
      );
      expect(soloOverrideRes.status).toBe(200);
      const soloUpdated = (await soloOverrideRes.json()) as typeof solo;
      expect(soloUpdated.session.status).toBe("WAITING");
      const soloR1 = soloUpdated.session.riders.find((r) => r.id === solo.riderId)!;
      expect(soloR1.progress).toBe("BOARDED");
      expect(soloR1.boardedTripId).toBe(chosenSoloTrip.tripId);
      expect(soloR1.manualOverride).toBe(true);
      expect(soloR1.manualOverrideUndoDeadlineMs).toBe(currentMs + 180_000);

      // While already BOARDED via override, fetching override-trains rejects with 409
      const boardedListRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/override-trains`,
        { headers: { "x-rider-token": solo.riderToken } },
      );
      expect(boardedListRes.status).toBe(409);

      // Joining a second rider plans around the solo host's locked override trip
      const joinRes = await fetch(`${baseUrl}/v1/sync/${solo.session.code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "19TH", label: "Leon" }),
      });
      expect(joinRes.status).toBe(200);
      const joined = (await joinRes.json()) as {
        session: {
          status: string;
          itinerary: {
            riders: Array<{ riderId: string; legs: Array<{ tripId: string }> }>;
          } | null;
        };
      };
      expect(joined.session.status).toBe("SYNC_OK");
      expect(
        joined.session.itinerary?.riders.find((r) => r.riderId === solo.riderId)?.legs[0]?.tripId,
      ).toBe(chosenSoloTrip.tripId);

      // 2. Active 2-rider room: UNDO_OVERRIDE within 3 min reverts & replans; overriding onto a non-connecting trip fails 409 cleanly
      const undoEarlyRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "UNDO_OVERRIDE" }),
        },
      );
      expect(undoEarlyRes.status).toBe(200);
      const revertedBody = (await undoEarlyRes.json()) as {
        session: {
          riders: Array<{
            id: string;
            progress?: string;
            boardedTripId?: string | null;
            manualOverride?: boolean;
            manualOverrideUndoDeadlineMs?: number | null;
          }>;
        };
      };
      const revertedR1 = revertedBody.session.riders.find((r) => r.id === solo.riderId)!;
      expect(revertedR1.progress).toBe("WAITING");
      expect(revertedR1.boardedTripId).toBeNull();
      expect(revertedR1.manualOverride).toBe(false);
      expect(revertedR1.manualOverrideUndoDeadlineMs).toBeNull();

      // Re-fetch override trains as unboarded in 2-rider room and pick an opposite-direction or later train
      const groupListRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/override-trains`,
        { headers: { "x-rider-token": solo.riderToken } },
      );
      expect(groupListRes.status).toBe(200);
      const groupList = (await groupListRes.json()) as {
        trains: Array<{ tripId: string; isPlannedLeg: boolean }>;
      };
      const altTrain = groupList.trains.find((t) => !t.isPlannedLeg) ?? groupList.trains[0]!;
      const reOverrideRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "OVERRIDE_TRAIN", tripId: altTrain.tripId }),
        },
      );
      expect(reOverrideRes.status).toBe(200);

      // Non-existent / out-of-window trip fails cleanly without mutating the room
      // First undo inside 3 min, then try invalid tripId
      const undoBeforeBad = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "UNDO_OVERRIDE" }),
        },
      );
      expect(undoBeforeBad.status).toBe(200);

      const badTripRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "OVERRIDE_TRAIN", tripId: "NON_EXISTENT_TRIP" }),
        },
      );
      expect(badTripRes.status).toBe(409);

      // Lock in via override again, then advance clock past 3 minutes (181s) -> BOTH UNDO_OVERRIDE and UNDO_BOARDED must 409!
      const lockInRes = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "OVERRIDE_TRAIN", tripId: chosenSoloTrip.tripId }),
        },
      );
      expect(lockInRes.status).toBe(200);

      currentMs += 181_000;
      const expiredUndoOverride = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "UNDO_OVERRIDE" }),
        },
      );
      expect(expiredUndoOverride.status).toBe(409);

      const expiredUndoBoarded = await fetch(
        `${baseUrl}/v1/sync/${solo.session.code}/riders/${solo.riderId}/progress`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-rider-token": solo.riderToken },
          body: JSON.stringify({ action: "UNDO_BOARDED" }),
        },
      );
      expect(expiredUndoBoarded.status).toBe(409);

      // 3. Priority = "fastest" is preserved when join reuses diagnoseSyncAvailability's precomputed itinerary,
      //    and GET /v1/sync/check never exposes internal plannedItinerary in HTTP JSON
      const fastestCheckRes = await fetch(
        `${baseUrl}/v1/sync/check?origin=BERY&destination=EMBR&code=${solo.session.code}`,
      );
      expect(fastestCheckRes.status).toBe(200);
      const fastestCheckJson = (await fastestCheckRes.json()) as Record<string, unknown>;
      expect("plannedItinerary" in fastestCheckJson).toBe(false);

      const fastCreateRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "ROCK",
          label: "SpeedHost",
          destination: "EMBR",
          priority: "fastest",
        }),
      });
      expect(fastCreateRes.status).toBe(201);
      const fastCreated = (await fastCreateRes.json()) as { session: { code: string } };
      const fastJoinRes = await fetch(`${baseUrl}/v1/sync/${fastCreated.session.code}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "BERY", label: "SpeedGuest" }),
      });
      expect(fastJoinRes.status).toBe(200);
      const fastJoined = (await fastJoinRes.json()) as {
        session: {
          priority?: string;
          itinerary: { request?: { priority?: string } } | null;
        };
      };
      expect(fastJoined.session.priority).toBe("fastest");
      expect(fastJoined.session.itinerary?.request?.priority).toBe("fastest");
    } finally {
      await server.close();
    }
  });

  it("sets Cache-Control, weak ETags, 304 If-None-Match handling, fresh /v1/trains, and no-store on /v1/sync/*", async () => {
    let currentMs = baseEpochMs;
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => currentMs,
      enablePoller: false,
    });

    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    const expectedAlertsCacheControl = "public, max-age=5, stale-while-revalidate=10";
    const expectedRevalidateCacheControl = "public, max-age=0, s-maxage=5, must-revalidate";

    try {
      const embrTrip = findActiveTripOnCorridor(
        staticData,
        serviceDate,
        "EMBR",
        "POWL",
        nowSec + 180,
      );

      const seedVersion = (version: number) => {
        server.snapshotStore.update((cur) => ({
          ...cur,
          version,
          updatedAtMs: currentMs - 2_000,
          tripUpdatesUpdatedAtMs: currentMs - 2_000,
          etdUpdatedAtMs: currentMs - 2_000,
          alertsUpdatedAtMs: currentMs - 2_000,
          overlay: {
            updatedAtMs: currentMs - 2_000,
            trips: {
              [embrTrip.tripId]: {
                tripId: embrTrip.tripId,
                serviceDate,
                delaySec: 60 * version,
              },
            },
          },
          etdByStation: {
            EMBR: [
              {
                destinationStationId: embrTrip.terminusStationId,
                destinationName: embrTrip.terminusStationId,
                minutes: 3,
                isLeaving: false,
                platformCode: embrTrip.originPlatformCode,
                lineId: embrTrip.lineId,
              },
            ],
          },
          alerts: [
            {
              id: `a-${version}`,
              source: "gtfs-rt",
              header: "Advisory",
              description: "Test alert",
              affectedLineIds: [embrTrip.lineId],
              affectedStationIds: [],
              activePeriods: [],
            },
          ],
        }));
      };

      seedVersion(1);

      // /v1/overlay: Cache-Control, weak ETag, 304 on If-None-Match (even with request Cache-Control: no-cache)
      const overlayRes1 = await fetch(`${baseUrl}/v1/overlay`);
      expect(overlayRes1.status).toBe(200);
      expect(overlayRes1.headers.get("cache-control")).toBe(expectedRevalidateCacheControl);
      expect(overlayRes1.headers.get("etag")).toBe('W/"overlay-1"');

      const overlay304 = await fetch(`${baseUrl}/v1/overlay`, {
        headers: {
          "if-none-match": 'W/"other", W/"overlay-1"',
          "cache-control": "no-cache",
        },
      });
      expect(overlay304.status).toBe(304);
      expect(overlay304.headers.get("cache-control")).toBe(expectedRevalidateCacheControl);
      expect(overlay304.headers.get("etag")).toBe('W/"overlay-1"');

      const overlayStar = await fetch(`${baseUrl}/v1/overlay`, {
        headers: { "if-none-match": "*" },
      });
      expect(overlayStar.status).toBe(304);

      // /v1/alerts: Cache-Control, weak ETag, 304 on If-None-Match (strong/weak equivalence)
      const alertsRes1 = await fetch(`${baseUrl}/v1/alerts`);
      expect(alertsRes1.status).toBe(200);
      expect(alertsRes1.headers.get("cache-control")).toBe(expectedAlertsCacheControl);
      expect(alertsRes1.headers.get("etag")).toBe('W/"alerts-1"');

      const alerts304 = await fetch(`${baseUrl}/v1/alerts`, {
        headers: { "if-none-match": '"alerts-1"' },
      });
      expect(alerts304.status).toBe(304);

      // /v1/departures/:station: Cache-Control, weak ETag, 304 on match, never cache 404
      const depRes1 = await fetch(`${baseUrl}/v1/departures/EMBR`);
      expect(depRes1.status).toBe(200);
      expect(depRes1.headers.get("cache-control")).toBe(expectedRevalidateCacheControl);
      expect(depRes1.headers.get("etag")).toBe('W/"departures-EMBR-1"');

      const dep304 = await fetch(`${baseUrl}/v1/departures/EMBR`, {
        headers: { "if-none-match": 'W/"departures-EMBR-1"' },
      });
      expect(dep304.status).toBe(304);

      const dep404 = await fetch(`${baseUrl}/v1/departures/NOPE`);
      expect(dep404.status).toBe(404);
      expect(dep404.headers.get("cache-control")).toBeNull();
      expect(dep404.headers.get("etag")).toBeNull();

      // Bump snapshot.version -> stale If-None-Match returns 200 with updated ETag
      seedVersion(2);
      const overlayRes2 = await fetch(`${baseUrl}/v1/overlay`, {
        headers: { "if-none-match": 'W/"overlay-1"' },
      });
      expect(overlayRes2.status).toBe(200);
      expect(overlayRes2.headers.get("etag")).toBe('W/"overlay-2"');

      const alertsRes2 = await fetch(`${baseUrl}/v1/alerts`, {
        headers: { "if-none-match": 'W/"alerts-1"' },
      });
      expect(alertsRes2.status).toBe(200);
      expect(alertsRes2.headers.get("etag")).toBe('W/"alerts-2"');

      const depRes2 = await fetch(`${baseUrl}/v1/departures/EMBR`, {
        headers: { "if-none-match": 'W/"departures-EMBR-1"' },
      });
      expect(depRes2.status).toBe(200);
      expect(depRes2.headers.get("etag")).toBe('W/"departures-EMBR-2"');

      // Stale snapshots must skip 304 and return 200 with Cache-Control: no-store, no ETag, and stale: true
      currentMs += 31_000;
      const staleOverlay = await fetch(`${baseUrl}/v1/overlay`, {
        headers: { "if-none-match": 'W/"overlay-2"' },
      });
      expect(staleOverlay.status).toBe(200);
      expect(staleOverlay.headers.get("cache-control")).toBe("no-store");
      expect(staleOverlay.headers.get("etag")).toBeNull();
      const staleOverlayBody = (await staleOverlay.json()) as {
        snapshot: { stale: boolean; ageMs: number };
      };
      expect(staleOverlayBody.snapshot.stale).toBe(true);
      expect(staleOverlayBody.snapshot.ageMs).toBe(33_000);

      const staleDep = await fetch(`${baseUrl}/v1/departures/EMBR`, {
        headers: { "if-none-match": 'W/"departures-EMBR-2"' },
      });
      expect(staleDep.status).toBe(200);
      expect(staleDep.headers.get("cache-control")).toBe("no-store");
      expect(staleDep.headers.get("etag")).toBeNull();
      const staleDepBody = (await staleDep.json()) as {
        snapshot: { stale: boolean; ageMs: number };
      };
      expect(staleDepBody.snapshot.stale).toBe(true);
      expect(staleDepBody.snapshot.ageMs).toBe(33_000);

      currentMs += 150_000; // alertsUpdatedAtMs is now 183s old (> 180s ALERTS_STALE_SNAPSHOT_MS)
      const staleAlerts = await fetch(`${baseUrl}/v1/alerts`, {
        headers: { "if-none-match": 'W/"alerts-2"' },
      });
      expect(staleAlerts.status).toBe(200);
      expect(staleAlerts.headers.get("cache-control")).toBe("no-store");
      expect(staleAlerts.headers.get("etag")).toBeNull();
      const staleAlertsBody = (await staleAlerts.json()) as {
        snapshot: { stale: boolean; ageMs: number };
      };
      expect(staleAlertsBody.snapshot.stale).toBe(true);
      expect(staleAlertsBody.snapshot.ageMs).toBe(183_000);

      const staleTrains = await fetch(`${baseUrl}/v1/trains`);
      expect(staleTrains.status).toBe(200);
      expect(staleTrains.headers.get("cache-control")).toBe("no-store");
      expect(staleTrains.headers.get("etag")).toBeNull();

      // Refresh snapshot timestamps for /v1/trains fresh-interpolation check
      seedVersion(3);

      // /v1/trains: Cache-Control prevents browser SWR caching, NO ETag, returns fresh interpolated 200 when nowMs advances at same snapshot.version
      const trainsRes1 = await fetch(`${baseUrl}/v1/trains`);
      expect(trainsRes1.status).toBe(200);
      expect(trainsRes1.headers.get("cache-control")).toBe(
        "public, max-age=0, s-maxage=5, must-revalidate",
      );
      expect(trainsRes1.headers.get("etag")).toBeNull();
      const trainsBody1 = (await trainsRes1.json()) as {
        trains: Array<{ computedAtMs?: number }>;
      };
      expect(trainsBody1.trains[0]?.computedAtMs).toBe(currentMs);

      currentMs += 2_000;
      const trainsRes2 = await fetch(`${baseUrl}/v1/trains`);
      expect(trainsRes2.status).toBe(200);
      expect(trainsRes2.headers.get("etag")).toBeNull();
      const trainsBody2 = (await trainsRes2.json()) as {
        trains: Array<{ computedAtMs?: number }>;
      };
      expect(trainsBody2.trains[0]?.computedAtMs).toBe(currentMs);

      // /v1/sync/* routes always return Cache-Control: no-store (including sync-progress routes)
      const checkRes = await fetch(`${baseUrl}/v1/sync/check?origin=ROCK&destination=EMBR`);
      expect(checkRes.status).toBe(200);
      expect(checkRes.headers.get("cache-control")).toBe("no-store");

      const createRes = await fetch(`${baseUrl}/v1/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "ROCK", destination: "EMBR", label: "Alice" }),
      });
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get("cache-control")).toBe("no-store");
      const created = (await createRes.json()) as {
        session: { code: string };
        riderId: string;
        riderToken: string;
      };

      const getSyncRes = await fetch(`${baseUrl}/v1/sync/${created.session.code}`);
      expect(getSyncRes.status).toBe(200);
      expect(getSyncRes.headers.get("cache-control")).toBe("no-store");

      const overrideTrainsRes = await fetch(
        `${baseUrl}/v1/sync/${created.session.code}/riders/${created.riderId}/override-trains`,
        { headers: { "x-rider-token": created.riderToken } },
      );
      expect(overrideTrainsRes.status).toBe(200);
      expect(overrideTrainsRes.headers.get("cache-control")).toBe("no-store");
    } finally {
      await server.close();
    }
  });

  it("exposes scheduledPlatformCode and platformChanged on GET /v1/departures/:station for single-tracking overrides (T-36)", async () => {
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    try {
      const embrTrip = findActiveTripOnCorridor(
        staticData,
        serviceDate,
        "EMBR",
        "POWL",
        nowSec + 180,
      );
      const expectedMins = Math.max(0, Math.round((embrTrip.originDepSec - nowSec) / 60));
      const overridePlatform = embrTrip.originPlatformCode === "1" ? "2" : "1";

      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 1,
        updatedAtMs: baseEpochMs,
        etdUpdatedAtMs: baseEpochMs,
        tripUpdatesUpdatedAtMs: baseEpochMs,
        alertsUpdatedAtMs: baseEpochMs,
        etdByStation: {
          EMBR: [
            {
              destinationStationId: embrTrip.terminusStationId,
              destinationName: embrTrip.terminusStationId,
              minutes: expectedMins,
              isLeaving: expectedMins === 0,
              platformCode: overridePlatform,
              lineId: embrTrip.lineId,
            },
            {
              destinationStationId: "XXXX",
              destinationName: "Unresolved Special",
              minutes: 99,
              isLeaving: false,
              platformCode: "2",
              lineId: "yellow",
            },
          ],
        },
      }));

      const res = await fetch(`${baseUrl}/v1/departures/EMBR`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        departures: Array<{
          platformCode: string;
          scheduledPlatformCode: string | null;
          platformChanged: boolean;
          resolved: { tripId: string; platformCode: string; platformMatched: boolean } | null;
        }>;
      };

      const changedDep = body.departures[0]!;
      expect(changedDep.platformCode).toBe(overridePlatform);
      expect(changedDep.resolved?.tripId).toBe(embrTrip.tripId);
      expect(changedDep.resolved?.platformMatched).toBe(false);
      expect(changedDep.resolved?.platformCode).toBe(embrTrip.originPlatformCode);
      expect(changedDep.scheduledPlatformCode).toBe(embrTrip.originPlatformCode);
      expect(changedDep.platformChanged).toBe(true);

      const unresolvedDep = body.departures[1]!;
      expect(unresolvedDep.resolved).toBeNull();
      expect(unresolvedDep.scheduledPlatformCode).toBeNull();
      expect(unresolvedDep.platformChanged).toBe(false);

      // Switching live ETD back to scheduled platform flips platformChanged to false.
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 2,
        etdByStation: {
          EMBR: [
            {
              destinationStationId: embrTrip.terminusStationId,
              destinationName: embrTrip.terminusStationId,
              minutes: expectedMins,
              isLeaving: expectedMins === 0,
              platformCode: embrTrip.originPlatformCode,
              lineId: embrTrip.lineId,
            },
          ],
        },
      }));

      const matchedBody = (await (await fetch(`${baseUrl}/v1/departures/EMBR`)).json()) as {
        departures: Array<{
          platformCode: string;
          scheduledPlatformCode: string | null;
          platformChanged: boolean;
        }>;
      };
      expect(matchedBody.departures[0]?.platformCode).toBe(embrTrip.originPlatformCode);
      expect(matchedBody.departures[0]?.scheduledPlatformCode).toBe(embrTrip.originPlatformCode);
      expect(matchedBody.departures[0]?.platformChanged).toBe(false);

      // Dynamic short-turn ETDs without a raw lineId (e.g. legacy "WHITE") backfill lineId from resolved trip.
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 3,
        etdByStation: {
          EMBR: [
            {
              destinationStationId: embrTrip.terminusStationId,
              destinationName: embrTrip.terminusStationId,
              minutes: expectedMins,
              isLeaving: expectedMins === 0,
              platformCode: embrTrip.originPlatformCode,
              lineId: undefined,
            },
          ],
        },
      }));

      const uncoloredBody = (await (await fetch(`${baseUrl}/v1/departures/EMBR`)).json()) as {
        departures: Array<{
          lineId?: string;
          resolved: { tripId: string; lineId: string } | null;
        }>;
      };
      expect(uncoloredBody.departures[0]?.resolved?.tripId).toBe(embrTrip.tripId);
      expect(uncoloredBody.departures[0]?.lineId).toBe(embrTrip.lineId);
    } finally {
      await server.close();
    }
  });

  it("includes data-derived lineHealth on GET /v1/alerts and respects ?lineId (T-39)", async () => {
    const server = createBackendServer({
      config: loadConfig({ PORT: "0", RAW_LOG_DIR: "off", SESSION_TTL_MS: "14400000" }),
      staticData,
      nowMs: () => baseEpochMs,
      enablePoller: false,
    });
    const boundPort = await server.start(0);
    const baseUrl = `http://127.0.0.1:${boundPort}`;

    try {
      server.snapshotStore.update((cur) => ({
        ...cur,
        version: 1,
        updatedAtMs: baseEpochMs,
        tripUpdatesUpdatedAtMs: baseEpochMs,
        etdUpdatedAtMs: baseEpochMs,
        alertsUpdatedAtMs: baseEpochMs,
      }));

      const resAll = await fetch(`${baseUrl}/v1/alerts`);
      expect(resAll.status).toBe(200);
      const bodyAll = (await resAll.json()) as {
        lineHealth: Array<{
          lineId: string;
          activeTrains: number;
          status: string;
          summary: string;
        }>;
      };
      expect(Array.isArray(bodyAll.lineHealth)).toBe(true);
      expect(bodyAll.lineHealth.length).toBe(
        staticData.lines.filter((l) => l.kind === "rail").length,
      );
      expect(bodyAll.lineHealth.some((h) => h.lineId === "yellow")).toBe(true);

      const resYellow = await fetch(`${baseUrl}/v1/alerts?lineId=yellow`);
      expect(resYellow.status).toBe(200);
      const bodyYellow = (await resYellow.json()) as {
        lineHealth: Array<{ lineId: string }>;
      };
      expect(bodyYellow.lineHealth.map((h) => h.lineId)).toEqual(["yellow"]);
    } finally {
      await server.close();
    }
  });
});
