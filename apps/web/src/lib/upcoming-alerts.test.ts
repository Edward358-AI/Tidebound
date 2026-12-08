import {
  BOARDING_LEAD_SEC,
  createActiveTripSession,
  TRANSFER_LEAD_SEC,
  type TripItinerary,
  type TripLeg,
} from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import { getStationName } from "./bart-static";
import type { StopAlarm, SyncSession } from "./types";
import {
  buildUpcomingAlerts,
  clearSyncAlertOverrides,
  pickNearestUpcomingAlert,
  readSyncAlertOverrides,
  resolveEffectiveSyncCategories,
  writeSyncAlertOverrides,
} from "./upcoming-alerts";

function makeLeg(overrides: Partial<TripLeg>): TripLeg {
  return {
    tripId: "trip-1",
    routeId: "blue",
    lineId: "blue",
    headsign: "Daly City",
    directionId: 1,
    originStationId: "DUBL",
    originPlatformStopId: "DUBL-2",
    originPlatformCode: "2",
    originStopIndex: 0,
    destinationStationId: "EMBR",
    destinationPlatformStopId: "EMBR-2",
    destinationPlatformCode: "2",
    destinationStopIndex: 10,
    departureSec: 36_000,
    arrivalSec: 38_400,
    scheduledDepartureSec: 36_000,
    scheduledArrivalSec: 38_400,
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    stopCount: 10,
    realtime: true,
    ...overrides,
  };
}

describe("upcoming-alerts", () => {
  it("sorts nearest-to-ringing across stop alarms, sync boarding, and sync transfer alerts", () => {
    const leg0 = makeLeg({
      tripId: "t1",
      originStationId: "DUBL",
      destinationStationId: "COLS",
      departureSec: 36_000, // ring at 35,400
      arrivalSec: 36_900,
    });
    const leg1 = makeLeg({
      tripId: "t2",
      originStationId: "COLS",
      destinationStationId: "EMBR",
      departureSec: 37_200, // ring at 36,600
      arrivalSec: 38_100,
    });

    const syncSession: SyncSession = {
      code: "K7P4M2",
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
      expiresAtMs: 9_999_999,
      hostRiderId: "rider-1",
      isLocked: false,
      revision: 1,
      padding: { minMinutes: 5, maxMinutes: 8 },
      status: "SYNC_OK",
      lastSnapshotVersion: 1,
      lastBreakReasons: [],
      riders: [
        { id: "rider-1", label: "You", origin: "DUBL", joinedAtMs: 1_000, progress: "WAITING" },
        { id: "rider-2", label: "Sam", origin: "HAYW", joinedAtMs: 1_100, progress: "WAITING" },
      ],
      destination: "EMBR",
      itinerary: {
        kind: "nexus-board",
        serviceDate: "20261204",
        meetStationId: "COLS",
        sharedTripId: "t2",
        sharedLineId: "blue",
        meetTimeSec: 37_200,
        destination: "EMBR",
        arrivalSpreadSec: 60,
        totalWaitSec: 60,
        withinPadding: true,
        scoreSec: 60,
        riders: [
          {
            riderId: "rider-1",
            origin: "DUBL",
            approachLegs: [leg0],
            approachTransfers: [],
            sharedLeg: leg1,
            legs: [leg0, leg1],
            transfers: [],
            departureSec: leg0.departureSec,
            arrivalAtMeetSec: leg0.arrivalSec,
            finalArrivalSec: leg1.arrivalSec,
            meetWaitSec: 300,
            instructions: [],
          },
          {
            riderId: "rider-2",
            origin: "HAYW",
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: leg1,
            legs: [leg1],
            transfers: [],
            departureSec: leg1.departureSec,
            arrivalAtMeetSec: leg1.departureSec,
            finalArrivalSec: leg1.arrivalSec,
            meetWaitSec: 0,
            instructions: [],
          },
        ],
        request: {
          riders: [
            { id: "rider-1", origin: "DUBL", earliestDepartureSec: 35_000 },
            { id: "rider-2", origin: "HAYW", earliestDepartureSec: 35_000 },
          ],
          destination: "EMBR",
          serviceDate: "20261204",
          timeSec: 35_000,
          padding: { minMinutes: 5, maxMinutes: 8 },
          maxTransfersPerRider: 1,
          searchWindowSec: 3600,
          fareCategory: "clipper",
          allowRelaxedPadding: true,
          includeBus: false,
        },
      },
    };

    const earlierAlarm: StopAlarm = {
      id: "alarm-1",
      tripId: "trip-alarm",
      lineId: "green",
      headsign: "Daly City",
      stationId: "BAYF",
      leadMinutes: 2,
      arrivalSec: 35_400,
      delaySec: 0,
      alarmSec: 35_280,
      createdAtMs: 1_000,
      state: "ARMED",
      muted: true,
    };

    const items = buildUpcomingAlerts({
      stopAlarms: [earlierAlarm],
      activeSync: { code: "K7P4M2", expiresAtMs: 9_999_999 },
      syncSession,
      myRiderId: "rider-1",
      nowSec: 35_100,
      syncOverrides: { boardingMuted: true },
      getStationName,
    });

    expect(items.map((i) => i.kind)).toEqual([
      "stop-alarm",
      "sync-boarding",
      "sync-transfer",
      "sync-room",
    ]);
    expect(items[0]).toMatchObject({ kind: "stop-alarm", ringSec: 35_280, muted: true });
    expect(items[1]).toMatchObject({
      kind: "sync-boarding",
      ringSec: 36_000 - BOARDING_LEAD_SEC,
      muted: true,
    });
    expect(items[2]).toMatchObject({
      kind: "sync-transfer",
      ringSec: 37_200 - TRANSFER_LEAD_SEC,
      muted: false,
    });

    const picked = pickNearestUpcomingAlert(items);
    expect(picked?.totalCount).toBe(4);
    expect(picked?.nearest.id).toBe("stop-alarm:alarm-1");

    // Canceling sync-boarding removes it while leaving sync-transfer intact
    const afterCancel = buildUpcomingAlerts({
      stopAlarms: [],
      activeSync: { code: "K7P4M2", expiresAtMs: 9_999_999 },
      syncSession,
      myRiderId: "rider-1",
      nowSec: 35_100,
      syncOverrides: { canceledIds: ["sync-boarding:K7P4M2"] },
      getStationName,
    });
    expect(afterCancel.map((i) => i.kind)).toEqual(["sync-transfer", "sync-room"]);
    expect(pickNearestUpcomingAlert(afterCancel)?.nearest.kind).toBe("sync-transfer");
  });

  it("prioritizes FIRED alarms and BROKEN sync rooms ahead of future armed alerts", () => {
    const fired: StopAlarm = {
      id: "alarm-fired",
      tripId: "t-fired",
      lineId: "red",
      headsign: "Richmond",
      stationId: "ASHB",
      leadMinutes: 2,
      arrivalSec: 40_000,
      delaySec: 0,
      alarmSec: 39_880,
      createdAtMs: 1_000,
      state: "FIRED",
    };
    const armed: StopAlarm = {
      id: "alarm-armed",
      tripId: "t-armed",
      lineId: "yellow",
      headsign: "SFO",
      stationId: "EMBR",
      leadMinutes: 2,
      arrivalSec: 36_000,
      delaySec: 0,
      alarmSec: 35_880,
      createdAtMs: 1_000,
      state: "ARMED",
    };
    const items = buildUpcomingAlerts({
      stopAlarms: [armed, fired],
      activeSync: null,
      syncSession: null,
      myRiderId: null,
      nowSec: 35_500,
      getStationName,
    });
    expect(pickNearestUpcomingAlert(items)?.nearest.id).toBe("stop-alarm:alarm-fired");
  });

  it("persists per-sync overrides safely and resolves push categories", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    };
    writeSyncAlertOverrides(
      "ab12cd",
      { boardingMuted: true, canceledIds: ["sync-boarding:AB12CD"] },
      storage,
    );
    const loaded = readSyncAlertOverrides("AB12CD", storage);
    expect(loaded).toEqual({
      boardingMuted: true,
      canceledIds: ["sync-boarding:AB12CD"],
    });
    expect(
      resolveEffectiveSyncCategories(
        { enabled: true, syncCritical: true, syncUpdates: false },
        loaded,
      ),
    ).toEqual({
      critical: true,
      updates: false,
      boarding: false,
      transfer: true,
    });
    clearSyncAlertOverrides("AB12CD", storage);
    expect(readSyncAlertOverrides("AB12CD", storage)).toEqual({});
  });

  it("includes active-trip items, suppresses duplicate sourceActiveTripId stop alarms, and omits COMPLETED trips", () => {
    const leg0 = makeLeg({
      tripId: "t-solo-1",
      originStationId: "DUBL",
      destinationStationId: "COLS",
      departureSec: 36_000,
      arrivalSec: 36_900,
    });
    const leg1 = makeLeg({
      tripId: "t-solo-2",
      originStationId: "COLS",
      destinationStationId: "EMBR",
      departureSec: 37_200,
      arrivalSec: 38_100,
    });
    const itin: TripItinerary = {
      origin: "DUBL",
      destination: "EMBR",
      serviceDate: "20261204",
      legs: [leg0, leg1],
      transfers: [],
      departureSec: leg0.departureSec,
      arrivalSec: leg1.arrivalSec,
      durationSec: leg1.arrivalSec - leg0.departureSec,
      transferCount: 1,
      fareCents: 600,
      fareCategory: "clipper",
    };

    const activeTrip = createActiveTripSession({
      id: "solo-trip-1",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    const autoAlarm: StopAlarm = {
      id: "auto-alarm-1",
      tripId: "t-solo-1",
      lineId: "blue",
      headsign: "Daly City",
      stationId: "COLS",
      leadMinutes: 2,
      arrivalSec: 36_900,
      delaySec: 0,
      alarmSec: 36_780,
      createdAtMs: 1_000,
      state: "ARMED",
      sourceActiveTripId: "solo-trip-1",
      returnPath: "trip",
    };
    const unrelatedManualAlarm: StopAlarm = {
      id: "manual-alarm-1",
      tripId: "other-trip",
      lineId: "yellow",
      headsign: "SFO",
      stationId: "POWL",
      leadMinutes: 2,
      arrivalSec: 39_000,
      delaySec: 0,
      alarmSec: 38_880,
      createdAtMs: 1_000,
      state: "ARMED",
    };

    const items = buildUpcomingAlerts({
      stopAlarms: [autoAlarm, unrelatedManualAlarm],
      activeSync: null,
      syncSession: null,
      activeTrip,
      myRiderId: null,
      nowSec: 35_100,
      getStationName,
    });

    expect(items.some((i) => i.id === "stop-alarm:auto-alarm-1")).toBe(false);
    expect(items.some((i) => i.id === "stop-alarm:manual-alarm-1")).toBe(true);
    expect(items.some((i) => i.kind === "active-trip-boarding" && i.href === "/trip")).toBe(true);
    expect(items.some((i) => i.kind === "active-trip-transfer" && i.href === "/trip")).toBe(true);
    expect(items.some((i) => i.kind === "active-trip-live" && i.href === "/trip")).toBe(true);

    // Completed active trips never emit upcoming alerts
    const completedItems = buildUpcomingAlerts({
      stopAlarms: [],
      activeSync: null,
      syncSession: null,
      activeTrip: { ...activeTrip, planStatus: "COMPLETED", progress: "ARRIVED" },
      myRiderId: null,
      nowSec: 39_000,
      getStationName,
    });
    expect(completedItems).toHaveLength(0);
  });
});
