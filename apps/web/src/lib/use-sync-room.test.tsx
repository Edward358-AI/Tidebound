// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SyncRoomView } from "@/components/pages/SyncRoomView";
import { ApiError } from "@/lib/api";
import { LiveDataProvider } from "@/lib/live-data";
import { PreferencesProvider, usePreferences } from "@/lib/preferences";
import { resetServerClockForTest } from "@/lib/server-clock";
import { readSyncProgressQueue } from "@/lib/sync-progress-queue";
import { writeStoredRiderCredentials } from "@/lib/sync-storage";
import type { SnapshotMeta, SyncSession } from "@/lib/types";
import { useSyncRoom } from "@/lib/use-sync-room";

const mockPush = vi.fn();
const mockGetSyncSession = vi.fn();
const mockSubmitSyncRiderProgress = vi.fn();
const mockCheckSyncAvailability = vi.fn();
const mockCreateSyncSession = vi.fn();
const mockUpdateSyncRider = vi.fn();
const mockRemoveSyncRider = vi.fn();
let realtimeUpdateHandler: ((payload: unknown) => void) | null = null;

type SocketListener = (...args: unknown[]) => void;

function createFakeSocket() {
  const listeners = new Map<string, Set<SocketListener>>();
  return {
    connected: false,
    on(event: string, cb: SocketListener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return this;
    },
    off(event: string, cb: SocketListener) {
      listeners.get(event)?.delete(cb);
      return this;
    },
    trigger(event: string, ...args: unknown[]) {
      if (event === "connect") this.connected = true;
      if (event === "disconnect") this.connected = false;
      for (const cb of listeners.get(event) ?? []) {
        cb(...args);
      }
    },
    clear() {
      listeners.clear();
      this.connected = false;
    },
  };
}

const fakeSocket = createFakeSocket();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/sync/K7P4M2",
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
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
    getSyncSession: (...args: unknown[]) => mockGetSyncSession(...args),
    submitSyncRiderProgress: (...args: unknown[]) => mockSubmitSyncRiderProgress(...args),
    checkSyncAvailability: (...args: unknown[]) => mockCheckSyncAvailability(...args),
    createSyncSession: (...args: unknown[]) => mockCreateSyncSession(...args),
    updateSyncRider: (...args: unknown[]) => mockUpdateSyncRider(...args),
    removeSyncRider: (...args: unknown[]) => mockRemoveSyncRider(...args),
  };
});

vi.mock("@/lib/realtime", () => ({
  getRealtimeSocket: () => fakeSocket,
  subscribeSyncSession: (_code: string, handlers?: { onUpdate?: (payload: unknown) => void }) => {
    realtimeUpdateHandler = handlers?.onUpdate ?? null;
    return () => {
      realtimeUpdateHandler = null;
    };
  },
  subscribeTrain: () => () => {},
  normalizeSocketTrain: (raw: unknown) => raw,
}));

vi.mock("@/lib/push", () => ({
  detectPushEnvironment: () => "unsupported",
  getExistingPushEndpoint: async () => null,
  registerSyncPush: vi.fn(async () => false),
  unregisterSyncPush: vi.fn(async () => undefined),
}));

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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

function makeSnapshot(version = 1): SnapshotMeta {
  return {
    version,
    updatedAtMs: Date.now(),
    ageMs: 0,
    stale: false,
  };
}

function makeSession(overrides?: Partial<SyncSession>): SyncSession {
  const now = Date.now();
  return {
    code: "K7P4M2",
    createdAtMs: now - 60_000,
    updatedAtMs: now,
    expiresAtMs: now + 4 * 3600_000,
    hostRiderId: "rider-1",
    isLocked: false,
    revision: 1,
    riders: [
      {
        id: "rider-1",
        label: "Alex",
        origin: "ROCK",
        joinedAtMs: now - 60_000,
        progress: "BOARDING_PROMPT",
      },
    ],
    destination: "EMBR",
    padding: { minMinutes: 5, maxMinutes: 8 },
    status: "SYNC_OK",
    itinerary: null,
    lastSnapshotVersion: 1,
    lastBreakReasons: [],
    ...overrides,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <PreferencesProvider>
      <LiveDataProvider>{children}</LiveDataProvider>
    </PreferencesProvider>
  );
}

describe("useSyncRoom offline progress queue", () => {
  const baseNowMs = 1_764_864_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseNowMs);
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetServerClockForTest();
    installMatchMediaStub();
    fakeSocket.clear();
    mockPush.mockReset();
    mockGetSyncSession.mockReset();
    mockSubmitSyncRiderProgress.mockReset();
    mockCheckSyncAvailability.mockReset();
    mockCreateSyncSession.mockReset();
    mockUpdateSyncRider.mockReset();
    mockRemoveSyncRider.mockReset();
    realtimeUpdateHandler = null;

    writeStoredRiderCredentials("K7P4M2", "rider-1", "token-1", baseNowMs + 4 * 3600_000, baseNowMs);
    mockGetSyncSession.mockResolvedValue({
      session: makeSession(),
      snapshot: makeSnapshot(1),
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetServerClockForTest();
    fakeSocket.clear();
  });

  it("queues offline BOARDED/ARRIVED actions and deduplicates concurrent online + socket connect replays", async () => {
    const { result } = renderHook(() => useSyncRoom("K7P4M2"), { wrapper });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.myRider?.id).toBe("rider-1");

    // BOARDED fails with an offline error -> queued in localStorage.
    mockSubmitSyncRiderProgress.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      await result.current.handleProgressAction("BOARDED", "T1");
    });

    expect(readSyncProgressQueue(Date.now())).toEqual([
      expect.objectContaining({
        code: "K7P4M2",
        riderId: "rider-1",
        action: "BOARDED",
        tripId: "T1",
      }),
    ]);

    // While replay is in-flight, both window "online" and socket "connect" fire concurrently.
    let resolveFlush!: (value: unknown) => void;
    mockSubmitSyncRiderProgress.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFlush = resolve;
        }),
    );

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      fakeSocket.trigger("connect");
      await flushMicrotasks();
    });

    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledTimes(1);
    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledWith("K7P4M2", "rider-1", "token-1", {
      action: "BOARDED",
      tripId: "T1",
    });

    const boardedSession = makeSession({
      revision: 2,
      riders: [
        {
          id: "rider-1",
          label: "Alex",
          origin: "ROCK",
          joinedAtMs: baseNowMs - 60_000,
          progress: "BOARDED",
        },
      ],
    });
    await act(async () => {
      resolveFlush({ session: boardedSession, snapshot: makeSnapshot(2) });
      await flushMicrotasks();
    });

    expect(readSyncProgressQueue(Date.now())).toEqual([]);
    expect(result.current.myRider?.progress).toBe("BOARDED");

    // ARRIVED fails with an offline error -> queued and flushed once on socket "connect".
    mockSubmitSyncRiderProgress.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      await result.current.handleProgressAction("ARRIVED");
    });
    expect(readSyncProgressQueue(Date.now())).toHaveLength(1);

    const arrivedSession = makeSession({
      revision: 3,
      riders: [
        {
          id: "rider-1",
          label: "Alex",
          origin: "ROCK",
          joinedAtMs: baseNowMs - 60_000,
          progress: "ARRIVED",
        },
      ],
    });
    mockSubmitSyncRiderProgress.mockReset().mockResolvedValueOnce({
      session: arrivedSession,
      snapshot: makeSnapshot(3),
    });

    await act(async () => {
      fakeSocket.trigger("connect");
      await flushMicrotasks();
    });

    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledTimes(1);
    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledWith("K7P4M2", "rider-1", "token-1", {
      action: "ARRIVED",
      tripId: undefined,
    });
    expect(readSyncProgressQueue(Date.now())).toEqual([]);
    expect(result.current.myRider?.progress).toBe("ARRIVED");
  });

  it("retries queued actions on 5xx/network failure and drops them cleanly on 4xx", async () => {
    const { result } = renderHook(() => useSyncRoom("K7P4M2"), { wrapper });

    await act(async () => {
      await flushMicrotasks();
    });

    // Queue BOARDED offline.
    mockSubmitSyncRiderProgress.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      await result.current.handleProgressAction("BOARDED", "T1");
    });
    expect(readSyncProgressQueue(Date.now())).toHaveLength(1);

    // First replay hits 503 ("retry") -> entry stays queued.
    mockSubmitSyncRiderProgress.mockReset().mockRejectedValueOnce(new ApiError(503, "Unavailable"));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledTimes(1);
    expect(readSyncProgressQueue(Date.now())).toHaveLength(1);

    // Next reconnect succeeds -> entry is flushed and cleared.
    mockSubmitSyncRiderProgress.mockReset().mockResolvedValueOnce({
      session: makeSession({ revision: 2 }),
      snapshot: makeSnapshot(2),
    });
    await act(async () => {
      fakeSocket.trigger("connect");
      await flushMicrotasks();
    });
    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledTimes(1);
    expect(readSyncProgressQueue(Date.now())).toEqual([]);

    // Queue ARRIVED offline, then replay fails with 409 ("drop") -> removed cleanly.
    mockSubmitSyncRiderProgress.mockReset().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      await result.current.handleProgressAction("ARRIVED");
    });
    expect(readSyncProgressQueue(Date.now())).toHaveLength(1);

    mockSubmitSyncRiderProgress.mockReset().mockRejectedValueOnce(new ApiError(409, "Conflict"));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledTimes(1);
    expect(readSyncProgressQueue(Date.now())).toEqual([]);

    // Subsequent reconnect does not re-send the dropped entry.
    await act(async () => {
      fakeSocket.trigger("connect");
      await flushMicrotasks();
    });
    expect(mockSubmitSyncRiderProgress).toHaveBeenCalledTimes(1);
  });

  it("targets initialOrigin instead of transfer station when starting return sync", async () => {
    const completedSess = makeSession({
      status: "COMPLETED",
      destination: "ROCK",
      riders: [
        {
          id: "rider-1",
          label: "C1",
          origin: "19TH",
          initialOrigin: "FTVL",
          joinedAtMs: baseNowMs - 60_000,
          progress: "ARRIVED",
        } as SyncSession["riders"][number],
      ],
    });
    mockGetSyncSession.mockResolvedValueOnce({ session: completedSess, snapshot: makeSnapshot(1) });
    mockCreateSyncSession.mockResolvedValueOnce({
      session: { ...makeSession({ code: "RET123", status: "WAITING" }), riders: [] },
      riderId: "rider-1",
      riderToken: "tok-ret",
      snapshot: makeSnapshot(2),
    });

    const { result } = renderHook(() => useSyncRoom("K7P4M2"), { wrapper });
    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      await result.current.handleReturnSync();
    });

    expect(mockCreateSyncSession).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "ROCK", destination: "FTVL" }),
    );
  });

  it("keeps In sync document title for a boarded rider on timing-only ADJUSTED updates", async () => {
    const itin = {
      kind: "same-train" as const,
      serviceDate: "20261205",
      meetStationId: "19TH" as const,
      sharedTripId: "T1",
      sharedLineId: "yellow",
      meetTimeSec: 30_600,
      destination: "EMBR" as const,
      arrivalSpreadSec: 0,
      totalWaitSec: 0,
      withinPadding: true,
      scoreSec: 100,
      request: {
        riders: [{ id: "rider-1", origin: "ROCK" as const, earliestDepartureSec: 30_000 }],
        destination: "EMBR" as const,
        priority: "meet-asap" as const,
        serviceDate: "20261205",
        timeSec: 30_000,
        padding: { minMinutes: 5, maxMinutes: 8 },
        maxTransfersPerRider: 2,
        searchWindowSec: 7200,
        fareCategory: "clipper" as const,
        allowRelaxedPadding: true,
        includeBus: true,
      },
      riders: [
        {
          riderId: "rider-1",
          origin: "ROCK" as const,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: null,
          legs: [
            {
              tripId: "T1",
              routeId: "yellow",
              lineId: "yellow",
              directionId: 0 as const,
              headsign: "SFO",
              originStationId: "ROCK" as const,
              originPlatformStopId: "K10-1",
              originPlatformCode: "1",
              originStopIndex: 1,
              destinationStationId: "EMBR" as const,
              destinationPlatformStopId: "M10-1",
              destinationPlatformCode: "1",
              destinationStopIndex: 5,
              departureSec: 30_300,
              scheduledDepartureSec: 30_300,
              departureDelaySec: 0,
              arrivalSec: 31_200,
              scheduledArrivalSec: 31_200,
              arrivalDelaySec: 0,
              durationSec: 900,
              stopCount: 4,
              realtime: true,
            },
          ],
          transfers: [],
          departureSec: 30_300,
          arrivalAtMeetSec: 30_300,
          finalArrivalSec: 31_200,
          meetWaitSec: 0,
          instructions: [],
        },
      ],
    };
    const sess = makeSession({
      status: "ADJUSTED",
      itinerary: itin,
      riders: [
        {
          id: "rider-1",
          label: "Alex",
          origin: "ROCK",
          joinedAtMs: baseNowMs - 60_000,
          progress: "BOARDED",
          boardedTripId: "T1",
        },
      ],
    });
    mockGetSyncSession.mockResolvedValueOnce({ session: sess, snapshot: makeSnapshot(1) });
    renderHook(() => useSyncRoom("K7P4M2"), { wrapper });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(document.title.startsWith("In sync ·")).toBe(true);
  });

  it("toasts Updated your name on name-only self edit and reminds host to lock room on removal", async () => {
    const sess = makeSession({
      isLocked: false,
      riders: [
        { id: "rider-1", label: "Alex", origin: "ROCK", joinedAtMs: baseNowMs - 60_000 },
        { id: "rider-2", label: "Sam", origin: "19TH", joinedAtMs: baseNowMs - 50_000 },
      ],
    });
    mockGetSyncSession.mockResolvedValueOnce({ session: sess, snapshot: makeSnapshot(1) });
    mockUpdateSyncRider.mockResolvedValueOnce({
      session: {
        ...sess,
        revision: 2,
        riders: [
          { id: "rider-1", label: "Alex B", origin: "ROCK", joinedAtMs: baseNowMs - 60_000 },
          sess.riders[1]!,
        ],
      },
      snapshot: makeSnapshot(2),
    });
    mockRemoveSyncRider.mockResolvedValueOnce({
      ok: true,
      deletedRoom: false,
      session: { ...sess, revision: 3, isLocked: false, riders: [sess.riders[0]!] },
      snapshot: makeSnapshot(3),
    });

    const { result } = renderHook(
      () => ({ room: useSyncRoom("K7P4M2"), prefs: usePreferences() }),
      { wrapper },
    );
    await act(async () => {
      await flushMicrotasks();
    });

    act(() => {
      result.current.room.setEditOrigin("ROCK");
      result.current.room.setEditLabel("Alex B");
    });
    await act(async () => {
      await result.current.room.handleSaveSelfEdit({ preventDefault: vi.fn() } as unknown as React.FormEvent);
    });
    expect(result.current.prefs.toast?.text).toBe("Updated your name");

    await act(async () => {
      await result.current.room.handleRemoveRider("rider-2");
    });
    expect(result.current.prefs.toast?.text).toContain("lock room");
  });

  it("disables Catch next train during another rider's 30s cooldown and shows pre-departure nudge copy", async () => {
    const nowSecInDay = Math.floor((baseNowMs / 1000) % 86400);
    // Align departure > BOARDING_LEAD_SEC after baseNowMs in Pacific time by taking departureSec from current room clock
    const { toServiceClock } = await import("@tidebound/bart-math");
    const clock = toServiceClock(new Date(baseNowMs));
    const depSec = clock.timeSec + 1800;
    const itin = {
      kind: "same-train" as const,
      serviceDate: clock.serviceDate,
      meetStationId: "ROCK" as const,
      sharedTripId: "T1",
      sharedLineId: "yellow",
      meetTimeSec: depSec,
      destination: "EMBR" as const,
      arrivalSpreadSec: 0,
      totalWaitSec: 0,
      withinPadding: true,
      scoreSec: 100,
      request: {
        riders: [
          { id: "rider-1", origin: "ROCK" as const, earliestDepartureSec: clock.timeSec },
          { id: "rider-2", origin: "19TH" as const, earliestDepartureSec: clock.timeSec },
        ],
        destination: "EMBR" as const,
        priority: "meet-asap" as const,
        serviceDate: clock.serviceDate,
        timeSec: clock.timeSec,
        padding: { minMinutes: 5, maxMinutes: 8 },
        maxTransfersPerRider: 2,
        searchWindowSec: 7200,
        fareCategory: "clipper" as const,
        allowRelaxedPadding: true,
        includeBus: true,
      },
      riders: [
        {
          riderId: "rider-1",
          origin: "ROCK" as const,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: null,
          legs: [
            {
              tripId: "T1",
              routeId: "yellow",
              lineId: "yellow",
              directionId: 0 as const,
              headsign: "SFO",
              originStationId: "ROCK" as const,
              originPlatformStopId: "K10-1",
              originPlatformCode: "1",
              originStopIndex: 1,
              destinationStationId: "EMBR" as const,
              destinationPlatformStopId: "M10-1",
              destinationPlatformCode: "1",
              destinationStopIndex: 5,
              departureSec: depSec,
              scheduledDepartureSec: depSec,
              departureDelaySec: 0,
              arrivalSec: depSec + 900,
              scheduledArrivalSec: depSec + 900,
              arrivalDelaySec: 0,
              durationSec: 900,
              stopCount: 4,
              realtime: true,
            },
          ],
          transfers: [],
          departureSec: depSec,
          arrivalAtMeetSec: depSec,
          finalArrivalSec: depSec + 900,
          meetWaitSec: 0,
          instructions: [],
        },
        {
          riderId: "rider-2",
          origin: "19TH" as const,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: null,
          legs: [],
          transfers: [],
          departureSec: depSec + 180,
          arrivalAtMeetSec: depSec + 180,
          finalArrivalSec: depSec + 900,
          meetWaitSec: 0,
          instructions: [],
        },
      ],
    };
    const sess = makeSession({
      status: "SYNC_OK",
      itinerary: itin,
      riders: [
        {
          id: "rider-1",
          label: "Alex",
          origin: "ROCK",
          joinedAtMs: baseNowMs - 60_000,
          progress: "WAITING",
          lastReadyToggleAtMs: null,
        },
        {
          id: "rider-2",
          label: "Sam",
          origin: "19TH",
          joinedAtMs: baseNowMs - 60_000,
          progress: "WAITING",
          lastReadyToggleAtMs: baseNowMs - 5_000,
        },
      ],
    });
    mockGetSyncSession.mockResolvedValueOnce({ session: sess, snapshot: makeSnapshot(1) });
    render(<SyncRoomView code="K7P4M2" />, { wrapper });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(nowSecInDay).toBeGreaterThanOrEqual(0);
    expect(screen.getByText(/Switch available in/i)).toBeTruthy();

    // Now promote rider-1 to BOARDING_PROMPT and trigger incoming nudge via socket onUpdate
    const boardingSess: SyncSession = {
      ...sess,
      revision: 2,
      riders: [
        { ...sess.riders[0]!, progress: "BOARDING_PROMPT" },
        sess.riders[1]!,
      ],
    };
    act(() => {
      realtimeUpdateHandler?.({
        event: "RIDER_PROGRESS",
        session: boardingSess,
        itinerary: itin,
        snapshot: makeSnapshot(2),
        nudgedRiderId: "rider-1",
        nudgedByLabel: "Sam",
      });
    });
    expect(screen.getByText(/are you catching/i)).toBeTruthy();
    expect(screen.queryByText(/did you make your train\?/i)).toBeNull();
  });
});
