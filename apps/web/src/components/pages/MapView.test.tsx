// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MapView } from "@/components/pages/MapView";
import type { EnrichedDeparture, TrackedTrain } from "@/lib/types";

let mockTrain: TrackedTrain | null = null;
let mockAllTrain: TrackedTrain | null = null;
let mockDetailTrain: TrackedTrain | null = null;
let mockExtraTrains: TrackedTrain[] = [];
let mockNextDepartures: EnrichedDeparture[] = [];
let lastMapCanvasProps: {
  selectedTripId: string | null;
  followedTripId: string | null;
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
    followedTripId: string | null;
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
  useLiveTrainDetail: () => ({
    train: mockDetailTrain ?? mockTrain,
    loading: false,
    estimated: false,
  }),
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
  }),
  useActiveSync: () => null,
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
    mockExtraTrains = [];
    mockNextDepartures = [];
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
});
