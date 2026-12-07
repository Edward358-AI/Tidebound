// @vitest-environment jsdom
import { STORAGE_KEYS } from "@tidebound/bart-ui";
import { serviceClockToEpochSec, type TrainPosition } from "@tidebound/bart-math";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { StopAlarmMonitor } from "@/components/shell/StopAlarmMonitor";
import { LiveDataProvider } from "@/lib/live-data";
import { loadOfflineEngine } from "@/lib/offline-loader";
import { PreferencesProvider, usePreferences } from "@/lib/preferences";
import { resetServerClockForTest } from "@/lib/server-clock";
import type { SnapshotMeta, StopAlarm, UpcomingStop } from "@/lib/types";

const trainListeners = new Map<string, Set<(payload: unknown) => void>>();
const mockUnregisterAlarmPush = vi.fn().mockResolvedValue(undefined);

vi.mock("next/navigation", () => ({
  usePathname: () => "/departures",
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchAlerts: vi.fn(async () => ({
      alerts: [],
      planned: [],
      snapshot: { version: 1, updatedAtMs: Date.now(), ageMs: 0, stale: false },
    })),
    fetchOverlay: vi.fn(async () => ({
      overlay: { updatedAtMs: Date.now(), trips: {} },
      snapshot: { version: 1, updatedAtMs: Date.now(), ageMs: 0, stale: false },
    })),
  };
});

vi.mock("@/lib/realtime", () => ({
  getRealtimeSocket: () => ({ connected: true }),
  subscribeTrain: (tripId: string, cb: (payload: unknown) => void) => {
    let set = trainListeners.get(tripId);
    if (!set) {
      set = new Set();
      trainListeners.set(tripId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  },
  normalizeSocketTrain: (raw: unknown) => raw,
}));

vi.mock("@/lib/push", () => ({
  detectPushEnvironment: () => "unsupported",
  getExistingPushEndpoint: async () => null,
  unregisterAlarmPush: (...args: unknown[]) => mockUnregisterAlarmPush(...args),
}));

const SERVICE_DATE = "20261204";
const BASE_TIME_SEC = 8 * 3600 + 25 * 60; // 8:25 am PT
const ARRIVAL_SEC = 8 * 3600 + 30 * 60; // 8:30 am PT
const LEAD_MINUTES = 2 as const;
const ALARM_SEC = ARRIVAL_SEC - LEAD_MINUTES * 60; // 8:28 am PT

function epochMsForServiceSec(timeSec: number): number {
  return serviceClockToEpochSec({ serviceDate: SERVICE_DATE, timeSec }) * 1000;
}

function makeArmedAlarm(overrides?: Partial<StopAlarm>): StopAlarm {
  return {
    id: "alarm-T1",
    tripId: "T1",
    lineId: "yellow",
    headsign: "Antioch",
    stationId: "EMBR",
    leadMinutes: LEAD_MINUTES,
    arrivalSec: ARRIVAL_SEC,
    delaySec: 0,
    alarmSec: ALARM_SEC,
    serviceDate: SERVICE_DATE,
    createdAtMs: epochMsForServiceSec(BASE_TIME_SEC),
    state: "ARMED",
    ...overrides,
  };
}

function makeSnapshot(version = 2): SnapshotMeta {
  return {
    version,
    updatedAtMs: Date.now(),
    ageMs: 0,
    stale: false,
  };
}

function emitTrainUpdate(
  tripId: string,
  train: (TrainPosition & { upcomingStops?: UpcomingStop[] }) | null,
): void {
  for (const cb of trainListeners.get(tripId) ?? []) {
    cb({ tripId, train, snapshot: makeSnapshot() });
  }
}

function makeTrainPayload(upcomingStops: UpcomingStop[]): TrainPosition & {
  upcomingStops: UpcomingStop[];
} {
  return {
    tripId: "T1",
    routeId: "R1",
    lineId: "yellow",
    headsign: "Antioch",
    directionId: 1,
    lat: 37.79,
    lng: -122.39,
    bearingDeg: 45,
    status: "IN_TRANSIT",
    previousStationId: "MONT",
    nextStationId: "EMBR",
    nextPlatformStopId: "EMBR-2",
    nextPlatformCode: "2",
    progress: 0.5,
    delaySec: upcomingStops[0]?.delaySec ?? 0,
    etaNextSec: 120,
    realtime: true,
    approximate: true,
    upcomingStops,
  };
}

function installMatchMediaStub(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function ToastProbe() {
  const { toast, stopAlarms } = usePreferences();
  return (
    <>
      <div data-testid="toast-text">{toast?.text ?? ""}</div>
      <div data-testid="alarm-state">{stopAlarms[0]?.state ?? "NONE"}</div>
      <div data-testid="alarm-reason">{stopAlarms[0]?.cancelReason ?? ""}</div>
    </>
  );
}

function renderMonitor() {
  return render(
    <PreferencesProvider>
      <LiveDataProvider>
        <StopAlarmMonitor />
        <ToastProbe />
      </LiveDataProvider>
    </PreferencesProvider>,
  );
}

describe("StopAlarmMonitor", () => {
  const notificationSpy = vi.fn();
  const originalNotification = globalThis.Notification;

  // Warm the lazy offline-engine dynamic import before fake timers run.
  beforeAll(async () => {
    await loadOfflineEngine();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(epochMsForServiceSec(BASE_TIME_SEC));
    window.localStorage.clear();
    resetServerClockForTest();
    installMatchMediaStub();
    trainListeners.clear();
    mockUnregisterAlarmPush.mockClear();
    notificationSpy.mockClear();

    class MockNotification {
      static permission: NotificationPermission = "granted";
      constructor(title: string, options?: NotificationOptions) {
        notificationSpy(title, options);
      }
    }
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      writable: true,
      value: MockNotification,
    });

    window.localStorage.setItem(
      STORAGE_KEYS.notificationPrefs,
      JSON.stringify({ enabled: true, stopAlarms: true }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetServerClockForTest();
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
  });

  it("fires an armed alarm once when Pacific service clock reaches alarmSec without duplicate triggers", async () => {
    window.localStorage.setItem(STORAGE_KEYS.stopAlarms, JSON.stringify([makeArmedAlarm()]));
    renderMonitor();

    await act(async () => {
      await Promise.resolve();
    });

    // Advance to 1 second before alarmSec (8:27:59 am).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 59_000);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("alarm-state").textContent).toBe("ARMED");
    expect(notificationSpy).not.toHaveBeenCalled();

    // Reach alarmSec (8:28:00 am).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    const alertBanner = screen.getByRole("alert");
    expect(alertBanner.textContent).toContain("Stop alarm: approaching Embarcadero in ~2 min (toward Antioch).");
    expect(screen.getByTestId("alarm-state").textContent).toBe("FIRED");
    expect(notificationSpy).toHaveBeenCalledTimes(1);

    // Subsequent 1s clock ticks do not fire duplicates.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(notificationSpy).toHaveBeenCalledTimes(1);
  });

  it("defers firing on live >=60s delay updates from subscribeTrain and shows moved toast", async () => {
    window.localStorage.setItem(STORAGE_KEYS.stopAlarms, JSON.stringify([makeArmedAlarm()]));
    renderMonitor();

    await act(async () => {
      await Promise.resolve();
    });

    const delayedArrivalSec = ARRIVAL_SEC + 180; // +3 min -> 8:33 am, alarm moved to 8:31 am
    await act(async () => {
      emitTrainUpdate(
        "T1",
        makeTrainPayload([
          {
            stationId: "EMBR",
            platformCode: "2",
            arrivalSec: delayedArrivalSec,
            scheduledArrivalSec: ARRIVAL_SEC,
            delaySec: 180,
          },
        ]),
      );
    });

    expect(screen.getByTestId("toast-text").textContent).toBe("Alarm moved to 8:31 am");
    expect(screen.getByTestId("alarm-state").textContent).toBe("ARMED");

    // Passing the original 8:28 am threshold does NOT fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("alarm-state").textContent).toBe("ARMED");

    // Advancing to the delayed 8:31 am threshold fires the alarm.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    });
    expect(screen.getByRole("alert").textContent).toContain("approaching Embarcadero");
    expect(screen.getByTestId("alarm-state").textContent).toBe("FIRED");
  });

  it("transitions to CANCELED and renders canceled banner when train is canceled or stop is skipped", async () => {
    window.localStorage.setItem(STORAGE_KEYS.stopAlarms, JSON.stringify([makeArmedAlarm()]));
    renderMonitor();

    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      emitTrainUpdate("T1", null);
    });

    expect(screen.getByTestId("alarm-state").textContent).toBe("CANCELED");
    expect(screen.getByTestId("alarm-reason").textContent).toBe(
      "Train canceled or no longer active.",
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Stop alarm canceled for Embarcadero: Train canceled or no longer active.",
    );

    cleanup();

    // Skipped stop case.
    window.localStorage.setItem(STORAGE_KEYS.stopAlarms, JSON.stringify([makeArmedAlarm()]));
    renderMonitor();

    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      emitTrainUpdate(
        "T1",
        makeTrainPayload([
          {
            stationId: "EMBR",
            platformCode: "2",
            arrivalSec: ARRIVAL_SEC,
            scheduledArrivalSec: ARRIVAL_SEC,
            delaySec: 0,
            skipped: true,
          },
        ]),
      );
    });

    expect(screen.getByTestId("alarm-state").textContent).toBe("CANCELED");
    expect(screen.getByTestId("alarm-reason").textContent).toBe("Train is skipping Embarcadero.");
    expect(screen.getByRole("alert").textContent).toContain(
      "Stop alarm canceled for Embarcadero: Train is skipping Embarcadero.",
    );
  });
});
