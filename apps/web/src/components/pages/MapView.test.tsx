// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActiveTripSession } from "@tidebound/bart-math";
import { MapView } from "@/components/pages/MapView";
import type { MapSyncHighlight } from "@/lib/map-style";
import type { EnrichedDeparture, StopAlarm, SyncSession, TrackedTrain } from "@/lib/types";

let mockTrain: TrackedTrain | null = null;
let mockAllTrain: TrackedTrain | null = null;
let mockDetailTrain: TrackedTrain | null = null;
let mockDetailEstimated = false;
let mockExtraTrains: TrackedTrain[] = [];
let mockNextDepartures: EnrichedDeparture[] = [];
let lastDetailOptions: { enabled?: boolean; liveSocket?: boolean } | undefined;
let mockStopAlarms: StopAlarm[] = [];
let mockActiveTrip: ActiveTripSession | null = null;
let mockActiveSync: { code: string; myRiderId?: string } | null = null;
let mockCachedSyncSession: SyncSession | null = null;
let mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime();
const armStopAlarmMock = vi.fn();
const updateStopAlarmMock = vi.fn();
const cancelStopAlarmMock = vi.fn();
const registerAlarmPushMock = vi.fn(async () => ({ id: "push-reg-1" }));
const unregisterAlarmPushMock = vi.fn(async () => undefined);
const showToastMock = vi.fn();
const dismissToastMock = vi.fn();
let lastMapCanvasProps: {
  selectedTripId: string | null;
  selectedTrain?: TrackedTrain | null;
  followedTripId: string | null;
  syncHighlight?: MapSyncHighlight | null;
  focusStation?: { id: string; nonce: number } | null;
  resetZoomNonce?: number;
  onMapClick: (tripId: string | null) => void;
  onStationClick?: (stationId: string) => void;
} | null = null;

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("train=T-MICRO"),
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/transit/MapCanvas", () => ({
  MapCanvas: (props: {
    selectedTripId: string | null;
    selectedTrain?: TrackedTrain | null;
    followedTripId: string | null;
    syncHighlight?: MapSyncHighlight | null;
    focusStation?: { id: string; nonce: number } | null;
    resetZoomNonce?: number;
    onMapClick: (tripId: string | null) => void;
    onStationClick?: (stationId: string) => void;
  }) => {
    lastMapCanvasProps = props;
    return <div data-testid="map-canvas" />;
  },
  MapAttribution: () => <span>OSM</span>,
  SHEET_HALF: 0.4,
}));

vi.mock("@/components/transit/DepartureBoard", () => ({
  DepartureBoard: () => null,
}));

vi.mock("@/components/transit/StopAlarmCard", () => ({
  StopAlarmCard: () => null,
}));

vi.mock("@/components/transit/AlertCard", () => ({
  AlertCard: () => null,
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({
    alerts: [],
    planned: [],
    alertsUpdatedAtMs: null,
    snapshot: { version: 1, updatedAtMs: Date.now(), ageMs: 0, stale: false },
    offline: false,
    storedOverlay: null,
    reportSnapshot: vi.fn(),
    setOffline: vi.fn(),
  }),
  useLiveTrains: () => ({
    trains: [
      ...((mockAllTrain ?? mockTrain) ? [(mockAllTrain ?? mockTrain)!] : []),
      ...mockExtraTrains,
    ],
    disruptions: [],
    loading: false,
    estimated: false,
  }),
  useLiveTrainDetail: (_tripId: string | null, opts?: { enabled?: boolean; liveSocket?: boolean }) => {
    lastDetailOptions = opts;
    return {
      train: mockDetailTrain ?? mockTrain,
      loading: false,
      estimated: mockDetailEstimated,
    };
  },
  useLiveDepartures: () => ({
    departures: mockNextDepartures,
    alerts: [],
    loading: false,
    hasLoaded: true,
    error: null,
    estimated: false,
    offlineMode: null,
    offlineAgeMs: null,
  }),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    hydrated: true,
    resolvedTheme: "dark",
    isStationSaved: () => false,
    toggleSavedStation: vi.fn(),
    stopAlarms: mockStopAlarms,
    armStopAlarm: armStopAlarmMock,
    updateStopAlarm: updateStopAlarmMock,
    cancelStopAlarm: cancelStopAlarmMock,
    showToast: showToastMock,
    dismissToast: dismissToastMock,
    defaultAlarmLeadMin: 2 as const,
    notificationPrefs: {
      enabled: false,
      stopAlarms: false,
      syncUpdates: false,
      disruptions: false,
    },
  }),
  useActiveSync: () => mockActiveSync,
  useClockNowMs: () => mockNowMs,
}));

vi.mock("@/lib/active-trip", () => ({
  useActiveTrip: () => ({
    activeTrip: mockActiveTrip,
    hydrated: true,
    estimated: false,
    startTrip: vi.fn(),
    endTrip: vi.fn(),
    dismissCompletedTrip: vi.fn(),
    confirmBoarded: vi.fn(),
    confirmArrived: vi.fn(),
    undoMissedTrain: vi.fn(),
    skipTrain: vi.fn(),
    markMissedStop: vi.fn(),
    replanMissedStop: vi.fn(),
    changeDestination: vi.fn(),
    replanAroundDisruption: vi.fn(),
    toggleAutoAlarm: vi.fn(),
  }),
}));

vi.mock("@/lib/offline-store", () => ({
  readStoredSyncSession: () => mockCachedSyncSession,
  writeStoredSyncSession: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  getSyncSession: vi.fn(async () => {
    if (!mockCachedSyncSession) throw new Error("not found");
    return { session: mockCachedSyncSession };
  }),
}));

vi.mock("@/lib/push", () => ({
  registerAlarmPush: (...args: unknown[]) => registerAlarmPushMock(...(args as [])),
  unregisterAlarmPush: (...args: unknown[]) => unregisterAlarmPushMock(...(args as [])),
}));

vi.mock("@/lib/offline-map", () => ({
  DEFAULT_OFFLINE_MAP_BYTES: 0,
  formatOfflineMapStatusLabel: () => "",
  getOfflineMapDownloadState: () => ({ phase: "idle", receivedBytes: 0, totalBytes: 0 }),
  getOfflineMapStatus: async () => ({ saved: false, bytes: null, backend: null }),
  onOfflineMapChange: () => () => {},
  subscribeOfflineMapDownload: () => () => {},
}));

vi.mock("@/lib/realtime", () => ({
  subscribeSyncSession: () => () => {},
}));

function makeTrain(overrides?: Partial<TrackedTrain>): TrackedTrain {
  return {
    tripId: "T-MICRO",
    routeId: "R-1",
    lineId: "yellow",
    headsign: "Antioch",
    directionId: 0,
    lat: 37.8,
    lng: -122.35,
    bearingDeg: 60,
    status: "IN_TRANSIT",
    previousStationId: "EMBR",
    nextStationId: "WOAK",
    nextPlatformStopId: "WOAK_1",
    nextPlatformCode: "2",
    progress: 0.5,
    delaySec: 0,
    etaNextSec: 180,
    realtime: true,
    approximate: true,
    upcomingStops: [],
    ...overrides,
  };
}

describe("MapView micro-location card copy", () => {
  beforeEach(() => {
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
  });

  afterEach(() => {
    cleanup();
    mockTrain = null;
    mockAllTrain = null;
    mockDetailTrain = null;
    mockDetailEstimated = false;
    mockExtraTrains = [];
    mockNextDepartures = [];
    lastDetailOptions = undefined;
    mockStopAlarms = [];
    mockActiveTrip = null;
    mockActiveSync = null;
    mockCachedSyncSession = null;
    mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime();
    armStopAlarmMock.mockReset();
    updateStopAlarmMock.mockReset();
    cancelStopAlarmMock.mockReset();
    registerAlarmPushMock.mockClear();
    unregisterAlarmPushMock.mockClear();
    showToastMock.mockReset();
    dismissToastMock.mockReset();
    lastMapCanvasProps = null;
  });

  it("renders AT_STATION micro-location with platform code", () => {
    mockTrain = makeTrain({
      status: "AT_STATION",
      previousStationId: "EMBR",
      nextStationId: "EMBR",
      nextPlatformCode: "2",
      progress: 0,
      etaNextSec: 0,
    });
    render(<MapView />);
    expect(screen.getAllByText("At Embarcadero Platform 2").length).toBeGreaterThan(0);
  });

  it("renders Transbay Tube micro-location when mid-tube between EMBR and WOAK", () => {
    mockTrain = makeTrain({
      status: "IN_TRANSIT",
      previousStationId: "EMBR",
      nextStationId: "WOAK",
      progress: 0.5,
      etaNextSec: 210,
    });
    render(<MapView />);
    expect(screen.getAllByText("In Transbay Tube").length).toBeGreaterThan(0);
  });

  it("renders Approaching micro-location on final approach", () => {
    mockTrain = makeTrain({
      status: "IN_TRANSIT",
      previousStationId: "ROCK",
      nextStationId: "MCAR",
      progress: 0.85,
      etaNextSec: 30,
    });
    render(<MapView />);
    expect(screen.getAllByText("Approaching MacArthur").length).toBeGreaterThan(0);
  });

  it("renders Between micro-location for mid-segment non-tube travel", () => {
    mockTrain = makeTrain({
      status: "IN_TRANSIT",
      previousStationId: "ROCK",
      nextStationId: "MCAR",
      progress: 0.45,
      etaNextSec: 110,
    });
    render(<MapView />);
    expect(screen.getAllByText("Between Rockridge and MacArthur").length).toBeGreaterThan(0);
  });

  it("keeps selected-train card synced with fresher allTrains ticks and omits 'in now' at stations", () => {
    mockDetailTrain = makeTrain({
      status: "IN_TRANSIT",
      previousStationId: "EMBR",
      nextStationId: "WOAK",
      progress: 0.9,
      etaNextSec: 40,
      computedAtMs: 1_000,
    });
    mockAllTrain = makeTrain({
      status: "AT_STATION",
      previousStationId: "WOAK",
      nextStationId: "WOAK",
      nextPlatformCode: "2",
      progress: 0,
      etaNextSec: 0,
      computedAtMs: 2_000,
    });
    render(<MapView />);
    expect(screen.getAllByText("At West Oakland Platform 2").length).toBeGreaterThan(0);
    expect(screen.queryByText(/in now/i)).toBeNull();
  });

  it("keeps following across outside/station/other-train clicks and only stops when clicking the followed train or Stop", () => {
    const tMicro = makeTrain({ tripId: "T-MICRO", headsign: "Antioch" });
    const tOther = makeTrain({
      tripId: "T-OTHER",
      lineId: "red",
      headsign: "Richmond",
      previousStationId: "SFIA",
      nextStationId: "SBRN",
    });
    mockTrain = tMicro;
    mockExtraTrains = [tOther];

    render(<MapView />);
    expect(lastMapCanvasProps?.followedTripId).toBeNull();

    // 1. Follow T-MICRO
    fireEvent.click(screen.getAllByRole("button", { name: "Follow train" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");

    // 2. Clicking empty map preserves BOTH follow and T-MICRO card selection
    act(() => {
      lastMapCanvasProps?.onMapClick(null);
    });
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");
    expect(screen.getAllByRole("button", { name: "Following" }).length).toBeGreaterThan(0);

    // 3. Clicking a station preserves follow and shows background follow banner
    act(() => {
      lastMapCanvasProps?.onStationClick?.("EMBR");
    });
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.selectedTripId).toBeNull();
    expect(screen.getAllByText("Following toward Antioch").length).toBeGreaterThan(0);

    // 4. Clicking T-MICRO while viewing EMBR re-opens T-MICRO card without cancelling follow
    act(() => {
      lastMapCanvasProps?.onMapClick("T-MICRO");
    });
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(screen.getAllByRole("button", { name: "Following" }).length).toBeGreaterThan(0);

    // 5. Clicking another train shows its card while preserving follow and background follow banner;
    //    clicking Stop on the banner stops following and increments resetZoomNonce
    act(() => {
      lastMapCanvasProps?.onMapClick("T-OTHER");
    });
    expect(screen.getAllByText("Toward Richmond").length).toBeGreaterThan(0);
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(screen.getAllByText("Following toward Antioch").length).toBeGreaterThan(0);

    const stopBannerNonce = lastMapCanvasProps?.resetZoomNonce ?? 0;
    fireEvent.click(screen.getAllByRole("button", { name: "Stop" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBeNull();
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-OTHER");
    expect(lastMapCanvasProps?.resetZoomNonce).toBe(stopBannerNonce + 1);

    // 6. Following T-OTHER switches to it, and clicking T-OTHER while selected stops following
    fireEvent.click(screen.getAllByRole("button", { name: "Follow train" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBe("T-OTHER");
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-OTHER");

    const prevNonce = lastMapCanvasProps?.resetZoomNonce ?? 0;
    act(() => {
      lastMapCanvasProps?.onMapClick("T-OTHER");
    });
    expect(lastMapCanvasProps?.followedTripId).toBeNull();
    expect(lastMapCanvasProps?.selectedTripId).toBeNull();
    expect(lastMapCanvasProps?.resetZoomNonce).toBe(prevNonce + 1);

    // 7. Clicking "Stop following" on the train card clears both follow and selection
    act(() => {
      lastMapCanvasProps?.onMapClick("T-MICRO");
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Follow train" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");

    const stopBtnNonce = lastMapCanvasProps?.resetZoomNonce ?? 0;
    fireEvent.click(screen.getAllByRole("button", { name: "Stop following" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBeNull();
    expect(lastMapCanvasProps?.selectedTripId).toBeNull();
    expect(lastMapCanvasProps?.resetZoomNonce).toBe(stopBtnNonce + 1);
  });

  it("stops following and deselects when filtering to a different line, while preserving follow on the same line", () => {
    const tMicro = makeTrain({ tripId: "T-MICRO", lineId: "yellow", headsign: "Antioch" });
    mockTrain = tMicro;

    render(<MapView />);

    fireEvent.click(screen.getAllByRole("button", { name: "Follow train" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");

    // Same-line filter keeps follow and selection intact
    fireEvent.click(screen.getAllByRole("button", { name: "Yellow" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");

    // Different-line filter stops follow, deselects, and bumps resetZoomNonce
    const prevNonce = lastMapCanvasProps?.resetZoomNonce ?? 0;
    fireEvent.click(screen.getAllByRole("button", { name: "Blue" })[0]!);
    expect(lastMapCanvasProps?.followedTripId).toBeNull();
    expect(lastMapCanvasProps?.selectedTripId).toBeNull();
    expect(lastMapCanvasProps?.resetZoomNonce).toBe(prevNonce + 1);
  });

  it("shows Platform N (changed) callout and overrides platform on MapView train card during single-tracking (T-36)", () => {
    mockTrain = makeTrain({
      tripId: "T-MICRO",
      status: "IN_TRANSIT",
      previousStationId: "EMBR",
      nextStationId: "WOAK",
      nextPlatformCode: "2",
      progress: 0.5,
      etaNextSec: 180,
    });
    mockNextDepartures = [
      {
        id: "WOAK-1-T-MICRO-3",
        tripId: "T-MICRO",
        destinationStationId: "ANTC",
        destinationName: "Antioch",
        platformCode: "1",
        scheduledPlatformCode: "2",
        platformChanged: true,
        direction: "North",
        lineId: "yellow",
        minutes: 3,
        isLeaving: false,
        delaySec: 0,
        departureSec: 36_180,
        realtime: true,
      },
    ];

    render(<MapView />);

    expect(screen.getAllByText(/Next: West Oakland in 3 min, Platform 1/).length).toBeGreaterThan(
      0,
    );
    const badges = screen.getAllByText("Platform 1 (changed)");
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0]?.getAttribute("title")).toBe("Normally Platform 2");
  });

  it("subscribes to live train:position updates and passes selectedTrain to MapCanvas for any selected train (T-33)", () => {
    mockTrain = makeTrain({
      tripId: "T-MICRO",
      upcomingStops: [
        {
          stationId: "WOAK",
          arrivalSec: 36_180,
          scheduledArrivalSec: 36_180,
          delaySec: 0,
          platformCode: "2",
          skipped: false,
        },
      ],
    });
    render(<MapView />);
    expect(lastDetailOptions).toEqual({ enabled: true, liveSocket: true });
    expect(lastMapCanvasProps?.selectedTrain?.tripId).toBe("T-MICRO");
  });

  it("renders compact scrollable upcoming-stops timeline with delay badge, skipped stop, and offline ~ prefix (T-33)", () => {
    mockTrain = makeTrain({
      tripId: "T-MICRO",
      upcomingStops: [
        {
          stationId: "19TH",
          arrivalSec: 36_180,
          scheduledArrivalSec: 36_180,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "MCAR",
          arrivalSec: 36_360,
          scheduledArrivalSec: 36_240,
          delaySec: 120,
          platformCode: "3",
          skipped: false,
        },
        {
          stationId: "ORIN",
          arrivalSec: 36_600,
          scheduledArrivalSec: 36_600,
          delaySec: 0,
          platformCode: "1",
          skipped: true,
        },
      ],
    });
    mockDetailEstimated = true;

    render(<MapView />);

    expect(screen.getAllByText("Upcoming stops").length).toBeGreaterThan(0);
    expect(screen.getAllByText("19th Street Oakland").length).toBeGreaterThan(0);
    expect(screen.getAllByText("MacArthur").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Orinda").length).toBeGreaterThan(0);
    expect(screen.getAllByText("+2m").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Skipped/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/~10:03/).length).toBeGreaterThan(0);
  });

  it("arms and cancels 1-tap stop alarm on upcoming stop bells and disables too-close stops (T-33)", () => {
    // Clock 10:00:00 => 36,000s. 19TH is 30s away (< 1m min lead => disabled), MCAR is 300s away (eligible).
    mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime();
    mockTrain = makeTrain({
      tripId: "T-MICRO",
      upcomingStops: [
        {
          stationId: "19TH",
          arrivalSec: 36_030,
          scheduledArrivalSec: 36_030,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "MCAR",
          arrivalSec: 36_300,
          scheduledArrivalSec: 36_240,
          delaySec: 60,
          platformCode: "3",
          skipped: false,
        },
        {
          stationId: "ORIN",
          arrivalSec: 36_600,
          scheduledArrivalSec: 36_600,
          delaySec: 0,
          platformCode: "1",
          skipped: true,
        },
      ],
    });

    const { rerender } = render(<MapView />);

    const tooCloseBell = screen.getAllByRole("button", {
      name: /19th Street Oakland/i,
    })[0] as HTMLButtonElement;
    expect(tooCloseBell.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /Orinda/i })).toBeNull();

    const mcarBell = screen.getAllByRole("button", {
      name: /Set stop alarm for MacArthur/i,
    })[0] as HTMLButtonElement;
    expect(mcarBell.disabled).toBe(false);
    fireEvent.click(mcarBell);
    expect(armStopAlarmMock).toHaveBeenCalledWith({
      tripId: "T-MICRO",
      lineId: "yellow",
      headsign: "Antioch",
      stationId: "MCAR",
      leadMinutes: 2,
      arrivalSec: 36_300,
      delaySec: 60,
      alarmSec: 36_180,
    });

    // Armed state cancels both local alarm and server push registration
    mockStopAlarms = [
      {
        id: "alarm-1",
        tripId: "T-MICRO",
        lineId: "yellow",
        headsign: "Antioch",
        stationId: "MCAR",
        leadMinutes: 2,
        arrivalSec: 36_300,
        delaySec: 60,
        alarmSec: 36_180,
        createdAtMs: mockNowMs,
        pushRegistrationId: "push-1",
        state: "ARMED",
      },
    ];
    rerender(<MapView />);
    const armedBell = screen.getAllByRole("button", {
      name: /Cancel stop alarm for MacArthur/i,
    })[0] as HTMLButtonElement;
    expect(armedBell.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(armedBell);
    expect(cancelStopAlarmMock).toHaveBeenCalledWith("T-MICRO");
    expect(unregisterAlarmPushMock).toHaveBeenCalledWith({ id: "push-1", tripId: "T-MICRO" });
  });

  it("filters passed stops before nextStationId, collapses to 3 stops by default with expand toggle, removes redundant Set stop alarm/Next lines, and moves Follow train to header (T-33)", () => {
    mockTrain = makeTrain({
      tripId: "T-MICRO",
      status: "IN_TRANSIT",
      previousStationId: "FTVL",
      nextStationId: "COLS",
      nextPlatformCode: "1",
      upcomingStops: [
        {
          stationId: "FTVL",
          arrivalSec: 36_000,
          scheduledArrivalSec: 35_040,
          delaySec: 960,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "COLS",
          arrivalSec: 36_180,
          scheduledArrivalSec: 35_220,
          delaySec: 960,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "SANL",
          arrivalSec: 36_420,
          scheduledArrivalSec: 35_460,
          delaySec: 960,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "BAYF",
          arrivalSec: 36_660,
          scheduledArrivalSec: 35_700,
          delaySec: 960,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "HAYW",
          arrivalSec: 36_900,
          scheduledArrivalSec: 36_000,
          delaySec: 900,
          platformCode: "1",
          skipped: false,
        },
      ],
    });

    render(<MapView />);

    const upcomingSection = screen.getAllByRole("region", { name: "Upcoming stops" })[0]!;
    // Passed stop FTVL excluded; count is 4 stops (COLS, SANL, BAYF, HAYW), collapsed to 3.
    expect(within(upcomingSection).queryByText("Fruitvale")).toBeNull();
    expect(within(upcomingSection).getByText("4 stops")).toBeTruthy();
    expect(within(upcomingSection).getByText("Coliseum")).toBeTruthy();
    expect(within(upcomingSection).getByText("San Leandro")).toBeTruthy();
    expect(within(upcomingSection).getByText("Bay Fair")).toBeTruthy();
    expect(within(upcomingSection).queryByText("Hayward")).toBeNull();

    // Redundant Set stop alarm button and Next: line are removed
    expect(screen.queryByRole("button", { name: "Set stop alarm" })).toBeNull();
    expect(screen.queryByText(/^Next:/)).toBeNull();

    // Follow train sits in the train card top header alongside Toward Antioch
    const followBtn = screen.getAllByRole("button", { name: "Follow train" })[0]!;
    expect(followBtn.closest("[data-testid='train-card-header']")?.textContent).toContain(
      "Toward Antioch",
    );

    // Expand reveals 4th stop, collapse returns to 3
    fireEvent.click(screen.getAllByRole("button", { name: "Show all 4 stops" })[0]!);
    expect(within(upcomingSection).getByText("Hayward")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Show fewer" })[0]!);
    expect(within(upcomingSection).queryByText("Hayward")).toBeNull();
  });

  it("shows Alarm set for N min toast with Change modal that modifies/deletes alarm, disables expired leads live, and auto-closes on window expiry (T-33)", () => {
    mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime(); // 36,000s
    mockTrain = makeTrain({
      tripId: "T-MICRO",
      nextStationId: "19TH",
      upcomingStops: [
        {
          stationId: "19TH",
          arrivalSec: 36_120,
          scheduledArrivalSec: 36_120,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "MCAR",
          arrivalSec: 36_320, // 320s ahead => 5 min valid initially
          scheduledArrivalSec: 36_320,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
      ],
    });

    const { rerender } = render(<MapView />);

    // 1-tap bell fires toast with lead time and Change action
    fireEvent.click(screen.getAllByRole("button", { name: "Set stop alarm for MacArthur" })[0]!);
    expect(showToastMock).toHaveBeenCalledWith(
      "Alarm set for 2 min before MacArthur",
      expect.objectContaining({
        actionLabel: "Change",
        onAction: expect.any(Function),
      }),
    );

    // Arm alarm in store & click toast Change action to open modal
    mockStopAlarms = [
      {
        id: "alarm-mcar",
        tripId: "T-MICRO",
        lineId: "yellow",
        headsign: "Antioch",
        stationId: "MCAR",
        leadMinutes: 2,
        arrivalSec: 36_320,
        delaySec: 0,
        alarmSec: 36_200,
        createdAtMs: mockNowMs,
        pushRegistrationId: "push-mcar",
        state: "ARMED",
      },
    ];
    rerender(<MapView />);

    const toastOpts = showToastMock.mock.calls[0]?.[1] as { onAction?: () => void };
    act(() => {
      toastOpts.onAction?.();
    });
    expect(dismissToastMock).toHaveBeenCalled();

    const dialog = screen.getByRole("dialog", { name: "Change stop alarm" });
    const fiveMinBtn = within(dialog).getByRole("tab", { name: "5 min" }) as HTMLButtonElement;
    expect(fiveMinBtn.disabled).toBe(false);

    // Modifying lead time to 5 min updates store alarm
    fireEvent.click(fiveMinBtn);
    expect(armStopAlarmMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tripId: "T-MICRO",
        stationId: "MCAR",
        leadMinutes: 5,
        alarmSec: 36_020,
      }),
    );

    // Advance time to 10:00:30 (MCAR is 290s away < 300s): 5 min disables dynamically while 2 min stays enabled
    mockNowMs = new Date("2026-12-06T10:00:30-08:00").getTime();
    rerender(<MapView />);
    expect((within(dialog).getByRole("tab", { name: "5 min" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((within(dialog).getByRole("tab", { name: "2 min" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // Advance time to 10:04:40 (MCAR is 40s away < 60s min lead): modal auto-closes, cancels alarm, shows window passed toast
    showToastMock.mockReset();
    mockNowMs = new Date("2026-12-06T10:04:40-08:00").getTime();
    rerender(<MapView />);
    expect(screen.queryByRole("dialog", { name: "Change stop alarm" })).toBeNull();
    expect(cancelStopAlarmMock).toHaveBeenCalledWith("T-MICRO");
    expect(unregisterAlarmPushMock).toHaveBeenCalledWith({ id: "push-mcar", tripId: "T-MICRO" });
    expect(showToastMock).toHaveBeenCalledWith("Alarm window passed for MacArthur");

    // Re-open with valid window & test manual delete
    mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime();
    mockStopAlarms = [];
    showToastMock.mockReset();
    cancelStopAlarmMock.mockReset();
    rerender(<MapView />);
    fireEvent.click(screen.getAllByRole("button", { name: "Set stop alarm for MacArthur" })[0]!);
    mockStopAlarms = [
      {
        id: "alarm-mcar",
        tripId: "T-MICRO",
        lineId: "yellow",
        headsign: "Antioch",
        stationId: "MCAR",
        leadMinutes: 2,
        arrivalSec: 36_320,
        delaySec: 0,
        alarmSec: 36_200,
        createdAtMs: mockNowMs,
        pushRegistrationId: "push-mcar",
        state: "ARMED",
      },
    ];
    rerender(<MapView />);
    const toastOpts2 = showToastMock.mock.calls[0]?.[1] as { onAction?: () => void };
    act(() => {
      toastOpts2.onAction?.();
    });
    const dialog2 = screen.getByRole("dialog", { name: "Change stop alarm" });
    fireEvent.click(within(dialog2).getByRole("button", { name: "Delete alarm" }));
    expect(cancelStopAlarmMock).toHaveBeenCalledWith("T-MICRO");
    expect(screen.queryByRole("dialog", { name: "Change stop alarm" })).toBeNull();
  });

  it("renders single-line feed-provenance cue across positionBasis, offline, and legacy fallback states", () => {
    const cases: Array<{
      label: string;
      train: Partial<TrackedTrain>;
      estimated?: boolean;
    }> = [
      { label: "Pinned at platform · ETD", train: { positionBasis: "etd-pinned", realtime: true } },
      { label: "Live RT · calibrated", train: { positionBasis: "rt-calibrated", realtime: true } },
      { label: "Live RT · physics", train: { positionBasis: "rt-physics", realtime: true } },
      { label: "Schedule estimate", train: { positionBasis: "scheduled", realtime: false } },
      { label: "Live RT", train: { positionBasis: undefined, realtime: true } },
      { label: "Schedule estimate", train: { positionBasis: undefined, realtime: false } },
      {
        label: "Offline schedule estimate",
        train: { positionBasis: "rt-calibrated", realtime: false },
        estimated: true,
      },
    ];

    const { rerender } = render(<MapView />);
    for (const c of cases) {
      mockDetailEstimated = Boolean(c.estimated);
      mockTrain = makeTrain(c.train);
      rerender(<MapView />);
      expect(screen.getAllByTestId("train-provenance")[0]?.textContent).toBe(c.label);
    }
  });

  it("toggles the linear schematic line strip, respects line filters, and selects trains back to focus view (T-42)", () => {
    mockTrain = makeTrain({
      tripId: "T-STRIP-1",
      lineId: "yellow",
      headsign: "Antioch",
      previousStationId: "EMBR",
      nextStationId: "WOAK",
      delaySec: 240,
    });
    render(<MapView />);

    // Clear any prior SPA filter carried from earlier test in this suite, then filter to Yellow.
    const blueChip = screen
      .getAllByRole("button", { name: "Blue" })
      .find((btn) => btn.getAttribute("aria-pressed") === "true");
    if (blueChip) fireEvent.click(blueChip);
    fireEvent.click(screen.getAllByRole("button", { name: "Yellow" })[0]!);

    const stripButtons = screen.getAllByRole("button", { name: /^(line )?strip$/i });
    fireEvent.click(stripButtons[0]!);

    const schematicsList = screen.getAllByLabelText("Linear line schematics")[0]!;
    expect(schematicsList).toBeTruthy();
    expect(within(schematicsList).getByRole("region", { name: /yellow line schematic/i })).toBeTruthy();
    expect(within(schematicsList).queryByRole("region", { name: /blue line schematic/i })).toBeNull();

    fireEvent.click(
      within(schematicsList).getByRole("button", { name: /toward antioch, near west oakland/i }),
    );
    expect(screen.queryByLabelText("Linear line schematics")).toBeNull();
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-STRIP-1");

    // Re-open strip and select a station -> switches back to station detail focus
    fireEvent.click(screen.getAllByRole("button", { name: /^(line )?strip$/i })[0]!);
    const reopened = screen.getAllByLabelText("Linear line schematics")[0]!;
    fireEvent.click(within(reopened).getByRole("button", { name: "Embarcadero" }));
    expect(screen.queryByLabelText("Linear line schematics")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Close station departures" })[0]).toBeTruthy();
    expect(screen.getAllByText("Embarcadero")[0]).toBeTruthy();
  });

  it("renders Active Trip top strip, train detail labels, line-filter bypass, and yields to active Train Sync", () => {
    const leg0 = {
      lineId: "yellow",
      routeId: "R-1",
      tripId: "T-MICRO",
      headsign: "Antioch",
      directionId: 0 as const,
      originStationId: "EMBR",
      originPlatformStopId: "EMBR_2",
      originPlatformCode: "2",
      originStopIndex: 0,
      destinationStationId: "MCAR",
      destinationPlatformStopId: "MCAR_1",
      destinationPlatformCode: "1",
      destinationStopIndex: 4,
      scheduledDepartureSec: 36_000,
      departureSec: 36_000,
      scheduledArrivalSec: 36_900,
      arrivalSec: 36_900,
      departureDelaySec: 0,
      arrivalDelaySec: 0,
      stopCount: 4,
      realtime: true,
    };
    const leg1 = {
      lineId: "orange",
      routeId: "R-O",
      tripId: "T-XFER",
      headsign: "Richmond",
      directionId: 0 as const,
      originStationId: "MCAR",
      originPlatformStopId: "MCAR_3",
      originPlatformCode: "3",
      originStopIndex: 0,
      destinationStationId: "DBRK",
      destinationPlatformStopId: "DBRK_1",
      destinationPlatformCode: "1",
      destinationStopIndex: 2,
      scheduledDepartureSec: 37_200,
      departureSec: 37_200,
      scheduledArrivalSec: 37_680,
      arrivalSec: 37_680,
      departureDelaySec: 0,
      arrivalDelaySec: 0,
      stopCount: 2,
      realtime: true,
    };
    mockActiveTrip = {
      id: "active-1",
      version: 1,
      serviceDate: "20261206",
      startedAtMs: mockNowMs - 60_000,
      originStationId: "EMBR",
      destinationStationId: "DBRK",
      fareCategory: "clipper",
      itinerary: {
        origin: "EMBR",
        destination: "DBRK",
        serviceDate: "20261206",
        departureSec: 36_000,
        arrivalSec: 37_680,
        durationSec: 1_680,
        transferCount: 1,
        fareCents: 445,
        fareCategory: "clipper",
        legs: [leg0, leg1],
        transfers: [
          {
            stationId: "MCAR",
            fromPlatformStopId: "MCAR_1",
            fromPlatformCode: "1",
            toPlatformStopId: "MCAR_3",
            toPlatformCode: "3",
            fromRouteId: "R-1",
            toRouteId: "R-O",
            minTransferSec: 60,
            waitSec: 300,
            marginSec: 240,
            isTimedTransfer: true,
            isCrossPlatform: true,
          },
        ],
      },
      planStatus: "ON_TRACK",
      autoAlarmEnabled: true,
      progress: "BOARDED",
      activeLegIndex: 0,
      boardedTripId: "T-MICRO",
      departedLegTripId: "T-MICRO",
      previousBoardedTripId: null,
      progressUpdatedAtMs: mockNowMs,
      assumedMissedAtMs: null,
      assumedMissedTripId: null,
      undoDeadlineMs: null,
      quietArrivalSuppressedUntilMs: null,
      skippedTripId: null,
      skippedOriginStationId: null,
      skippedDepartureSec: null,
      missedStopRecovery: null,
      liveTrainStatus: null,
      completedLegs: [],
    };
    mockTrain = makeTrain({ tripId: "T-MICRO", lineId: "yellow", headsign: "Antioch" });
    mockExtraTrains = [
      makeTrain({ tripId: "T-XFER", lineId: "orange", headsign: "Richmond", nextStationId: "MCAR" }),
      makeTrain({
        tripId: "T-BLUE",
        lineId: "blue",
        headsign: "Dublin/Pleasanton",
        nextStationId: "BAYF",
      }),
    ];

    const { rerender } = render(<MapView />);

    // Active Trip top strip with "Back to trip ›" link to /trip
    const strip = screen.getAllByRole("region", { name: "Active trip" })[0]!;
    expect(strip).toBeTruthy();
    const backLink = within(strip).getByRole("link", { name: /back to trip/i });
    expect(backLink.getAttribute("href")).toBe("/trip");

    // Selected-train detail card shows "Your active train" for boarded train
    expect(screen.getAllByText("Your active train").length).toBeGreaterThan(0);

    // Quick-focus button focuses and follows the active train
    fireEvent.click(within(strip).getByRole("button", { name: /you/i }));
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-MICRO");
    expect(lastMapCanvasProps?.followedTripId).toBe("T-MICRO");

    // Clicking the transfer train shows "Your next leg" in detail card
    act(() => {
      lastMapCanvasProps?.onMapClick("T-XFER");
    });
    mockDetailTrain = mockExtraTrains[0]!;
    rerender(<MapView />);
    expect(screen.getAllByText("Your next leg").length).toBeGreaterThan(0);

    // Filtering to Blue line in list view still keeps Yellow active + Orange transfer trains visible
    const activeChips = screen
      .getAllByRole("button", { name: /^(Yellow|Orange|Blue|Green|Red)$/ })
      .filter((btn) => btn.getAttribute("aria-pressed") === "true");
    for (const chip of activeChips) fireEvent.click(chip);
    fireEvent.click(screen.getAllByRole("button", { name: "Blue" })[0]!);
    fireEvent.click(screen.getAllByRole("button", { name: "Show as list" })[0]!);
    const list = screen.getAllByRole("list", { name: "Active trains" })[0]!;
    expect(within(list).getByText("Toward Antioch")).toBeTruthy();
    expect(within(list).getByText("Toward Richmond")).toBeTruthy();
    expect(within(list).getByText("Toward Dublin/Pleasanton")).toBeTruthy();

    // Quick-focus "Next leg" clears line filter, focuses and follows the transfer train
    fireEvent.click(within(strip).getByRole("button", { name: "Next leg" }));
    expect(lastMapCanvasProps?.selectedTripId).toBe("T-XFER");
    expect(lastMapCanvasProps?.followedTripId).toBe("T-XFER");

    // Defensive fallback: active Train Sync takes precedence over stale Active Trip
    mockActiveSync = { code: "ABCD", myRiderId: "r-me" };
    mockCachedSyncSession = {
      code: "ABCD",
      status: "ACTIVE",
      destination: "POWL",
      riders: [
        {
          id: "r-me",
          role: "host",
          label: "Me",
          origin: "19TH",
          ready: true,
          progress: "WAITING",
          activeLegIndex: 0,
        },
      ],
      createdAtMs: Date.now() - 60_000,
      updatedAtMs: Date.now(),
      expiresAtMs: Date.now() + 3_600_000,
    } as unknown as SyncSession;
    rerender(<MapView />);
    expect(screen.getAllByRole("region", { name: "Active train sync" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("region", { name: "Active trip" })).toBeNull();
    expect(lastMapCanvasProps?.syncHighlight?.stations[0]?.stationId).toBe("19TH");
  });
});
