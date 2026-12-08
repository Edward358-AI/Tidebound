// @vitest-environment jsdom
import type { RideLogEntry } from "@tidebound/bart-math";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildSyncReceiptId,
  dismissSyncReceipt,
  isSyncReceiptDismissed,
  readRideLogbook,
} from "./ride-log-storage";
import {
  maybeSaveCompletedSyncRide,
  removeSyncRideReceipt,
  restoreSyncRideReceipt,
} from "./sync-ride-log";
import type { SyncSession } from "./types";

const buildSyncRideReceiptOfflineMock = vi.fn();
const loadOfflineEngineMock = vi.fn(async () => ({
  buildSyncRideReceiptOffline: buildSyncRideReceiptOfflineMock,
}));

vi.mock("./offline-loader", () => ({
  loadOfflineEngine: () => loadOfflineEngineMock(),
}));

function makeSyncSession(progress: "WAITING" | "BOARDED" | "ARRIVED" | "LIKELY_ARRIVED", legCount = 1): SyncSession {
  const leg = {
    tripId: "T-SYNC-1",
    routeId: "R-Y",
    lineId: "yellow",
    headsign: "SFO",
    directionId: 1 as const,
    originStationId: "ROCK",
    originPlatformStopId: "ROCK_1",
    originPlatformCode: "1",
    originStopIndex: 0,
    destinationStationId: "EMBR",
    destinationPlatformStopId: "EMBR_1",
    destinationPlatformCode: "1",
    destinationStopIndex: 5,
    departureSec: 36_000,
    arrivalSec: 37_500,
    scheduledDepartureSec: 36_000,
    scheduledArrivalSec: 37_500,
    departureDelaySec: 0,
    arrivalDelaySec: 60,
    stopCount: 5,
    realtime: true,
  };
  return {
    code: "K7P4M2",
    status: progress === "ARRIVED" || progress === "LIKELY_ARRIVED" ? "COMPLETED" : "ACTIVE",
    destination: "EMBR",
    createdAtMs: 1_796_580_000_000,
    updatedAtMs: 1_796_581_500_000,
    expiresAtMs: 1_796_594_400_000,
    riders: [
      {
        id: "r-me",
        role: "host",
        label: "Alex",
        origin: "ROCK",
        ready: true,
        progress,
        activeLegIndex: 0,
        joinedAtMs: 1_796_580_000_000,
      },
      {
        id: "r-friend",
        role: "member",
        label: "Sam",
        origin: "MCAR",
        ready: true,
        progress,
        activeLegIndex: 0,
        joinedAtMs: 1_796_580_100_000,
      },
    ],
    itinerary: {
      serviceDate: "20261206",
      destination: "EMBR",
      meetStationId: "MCAR",
      sharedTripId: "T-SYNC-1",
      sharedArrivalSec: 37_500,
      request: { fareCategory: "clipper" },
      riders: [
        {
          riderId: "r-me",
          origin: "ROCK",
          legs: legCount > 0 ? [leg] : [],
          transfers: [],
        },
      ],
    },
  } as unknown as SyncSession;
}

const builtReceipt: RideLogEntry = {
  id: buildSyncReceiptId("K7P4M2", "20261206", "r-me"),
  version: 1,
  mode: "sync",
  syncRiderCount: 2,
  serviceDate: "20261206",
  startedAtMs: 1_796_580_000_000,
  completedAtMs: 1_796_581_500_000,
  originStationId: "ROCK",
  destinationStationId: "EMBR",
  legs: [
    {
      lineId: "yellow",
      routeId: "R-Y",
      tripId: "T-SYNC-1",
      headsign: "SFO",
      originStationId: "ROCK",
      destinationStationId: "EMBR",
      scheduledDepartureSec: 36_000,
      actualDepartureSec: 36_000,
      scheduledArrivalSec: 37_500,
      actualArrivalSec: 37_560,
      departureDelaySec: 0,
      arrivalDelaySec: 60,
      stopCount: 5,
      intermediateStationIds: ["MCAR", "19TH", "12TH", "WOAK"],
      distanceM: 18_500,
    },
  ],
  totalDistanceM: 18_500,
  totalDurationSec: 1_560,
  totalDelaySec: 60,
  transferCount: 0,
  fareCents: 465,
  fareCategory: "clipper",
  completionKind: "arrived",
  source: "web-manual",
};

describe("sync-ride-log (ACTIVE-TRIP §4.2.1)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    loadOfflineEngineMock.mockClear();
    buildSyncRideReceiptOfflineMock.mockReset();
    buildSyncRideReceiptOfflineMock.mockReturnValue(builtReceipt);
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("never loads offline-engine while unarrived, for 0-leg riders, or when tombstoned", async () => {
    expect(
      await maybeSaveCompletedSyncRide({
        session: makeSyncSession("BOARDED"),
        riderId: "r-me",
        completedAtMs: 1_796_581_500_000,
      }),
    ).toBeNull();
    expect(loadOfflineEngineMock).not.toHaveBeenCalled();

    expect(
      await maybeSaveCompletedSyncRide({
        session: makeSyncSession("ARRIVED", 0),
        riderId: "r-me",
        completedAtMs: 1_796_581_500_000,
      }),
    ).toBeNull();
    expect(loadOfflineEngineMock).not.toHaveBeenCalled();

    dismissSyncReceipt(builtReceipt.id);
    expect(
      await maybeSaveCompletedSyncRide({
        session: makeSyncSession("ARRIVED"),
        riderId: "r-me",
        completedAtMs: 1_796_581_500_000,
      }),
    ).toBeNull();
    expect(loadOfflineEngineMock).not.toHaveBeenCalled();
  });

  it("lazily saves a deterministic PII-free receipt on ARRIVED, skips reload on repeat ticks, and supports remove + restore undo", async () => {
    const saved = await maybeSaveCompletedSyncRide({
      session: makeSyncSession("ARRIVED"),
      riderId: "r-me",
      fareCategory: "clipper",
      completedAtMs: 1_796_581_500_000,
    });
    expect(saved?.id).toBe(builtReceipt.id);
    expect(loadOfflineEngineMock).toHaveBeenCalledTimes(1);
    expect(readRideLogbook()).toHaveLength(1);

    // Repeated socket tick does not reload offline-engine
    const again = await maybeSaveCompletedSyncRide({
      session: makeSyncSession("ARRIVED"),
      riderId: "r-me",
      fareCategory: "clipper",
      completedAtMs: 1_796_581_510_000,
    });
    expect(again?.id).toBe(builtReceipt.id);
    expect(loadOfflineEngineMock).toHaveBeenCalledTimes(1);

    // Removing tombstones it so a reload won't re-add it
    removeSyncRideReceipt(builtReceipt.id);
    expect(readRideLogbook()).toHaveLength(0);
    expect(isSyncReceiptDismissed(builtReceipt.id)).toBe(true);
    expect(
      await maybeSaveCompletedSyncRide({
        session: makeSyncSession("ARRIVED"),
        riderId: "r-me",
        completedAtMs: 1_796_581_520_000,
      }),
    ).toBeNull();

    // Undo restores both logbook entry and clears tombstone
    restoreSyncRideReceipt(builtReceipt);
    expect(readRideLogbook()).toHaveLength(1);
    expect(isSyncReceiptDismissed(builtReceipt.id)).toBe(false);
  });
});
