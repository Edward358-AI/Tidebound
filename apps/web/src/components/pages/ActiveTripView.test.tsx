// @vitest-environment jsdom
import {
  createActiveTripSession,
  type ActiveTripSession,
  type TripItinerary,
  type TripLeg,
} from "@tidebound/bart-math";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ActiveTripView } from "@/components/pages/ActiveTripView";
import { readRideLogbook, upsertRideLogEntry } from "@/lib/ride-log-storage";

const showToastMock = vi.fn();

let mockActiveTrip: ActiveTripSession | null = null;
const mockMarkBoarded = vi.fn();
const mockToggleAutoAlarm = vi.fn();
const mockEndTrip = vi.fn(async () => null);
const mockMarkArrived = vi.fn(async () => null);

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    defaultAlarmLeadMin: 2,
    notificationPrefs: { enabled: false, stopAlarms: true, syncCritical: true, syncUpdates: true },
    showToast: showToastMock,
  }),
  useClockNowMs: () => new Date("2026-12-04T08:25:00-08:00").getTime(),
}));

vi.mock("@/lib/active-trip", () => ({
  useActiveTrip: () => ({
    hydrated: true,
    activeTrip: mockActiveTrip,
    hasActiveSoloTrip: Boolean(mockActiveTrip && mockActiveTrip.planStatus !== "COMPLETED"),
    changedFields: {},
    changeTriggerKey: 0,
    upcomingStops: [
      {
        stopIndex: 1,
        stationId: "MCAR",
        platformCode: "1",
        arrivalSec: 30_600,
        scheduledArrivalSec: 30_600,
        delaySec: 0,
        skipped: false,
      },
      {
        stopIndex: 2,
        stationId: "EMBR",
        platformCode: "1",
        arrivalSec: 31_200,
        scheduledArrivalSec: 31_200,
        delaySec: 0,
        skipped: false,
      },
    ],
    isEstimated: false,
    activeDisruption: null,
    startTrip: vi.fn(),
    markBoarded: mockMarkBoarded,
    undoBoarded: vi.fn(),
    markMissed: vi.fn(async () => {}),
    undoMissed: vi.fn(),
    skipTrain: vi.fn(async () => {}),
    undoTransfer: vi.fn(),
    markArrived: mockMarkArrived,
    markMissedStop: vi.fn(async () => {}),
    changeDestination: vi.fn(async () => {}),
    replanAroundDisruption: vi.fn(async () => {}),
    toggleAutoAlarm: mockToggleAutoAlarm,
    endTrip: mockEndTrip,
    dismissCompleted: vi.fn(),
  }),
}));

function makeTrip(): ActiveTripSession {
  const leg: TripLeg = {
    tripId: "trip-view-1",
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
    destinationStopIndex: 2,
    departureSec: 30_600, // 8:30 am
    arrivalSec: 31_200, // 8:40 am
    scheduledDepartureSec: 30_600,
    scheduledArrivalSec: 31_200,
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    stopCount: 2,
    realtime: true,
  };
  const itin: TripItinerary = {
    origin: "ROCK",
    destination: "EMBR",
    serviceDate: "20261204",
    legs: [leg],
    transfers: [],
    departureSec: leg.departureSec,
    arrivalSec: leg.arrivalSec,
    durationSec: leg.arrivalSec - leg.departureSec,
    transferCount: 0,
    fareCents: 465,
    fareCategory: "clipper",
  };
  return createActiveTripSession({
    id: "view-trip-1",
    itinerary: itin,
    startedAtMs: 1_000,
    now: { serviceDate: "20261204", timeSec: 30_300 }, // 8:25 am -> BOARDING_PROMPT
  });
}

describe("ActiveTripView", () => {
  afterEach(() => {
    cleanup();
    mockActiveTrip = null;
    vi.clearAllMocks();
  });

  it("renders empty state with Plan a trip and View logbook links when no active trip exists", () => {
    mockActiveTrip = null;
    render(<ActiveTripView />);
    expect(screen.getByText("No active trip")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Plan a trip" }).getAttribute("href")).toBe("/plan");
    expect(screen.getByRole("link", { name: "View logbook" }).getAttribute("href")).toBe(
      "/plan/logbook",
    );
  });

  it("renders BOARDING_PROMPT controls, Auto stop alarm toggle, Settings link when disabled, and unstarted End trip discard", () => {
    mockActiveTrip = makeTrip();
    render(<ActiveTripView />);

    expect(screen.getByText(/Rockridge → Embarcadero/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Boarded" }));
    expect(mockMarkBoarded).toHaveBeenCalledTimes(1);

    const alarmSwitch = screen.getByRole("switch", { name: "Auto stop alarm" });
    expect(alarmSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(alarmSwitch);
    expect(mockToggleAutoAlarm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: /Alerts disabled/i }).getAttribute("href")).toBe(
      "/settings#notifications",
    );

    // Unstarted End trip offers Discard only (no Save & end)
    fireEvent.click(screen.getByRole("button", { name: "End trip" }));
    expect(screen.queryByRole("button", { name: "Save & end" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard trip" }));
    expect(mockEndTrip).toHaveBeenCalledWith({ savePartial: false });
  });

  it("renders BOARDED upcoming stops disclosure and Save & end partial option", () => {
    mockActiveTrip = {
      ...makeTrip(),
      progress: "BOARDED",
      boardedTripId: "trip-view-1",
    };
    render(<ActiveTripView />);

    fireEvent.click(screen.getByRole("button", { name: /Show upcoming stops/i }));
    expect(screen.getByText("MacArthur")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "End trip" }));
    fireEvent.click(screen.getByRole("button", { name: "Save & end" }));
    expect(mockEndTrip).toHaveBeenCalledWith({ savePartial: true });
  });

  it("renders RideReceiptCard on COMPLETED with Remove from logbook + undo toast", () => {
    window.localStorage.clear();
    showToastMock.mockReset();
    const savedId = "solo:trip-completed-1";
    upsertRideLogEntry({
      id: savedId,
      version: 1,
      mode: "solo",
      serviceDate: "20261204",
      startedAtMs: 1_796_400_000_000,
      completedAtMs: 1_796_401_500_000,
      originStationId: "ROCK",
      destinationStationId: "EMBR",
      legs: [
        {
          lineId: "yellow",
          routeId: "yellow-s",
          tripId: "trip-view-1",
          headsign: "SFO",
          originStationId: "ROCK",
          destinationStationId: "EMBR",
          scheduledDepartureSec: 30_600,
          actualDepartureSec: 30_600,
          scheduledArrivalSec: 31_800,
          actualArrivalSec: 31_800,
          departureDelaySec: 0,
          arrivalDelaySec: 0,
          stopCount: 2,
          intermediateStationIds: ["MCAR"],
          distanceM: 16_093.44,
        },
      ],
      totalDistanceM: 16_093.44,
      totalDurationSec: 1_200,
      totalDelaySec: 0,
      transferCount: 0,
      fareCents: 465,
      fareCategory: "clipper",
      completionKind: "arrived",
      source: "web-manual",
    });

    mockActiveTrip = {
      ...makeTrip(),
      planStatus: "COMPLETED",
      progress: "ARRIVED",
      savedReceiptId: savedId,
    };

    render(<ActiveTripView />);
    expect(screen.getByText("Arrived at Embarcadero")).toBeTruthy();
    expect(screen.getByText("10.0 mi")).toBeTruthy();
    expect(screen.getByText("$4.65")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove from logbook" }));
    expect(readRideLogbook()).toHaveLength(0);
    expect(showToastMock).toHaveBeenCalledWith(
      "Removed from logbook",
      expect.objectContaining({ actionLabel: "Undo" }),
    );
    window.localStorage.clear();
  });
});
