// @vitest-environment jsdom
import { timetable } from "@tidebound/bart-data";
import { serviceClockToEpochSec, type RealtimeOverlay } from "@tidebound/bart-math";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FreshnessPill } from "@/components/shell/FreshnessPill";
import { LiveDataProvider, useLiveData, useLiveTrainDetail, useLiveTrains } from "@/lib/live-data";
import * as offlineLoader from "@/lib/offline-loader";
import { loadOfflineEngine } from "@/lib/offline-loader";
import { PreferencesProvider } from "@/lib/preferences";
import { resetServerClockForTest } from "@/lib/server-clock";
import type { SnapshotMeta, TrackedTrain } from "@/lib/types";

const mockFetchAlerts = vi.fn();
const mockFetchOverlay = vi.fn();
const mockFetchTrains = vi.fn();
const mockFetchTrainDetail = vi.fn();
const mockFetchDepartures = vi.fn();

const trainSubscribers = new Map<string, Set<(payload: unknown) => void>>();
const mockUnsubSpies: Array<ReturnType<typeof vi.fn>> = [];

vi.mock("next/navigation", () => ({
  usePathname: () => "/map",
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchAlerts: (...args: unknown[]) => mockFetchAlerts(...args),
    fetchOverlay: (...args: unknown[]) => mockFetchOverlay(...args),
    fetchTrains: (...args: unknown[]) => mockFetchTrains(...args),
    fetchTrainDetail: (...args: unknown[]) => mockFetchTrainDetail(...args),
    fetchDepartures: (...args: unknown[]) => mockFetchDepartures(...args),
  };
});

vi.mock("@/lib/realtime", () => ({
  subscribeTrain: (tripId: string, cb: (payload: unknown) => void) => {
    let set = trainSubscribers.get(tripId);
    if (!set) {
      set = new Set();
      trainSubscribers.set(tripId, set);
    }
    set.add(cb);
    const unsub = vi.fn(() => {
      set?.delete(cb);
    });
    mockUnsubSpies.push(unsub);
    return unsub;
  },
  normalizeSocketTrain: (raw: TrackedTrain | null) =>
    raw ? { ...raw, upcomingStops: raw.upcomingStops ?? [] } : null,
  getRealtimeSocket: () => null,
}));

function findActiveWeekdayMorningMs(): number {
  const weekdayCal = Object.values(timetable.services).find(
    (c) => c.days[0] === 1 && c.days[1] === 1 && c.days[2] === 1,
  );
  if (!weekdayCal) throw new Error("Expected a weekday calendar in bart-data");
  const y = Number(weekdayCal.startDate.slice(0, 4));
  const m = Number(weekdayCal.startDate.slice(4, 6)) - 1;
  const d = Number(weekdayCal.startDate.slice(6, 8));
  const cursor = new Date(Date.UTC(y, m, d, 16, 0, 0));
  while (cursor.getUTCDay() !== 1) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const yyyy = cursor.getUTCFullYear();
  const mm = String(cursor.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(cursor.getUTCDate()).padStart(2, "0");
  return serviceClockToEpochSec({ serviceDate: `${yyyy}${mm}${dd}`, timeSec: 8 * 3600 + 30 * 60 }) * 1000;
}

function makeSnapshot(version: number, ageMs: number, stale = false): SnapshotMeta {
  const now = Date.now();
  return {
    version,
    updatedAtMs: now - ageMs,
    ageMs,
    stale,
  };
}

function makeTrain(tripId: string, overrides?: Partial<TrackedTrain>): TrackedTrain {
  return {
    tripId,
    routeId: "R1",
    lineId: "yellow",
    headsign: "SFO",
    directionId: 0,
    lat: 37.79,
    lng: -122.39,
    bearingDeg: 180,
    status: "IN_TRANSIT",
    previousStationId: "WOAK",
    nextStationId: "EMBR",
    nextPlatformStopId: "EMBR-2",
    nextPlatformCode: "2",
    progress: 0.5,
    delaySec: 0,
    etaNextSec: 120,
    realtime: true,
    approximate: true,
    upcomingStops: [],
    ...overrides,
  };
}

function setNavigatorOnline(online: boolean): void {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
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

describe("LiveDataProvider and live hooks", () => {
  const baseNowMs = findActiveWeekdayMorningMs();

  // Warm the lazy offline-engine dynamic import before fake timers run so CI
  // module-load latency cannot race vi.advanceTimersByTimeAsync() microtasks.
  beforeAll(async () => {
    await loadOfflineEngine();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseNowMs);
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetServerClockForTest();
    installMatchMediaStub();
    setNavigatorOnline(true);
    setDocumentHidden(false);
    trainSubscribers.clear();
    mockUnsubSpies.length = 0;

    mockFetchAlerts.mockReset().mockImplementation(async () => ({
      alerts: [],
      planned: [],
      snapshot: makeSnapshot(1, 5_000),
    }));
    mockFetchOverlay.mockReset().mockImplementation(async () => ({
      overlay: { updatedAtMs: Date.now(), trips: {} } satisfies RealtimeOverlay,
      snapshot: makeSnapshot(1, 5_000),
    }));
    mockFetchTrains.mockReset().mockImplementation(async () => ({
      trains: [makeTrain("T-LIVE")],
      disruptions: [],
      snapshot: makeSnapshot(1, 4_000),
    }));
    mockFetchTrainDetail.mockReset().mockImplementation(async (tripId: string) => ({
      train: makeTrain(tripId),
      snapshot: makeSnapshot(1, 2_000),
    }));
    mockFetchDepartures.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setNavigatorOnline(true);
    setDocumentHidden(false);
    window.localStorage.clear();
    resetServerClockForTest();
  });

  it("keeps FreshnessPill live when older /v1/alerts snapshots arrive during active 10s train polls, and accepts alerts after >30s without live polls", async () => {
    let resolveAlertsFirst!: (value: unknown) => void;
    let resolveTrainsFirst!: (value: unknown) => void;

    mockFetchAlerts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAlertsFirst = resolve;
        }),
    );
    mockFetchTrains.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTrainsFirst = resolve;
        }),
    );

    let liveVersion = 10;
    mockFetchTrains.mockImplementation(async () => {
      liveVersion += 1;
      return {
        trains: [makeTrain("T-LIVE")],
        disruptions: [],
        snapshot: makeSnapshot(liveVersion, 4_000),
      };
    });
    mockFetchAlerts.mockImplementation(async () => ({
      alerts: [],
      planned: [],
      snapshot: makeSnapshot(99, 49_000),
    }));

    function LiveTrainsProbe() {
      const { snapshot } = useLiveData();
      useLiveTrains(10_000);
      return (
        <div data-testid="snap-meta" data-source={snapshot.source ?? "live"} data-version={snapshot.version} />
      );
    }

    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <FreshnessPill />
          <LiveTrainsProbe />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    await act(async () => {
      resolveTrainsFirst({
        trains: [makeTrain("T-LIVE")],
        disruptions: [],
        snapshot: makeSnapshot(10, 4_000),
      });
    });

    await act(async () => {
      resolveAlertsFirst({
        alerts: [],
        planned: [],
        snapshot: makeSnapshot(11, 49_000),
      });
    });

    expect(screen.getByTestId("snap-meta").getAttribute("data-source")).toBe("live");
    expect(screen.getByTestId("snap-meta").getAttribute("data-version")).toBe("10");
    expect(screen.getByLabelText(/Updated 4s ago/).textContent).toContain("Live");
    expect(screen.queryByText(/Data \d+ min old/)).toBeNull();

    for (let step = 0; step < 6; step++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(screen.queryByText(/Data \d+ min old/)).toBeNull();
      expect(screen.getByTestId("snap-meta").getAttribute("data-source")).toBe("live");
    }

    cleanup();

    // Alerts-only page: live snapshot reported once, then no live polls for > 30s.
    let reportLiveOnce: (() => void) | null = null;
    function AlertsOnlyProbe() {
      const { snapshot, reportSnapshot } = useLiveData();
      reportLiveOnce = () => reportSnapshot(makeSnapshot(10, 4_000), "live");
      return (
        <div data-testid="alerts-snap" data-source={snapshot.source ?? "live"} data-version={snapshot.version} />
      );
    }

    mockFetchAlerts.mockReset().mockImplementation(async () => ({
      alerts: [],
      planned: [],
      snapshot: makeSnapshot(12, 49_000),
    }));

    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <FreshnessPill />
          <AlertsOnlyProbe />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      reportLiveOnce?.();
    });
    expect(screen.getByTestId("alerts-snap").getAttribute("data-source")).toBe("live");

    // Next 60s alerts poll fires (> 30s after the single live snapshot) and is accepted.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(screen.getByTestId("alerts-snap").getAttribute("data-source")).toBe("alerts");
    expect(screen.getByTestId("alerts-snap").getAttribute("data-version")).toBe("12");
    expect(screen.getByLabelText(/Updated 49s ago/).textContent).toContain("Updated 49s ago");
  });

  it("transitions to offline with stored overlay estimates and recovers via 10s retry loop or online event", async () => {
    const delayedOverlay: RealtimeOverlay = {
      updatedAtMs: Date.now(),
      trips: { "T-DELAYED": { tripId: "T-DELAYED", delaySec: 180 } },
    };

    mockFetchOverlay.mockResolvedValue({
      overlay: delayedOverlay,
      snapshot: makeSnapshot(5, 3_000),
    });

    function OfflineProbe() {
      const { offline, storedOverlay } = useLiveData();
      const { trains, estimated } = useLiveTrains(10_000);
      return (
        <div
          data-testid="offline-probe"
          data-offline={String(offline)}
          data-estimated={String(estimated)}
          data-trains={trains.length}
          data-has-overlay={String(Boolean(storedOverlay?.overlay.trips["T-DELAYED"]))}
        />
      );
    }

    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <FreshnessPill />
          <OfflineProbe />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByTestId("offline-probe").getAttribute("data-offline")).toBe("false");
    expect(screen.getByTestId("offline-probe").getAttribute("data-has-overlay")).toBe("true");

    // Next poll cycle rejects with network offline error.
    mockFetchAlerts.mockRejectedValue(new TypeError("Failed to fetch"));
    mockFetchOverlay.mockRejectedValue(new TypeError("Failed to fetch"));
    mockFetchTrains.mockRejectedValue(new TypeError("Failed to fetch"));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    const probe = screen.getByTestId("offline-probe");
    expect(probe.getAttribute("data-offline")).toBe("true");
    expect(probe.getAttribute("data-estimated")).toBe("true");
    expect(probe.getAttribute("data-has-overlay")).toBe("true");
    expect(Number(probe.getAttribute("data-trains"))).toBeGreaterThan(0);
    expect(screen.getByLabelText(/Estimated/).textContent).toContain("Estimated");

    // Server comes back; 10s OFFLINE_RETRY_MS loop clears offline cleanly.
    mockFetchAlerts.mockResolvedValue({
      alerts: [],
      planned: [],
      snapshot: makeSnapshot(20, 2_000),
    });
    mockFetchOverlay.mockResolvedValue({
      overlay: delayedOverlay,
      snapshot: makeSnapshot(20, 2_000),
    });
    mockFetchTrains.mockResolvedValue({
      trains: [makeTrain("T-LIVE")],
      disruptions: [],
      snapshot: makeSnapshot(20, 2_000),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByTestId("offline-probe").getAttribute("data-offline")).toBe("false");
    expect(screen.getByTestId("offline-probe").getAttribute("data-estimated")).toBe("false");

    // Now test navigator.onLine === false + window "online" recovery.
    setNavigatorOnline(false);
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.getByTestId("offline-probe").getAttribute("data-offline")).toBe("true");

    const alertsBeforeOnline = mockFetchAlerts.mock.calls.length;
    setNavigatorOnline(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });

    expect(mockFetchAlerts.mock.calls.length).toBeGreaterThan(alertsBeforeOnline);
    expect(screen.getByTestId("offline-probe").getAttribute("data-offline")).toBe("false");
  });

  it("enforces 10s vs 60s polling, skips hidden-tab polls, streams socket detail without extra HTTP polls, and cleans up on unmount", async () => {
    mockFetchTrains.mockImplementation(async () => ({
      trains: [makeTrain("T1", { speedMps: 27.5, computedAtMs: 1_700_000_001_000 })],
      disruptions: [],
      snapshot: makeSnapshot(1, 2_000),
    }));
    mockFetchAlerts.mockImplementation(async () => ({
      alerts: [],
      planned: [],
      snapshot: makeSnapshot(1, 2_000),
    }));
    mockFetchOverlay.mockImplementation(async () => ({
      overlay: { updatedAtMs: Date.now(), trips: {} },
      snapshot: makeSnapshot(1, 2_000),
    }));

    function PollingAndDetailProbe() {
      const { trains } = useLiveTrains(10_000);
      const { train } = useLiveTrainDetail("T1", { liveSocket: true });
      return (
        <div>
          <span data-testid="list-kinematics">{`${trains[0]?.speedMps ?? ""}:${trains[0]?.computedAtMs ?? ""}`}</span>
          <span data-testid="detail-delay">{train?.delaySec ?? -1}</span>
          <span data-testid="detail-kinematics">{`${train?.speedMps ?? ""}:${train?.computedAtMs ?? ""}`}</span>
        </div>
      );
    }

    const { unmount } = render(
      <PreferencesProvider>
        <LiveDataProvider>
          <PollingAndDetailProbe />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    expect(mockFetchAlerts).toHaveBeenCalledTimes(1);
    expect(mockFetchOverlay).toHaveBeenCalledTimes(1);
    expect(mockFetchTrains).toHaveBeenCalledTimes(1);
    expect(mockFetchTrainDetail).toHaveBeenCalledTimes(1);

    // Advance 30s: 3 more 10s train polls, still 1 slow alerts/overlay poll, and 0 extra detail HTTP polls.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockFetchTrains).toHaveBeenCalledTimes(4);
    expect(mockFetchAlerts).toHaveBeenCalledTimes(1);
    expect(mockFetchOverlay).toHaveBeenCalledTimes(1);
    expect(mockFetchTrainDetail).toHaveBeenCalledTimes(1);

    // Socket train:position update updates detail without HTTP polling.
    await act(async () => {
      for (const cb of trainSubscribers.get("T1") ?? []) {
        cb({
          tripId: "T1",
          train: makeTrain("T1", {
            delaySec: 240,
            speedMps: 30.2,
            computedAtMs: 1_700_000_005_000,
          }),
          snapshot: makeSnapshot(5, 1_000),
        });
      }
    });
    expect(screen.getByTestId("list-kinematics").textContent).toBe("27.5:1700000001000");
    expect(screen.getByTestId("detail-delay").textContent).toBe("240");
    expect(screen.getByTestId("detail-kinematics").textContent).toBe("30.2:1700000005000");
    expect(mockFetchTrainDetail).toHaveBeenCalledTimes(1);

    // Hidden tab skips scheduled polls.
    setDocumentHidden(true);
    const trainsBeforeHidden = mockFetchTrains.mock.calls.length;
    const alertsBeforeHidden = mockFetchAlerts.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockFetchTrains).toHaveBeenCalledTimes(trainsBeforeHidden);
    expect(mockFetchAlerts).toHaveBeenCalledTimes(alertsBeforeHidden);

    // Unhide triggers visibilitychange resume; leave next fetch pending to verify abort on unmount.
    setDocumentHidden(false);
    const pendingSignals: AbortSignal[] = [];
    mockFetchTrains.mockImplementation(
      (_lineId?: string, opts?: { signal?: AbortSignal }) =>
        new Promise(() => {
          if (opts?.signal) pendingSignals.push(opts.signal);
        }),
    );
    mockFetchAlerts.mockImplementation(
      (opts?: { signal?: AbortSignal }) =>
        new Promise(() => {
          if (opts?.signal) pendingSignals.push(opts.signal);
        }),
    );

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });

    expect(pendingSignals.length).toBeGreaterThanOrEqual(2);
    expect(pendingSignals.every((s) => !s.aborted)).toBe(true);

    const trainsBeforeUnmount = mockFetchTrains.mock.calls.length;
    const alertsBeforeUnmount = mockFetchAlerts.mock.calls.length;

    unmount();

    expect(pendingSignals.every((s) => s.aborted)).toBe(true);
    expect(mockUnsubSpies.length).toBeGreaterThan(0);
    expect(mockUnsubSpies.every((fn) => fn.mock.calls.length === 1)).toBe(true);

    // Intervals and listeners are removed: advancing timers or dispatching events triggers no calls.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("offline"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mockFetchTrains).toHaveBeenCalledTimes(trainsBeforeUnmount);
    expect(mockFetchAlerts).toHaveBeenCalledTimes(alertsBeforeUnmount);
  });

  it("pauses useLiveTrains and useLiveTrainDetail while preserving cached state when enabled=false, and refreshes immediately on re-enable", async () => {
    vi.useFakeTimers();
    const baseMs = 1_700_000_000_000;
    vi.setSystemTime(baseMs);

    mockFetchAlerts.mockResolvedValue({
      alerts: [],
      planned: [],
      snapshot: makeSnapshot(1, 100),
    });
    mockFetchOverlay.mockResolvedValue({
      overlay: { trips: {} } satisfies RealtimeOverlay,
      snapshot: makeSnapshot(1, 100),
    });
    mockFetchTrains.mockResolvedValue({
      trains: [makeTrain("T1", { delaySec: 60 })],
      disruptions: [],
      snapshot: makeSnapshot(2, 100),
    });
    mockFetchTrainDetail.mockResolvedValue({
      train: makeTrain("T1", { delaySec: 60 }),
      snapshot: makeSnapshot(2, 100),
    });

    function Probe({ enabled }: { enabled: boolean }) {
      const { trains } = useLiveTrains(10_000, { enabled });
      const { train } = useLiveTrainDetail("T1", { enabled, liveSocket: true });
      return (
        <div>
          <span data-testid="count">{trains.length}</span>
          <span data-testid="detail">{train?.delaySec ?? "none"}</span>
        </div>
      );
    }

    const { rerender } = render(
      <PreferencesProvider>
        <LiveDataProvider>
          <Probe enabled />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(mockFetchTrains).toHaveBeenCalledTimes(1);
    expect(mockFetchTrainDetail).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(screen.getByTestId("detail").textContent).toBe("60");
    expect(trainSubscribers.get("T1")?.size ?? 0).toBe(1);

    // Pause when navigating away from /map.
    rerender(
      <PreferencesProvider>
        <LiveDataProvider>
          <Probe enabled={false} />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    // Cached train list & detail stay intact; socket listener unsubscribes.
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(screen.getByTestId("detail").textContent).toBe("60");
    expect(trainSubscribers.get("T1")?.size ?? 0).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    expect(mockFetchTrains).toHaveBeenCalledTimes(1);
    expect(mockFetchTrainDetail).toHaveBeenCalledTimes(1);

    // Returning to /map immediately refreshes both and re-subscribes.
    mockFetchTrains.mockResolvedValueOnce({
      trains: [makeTrain("T1", { delaySec: 120 }), makeTrain("T2")],
      disruptions: [],
      snapshot: makeSnapshot(3, 100),
    });
    mockFetchTrainDetail.mockResolvedValueOnce({
      train: makeTrain("T1", { delaySec: 120 }),
      snapshot: makeSnapshot(3, 100),
    });

    rerender(
      <PreferencesProvider>
        <LiveDataProvider>
          <Probe enabled />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(mockFetchTrains).toHaveBeenCalledTimes(2);
    expect(mockFetchTrainDetail).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("count").textContent).toBe("2");
    expect(screen.getByTestId("detail").textContent).toBe("120");
    expect(trainSubscribers.get("T1")?.size ?? 0).toBe(1);
  });

  it("defers /v1/alerts and /v1/overlay on non-/alerts routes but fetches immediately on /alerts", async () => {
    window.history.pushState({}, "", "/departures");
    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <div />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(mockFetchAlerts).not.toHaveBeenCalled();
    expect(mockFetchOverlay).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mockFetchAlerts).toHaveBeenCalledTimes(1);
    expect(mockFetchOverlay).toHaveBeenCalledTimes(1);

    cleanup();
    mockFetchAlerts.mockClear();
    mockFetchOverlay.mockClear();
    window.history.pushState({}, "", "/alerts");

    render(
      <PreferencesProvider>
        <LiveDataProvider>
          <div />
        </LiveDataProvider>
      </PreferencesProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(mockFetchAlerts).toHaveBeenCalledTimes(1);
    expect(mockFetchOverlay).toHaveBeenCalledTimes(1);
    window.history.pushState({}, "", "/");
  });

  it("skips eager offline-engine warm-up when Save-Data or 2G connection is reported", async () => {
    const warmSpy = vi.spyOn(offlineLoader, "loadOfflineEngine");
    const prevConnection = (navigator as Navigator & { connection?: unknown }).connection;

    try {
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: { saveData: true, effectiveType: "4g" },
      });

      render(
        <PreferencesProvider>
          <LiveDataProvider>
            <div />
          </LiveDataProvider>
        </PreferencesProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(warmSpy).not.toHaveBeenCalled();

      cleanup();
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: { saveData: false, effectiveType: "2g" },
      });

      render(
        <PreferencesProvider>
          <LiveDataProvider>
            <div />
          </LiveDataProvider>
        </PreferencesProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(warmSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: prevConnection,
      });
    }
  });
});
