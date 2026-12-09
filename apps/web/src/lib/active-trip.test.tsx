// @vitest-environment jsdom
import {
  serviceClockToEpochSec,
  type TripItinerary,
  type TripLeg,
} from "@tidebound/bart-math";
import { STORAGE_KEYS } from "@tidebound/bart-ui";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ActiveTripProvider, useActiveTrip } from "@/lib/active-trip";
import { LiveDataProvider } from "@/lib/live-data";
import { PreferencesProvider, usePreferences } from "@/lib/preferences";
import { readRideLogbook } from "@/lib/ride-log-storage";
import { resetServerClockForTest, noteServerTime } from "@/lib/server-clock";
import type { StopAlarm } from "@/lib/types";

const mockRegisterAlarmPush = vi.fn().mockResolvedValue({ id: "push-reg-1", expiresAtMs: 9_999_999_999_999 });
const mockUnregisterAlarmPush = vi.fn().mockResolvedValue(undefined);
const mockFetchOverlay = vi.fn();
const mockFetchDepartures = vi.fn();
const mockLoadOfflineEngine = vi.fn();

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchAlerts: vi.fn(async () => ({
      alerts: [],
      planned: [],
      lineHealth: [],
      snapshot: { version: 1, updatedAtMs: Date.now(), ageMs: 0, stale: false },
    })),
    fetchOverlay: (...args: unknown[]) => mockFetchOverlay(...args),
    fetchDepartures: (...args: unknown[]) => mockFetchDepartures(...args),
  };
});

vi.mock("@/lib/realtime", () => ({
  getRealtimeSocket: () => ({ connected: true }),
  subscribeTrain: () => () => {},
  normalizeSocketTrain: (raw: unknown) => raw,
}));

vi.mock("@/lib/push", () => ({
  detectPushEnvironment: () => "supported",
  getExistingPushEndpoint: async () => "https://fcm.googleapis.com/fcm/send/test",
  registerAlarmPush: (...args: unknown[]) => mockRegisterAlarmPush(...args),
  unregisterAlarmPush: (...args: unknown[]) => mockUnregisterAlarmPush(...args),
}));

vi.mock("@/lib/offline-loader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/offline-loader")>();
  return {
    ...actual,
    loadOfflineEngine: (...args: unknown[]) => {
      mockLoadOfflineEngine(...args);
      return actual.loadOfflineEngine();
    },
  };
});

const SERVICE_DATE = "20261204";
const BASE_TIME_SEC = 8 * 3600 + 20 * 60; // 8:20 am PT

function epochMsForServiceSec(timeSec: number): number {
  return serviceClockToEpochSec({ serviceDate: SERVICE_DATE, timeSec }) * 1000;
}

function makeSampleItinerary(): TripItinerary {
  const leg: TripLeg = {
    tripId: "trip-solo-1",
    routeId: "yellow-s",
    lineId: "yellow",
    headsign: "SFO",
    directionId: 1,
    originStationId: "ROCK",
    originPlatformStopId: "C20-1",
    originPlatformCode: "1",
    originStopIndex: 0,
    destinationStationId: "EMBR",
    destinationPlatformStopId: "M16-1",
    destinationPlatformCode: "1",
    destinationStopIndex: 5,
    departureSec: BASE_TIME_SEC + 15 * 60, // 8:35 am (> 10 min ahead)
    arrivalSec: BASE_TIME_SEC + 35 * 60,
    scheduledDepartureSec: BASE_TIME_SEC + 15 * 60,
    scheduledArrivalSec: BASE_TIME_SEC + 35 * 60,
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    stopCount: 5,
    realtime: true,
  };
  return {
    origin: "ROCK",
    destination: "EMBR",
    serviceDate: SERVICE_DATE,
    legs: [leg],
    transfers: [],
    departureSec: leg.departureSec,
    arrivalSec: leg.arrivalSec,
    durationSec: leg.arrivalSec - leg.departureSec,
    transferCount: 0,
    fareCents: 465,
    fareCategory: "clipper",
  };
}

function Harness({ onReady }: { onReady: (api: { trip: ReturnType<typeof useActiveTrip>; prefs: ReturnType<typeof usePreferences> }) => void }) {
  const trip = useActiveTrip();
  const prefs = usePreferences();
  onReady({ trip, prefs });
  return (
    <div>
      <span data-testid="has-active">{String(trip.hasActiveSoloTrip)}</span>
      <span data-testid="progress">{trip.activeTrip?.progress ?? "none"}</span>
      <span data-testid="alarm-count">{prefs.stopAlarms.length}</span>
    </div>
  );
}

describe("ActiveTripProvider", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    window.localStorage.clear();
    resetServerClockForTest();
    mockRegisterAlarmPush.mockReset();
    mockRegisterAlarmPush.mockResolvedValue({ id: "push-reg-1", expiresAtMs: 9_999_999_999_999 });
    mockUnregisterAlarmPush.mockReset();
    mockUnregisterAlarmPush.mockResolvedValue(undefined);
    mockLoadOfflineEngine.mockClear();
    mockFetchOverlay.mockResolvedValue({
      overlay: { updatedAtMs: epochMsForServiceSec(BASE_TIME_SEC), trips: {} },
      snapshot: { version: 1, updatedAtMs: epochMsForServiceSec(BASE_TIME_SEC), ageMs: 0, stale: false },
    });
    mockFetchDepartures.mockResolvedValue({
      stationId: "ROCK",
      stationName: "Rockridge",
      departures: [],
      scheduled: [],
      alerts: [],
      snapshot: { version: 1, updatedAtMs: epochMsForServiceSec(BASE_TIME_SEC), ageMs: 0, stale: false },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it("stays completely idle on cold load when activeTrip === null (no heavy engine load, no polling)", async () => {
    let api: { trip: ReturnType<typeof useActiveTrip>; prefs: ReturnType<typeof usePreferences> } | null = null;
    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <ActiveTripProvider>
            <Harness onReady={(a) => { api = a; }} />
          </ActiveTripProvider>
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await waitFor(() => expect(api?.trip.hydrated).toBe(true));
    expect(screen.getByTestId("has-active").textContent).toBe("false");
    expect(mockLoadOfflineEngine).not.toHaveBeenCalled();
    expect(mockFetchDepartures).not.toHaveBeenCalled();
  });

  it("starts a trip, registers silent boarding push -> swaps to auto stop alarm on BOARDED -> cleans up only auto alarms on endTrip without touching manual alarms", async () => {
    vi.spyOn(Date, "now").mockReturnValue(epochMsForServiceSec(BASE_TIME_SEC));

    // Seed an unrelated manual stop alarm + enable notification prefs
    const manualAlarm: StopAlarm = {
      id: "manual-alarm-keep",
      tripId: "unrelated-trip-99",
      lineId: "red",
      headsign: "Richmond",
      stationId: "ASHB",
      leadMinutes: 2,
      arrivalSec: BASE_TIME_SEC + 3600,
      delaySec: 0,
      alarmSec: BASE_TIME_SEC + 3480,
      createdAtMs: epochMsForServiceSec(BASE_TIME_SEC),
      state: "ARMED",
    };
    window.localStorage.setItem(STORAGE_KEYS.stopAlarms, JSON.stringify([manualAlarm]));
    window.localStorage.setItem(
      STORAGE_KEYS.notificationPrefs,
      JSON.stringify({ enabled: true, stopAlarms: true, syncCritical: true, syncUpdates: true }),
    );

    let api!: { trip: ReturnType<typeof useActiveTrip>; prefs: ReturnType<typeof usePreferences> };
    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <ActiveTripProvider>
            <Harness onReady={(a) => { api = a; }} />
          </ActiveTripProvider>
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await waitFor(() => expect(api.trip.hydrated).toBe(true));

    const itin = makeSampleItinerary();
    act(() => {
      api.trip.startTrip(itin, "clipper");
    });

    await waitFor(() => expect(screen.getByTestId("has-active").textContent).toBe("true"));
    // Persisted in localStorage
    expect(window.localStorage.getItem(STORAGE_KEYS.activeTrip)).toContain("trip-solo-1");

    // Silent pre-boarding push registered (kind: "boarding", leadMinutes: 10, requestPermission: false)
    await waitFor(() =>
      expect(mockRegisterAlarmPush).toHaveBeenCalledWith(
        expect.objectContaining({
          tripId: "trip-solo-1",
          stationId: "ROCK",
          kind: "boarding",
          leadMinutes: 10,
          returnPath: "trip",
        }),
        { requestPermission: false },
      ),
    );

    // Mark BOARDED -> cancels boarding push and arms auto exit StopAlarm tagged with sourceActiveTripId
    act(() => {
      api.trip.markBoarded();
    });

    await waitFor(() => {
      const autoAlarm = api.prefs.stopAlarms.find((a) => a.tripId === "trip-solo-1");
      expect(autoAlarm).toBeDefined();
      expect(autoAlarm?.sourceActiveTripId).toBe(api.trip.activeTrip?.id);
      expect(autoAlarm?.returnPath).toBe("trip");
    });
    expect(mockUnregisterAlarmPush).toHaveBeenCalledWith(
      expect.objectContaining({ tripId: "trip-solo-1", kind: "boarding" }),
    );

    // End trip (discard) -> cleans up auto alarm, preserves unrelated manual alarm, writes nothing to logbook
    await act(async () => {
      await api.trip.endTrip({ savePartial: false });
    });

    expect(api.trip.activeTrip).toBeNull();
    expect(api.prefs.stopAlarms.some((a) => a.tripId === "trip-solo-1")).toBe(false);
    expect(api.prefs.stopAlarms.some((a) => a.tripId === "unrelated-trip-99")).toBe(true);
    expect(readRideLogbook()).toHaveLength(0);
  });

  it("does not hammer registerAlarmPush when push registration returns null", async () => {
    vi.spyOn(Date, "now").mockReturnValue(epochMsForServiceSec(BASE_TIME_SEC));
    mockRegisterAlarmPush.mockResolvedValue(null);
    window.localStorage.setItem(
      STORAGE_KEYS.notificationPrefs,
      JSON.stringify({ enabled: true, stopAlarms: true, syncCritical: true, syncUpdates: true }),
    );

    let api!: { trip: ReturnType<typeof useActiveTrip>; prefs: ReturnType<typeof usePreferences> };
    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <ActiveTripProvider>
            <Harness onReady={(a) => { api = a; }} />
          </ActiveTripProvider>
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await waitFor(() => expect(api.trip.hydrated).toBe(true));
    act(() => {
      api.trip.startTrip(makeSampleItinerary(), "clipper");
    });

    await waitFor(() => expect(mockRegisterAlarmPush).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 80));
    expect(mockRegisterAlarmPush).toHaveBeenCalledTimes(1);
  });

  it("forces fresh overlay fetches on 10s poll ticks (even when sim clock is paused) and bypasses cache on server clock rewind", async () => {
    await import("@/lib/offline-engine");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const baseMs = epochMsForServiceSec(BASE_TIME_SEC);
    vi.setSystemTime(baseMs);
    mockFetchOverlay.mockClear();

    const activeTripOverlayCalls = () =>
      mockFetchOverlay.mock.calls.filter((args) => args.length === 0).length;

    let api!: { trip: ReturnType<typeof useActiveTrip>; prefs: ReturnType<typeof usePreferences> };
    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <ActiveTripProvider>
            <Harness onReady={(a) => { api = a; }} />
          </ActiveTripProvider>
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    // Wait for initial async hydration (setTimeout is real since only Date/setInterval are faked)
    await new Promise((r) => setTimeout(r, 20));
    expect(api.trip.hydrated).toBe(true);

    act(() => {
      api.trip.startTrip(makeSampleItinerary(), "clipper");
    });

    // Initial runTick fetches overlay #1
    await new Promise((r) => setTimeout(r, 50));
    expect(activeTripOverlayCalls()).toBe(1);

    // Quick user tap within OVERLAY_FRESH_MS without rewind reuses cachedLive (burst dedupe)
    await act(async () => {
      await api.trip.skipTrain();
    });
    expect(activeTripOverlayCalls()).toBe(1);

    // Server clock rewinds backward (simulator reset) -> next user action must NOT reuse cachedLive
    noteServerTime(
      { version: 2, updatedAtMs: baseMs - 60_000, ageMs: 0, stale: false },
      baseMs,
    );
    mockFetchOverlay.mockResolvedValueOnce({
      overlay: { updatedAtMs: baseMs - 60_000, trips: {} },
      snapshot: { version: 2, updatedAtMs: baseMs - 60_000, ageMs: 0, stale: false },
    });
    await act(async () => {
      await api.trip.skipTrain();
    });
    expect(activeTripOverlayCalls()).toBe(2);

    // Pause simulator clock so serverNowMs stays pinned at fetchedAtMs while 10s poll fires -> poll must still fetch fresh
    noteServerTime(
      { version: 3, updatedAtMs: baseMs - 60_000, ageMs: 0, stale: false },
      baseMs + 10_000,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(activeTripOverlayCalls()).toBe(3);
  });
});
