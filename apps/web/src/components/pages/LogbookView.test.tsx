// @vitest-environment jsdom
import type { RideLogEntry } from "@tidebound/bart-math";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LogbookView } from "@/components/pages/LogbookView";
import { isSyncReceiptDismissed, readRideLogbook, upsertRideLogEntry } from "@/lib/ride-log-storage";

const pushMock = vi.fn();
const showToastMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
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
    savedStations: [],
    recentStations: [],
    showToast: showToastMock,
  }),
}));

const soloRide: RideLogEntry = {
  id: "solo:r-1",
  version: 1,
  mode: "solo",
  serviceDate: "20261206",
  startedAtMs: 1_796_580_000_000,
  completedAtMs: 1_796_581_800_000,
  originStationId: "ROCK",
  destinationStationId: "EMBR",
  legs: [
    {
      lineId: "yellow",
      routeId: "R-Y",
      tripId: "T-1",
      headsign: "SFO",
      originStationId: "ROCK",
      destinationStationId: "EMBR",
      scheduledDepartureSec: 30_600,
      actualDepartureSec: 30_600,
      scheduledArrivalSec: 32_100,
      actualArrivalSec: 32_160,
      departureDelaySec: 0,
      arrivalDelaySec: 60,
      stopCount: 5,
      intermediateStationIds: ["MCAR", "19TH", "12TH", "WOAK"],
      distanceM: 16_093.44, // 10.0 mi
    },
  ],
  totalDistanceM: 16_093.44,
  totalDurationSec: 1_560,
  totalDelaySec: 60,
  transferCount: 0,
  fareCents: 465,
  fareCategory: "clipper",
  completionKind: "arrived",
  source: "web-manual",
};

const syncRide: RideLogEntry = {
  ...soloRide,
  id: "sync:K7P4M2:20261205:r-1",
  mode: "sync",
  syncRiderCount: 2,
  serviceDate: "20261205",
  completedAtMs: 1_796_500_000_000,
  originStationId: "DBRK",
  destinationStationId: "LAKE",
  legs: [
    {
      ...soloRide.legs[0]!,
      lineId: "orange",
      originStationId: "DBRK",
      destinationStationId: "LAKE",
      intermediateStationIds: ["ASHB", "MCAR", "19TH", "12TH"],
      distanceM: 8_046.72, // 5.0 mi
    },
  ],
  totalDistanceM: 8_046.72,
  totalDelaySec: 300, // > 180s -> late
};

describe("LogbookView (ACTIVE-TRIP §4.5)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    pushMock.mockReset();
    showToastMock.mockReset();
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
    window.localStorage.clear();
  });

  it("renders empty state and switches back to /plan via Plan | Logbook control", () => {
    render(<LogbookView />);
    expect(screen.getByText(/No saved rides yet/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Plan a trip" }).getAttribute("href")).toBe("/plan");

    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(pushMock).toHaveBeenCalledWith("/plan");
  });

  it("renders summary stats, passing-through station completion, mode/line filters, and delete with undo + sync tombstone", () => {
    upsertRideLogEntry(soloRide);
    upsertRideLogEntry(syncRide);

    render(<LogbookView />);

    // Summary strip: 2 rides, 15.0 mi, 50% on-time (1/2), 9 / 50 stations visited (passing-through!)
    expect(screen.getByText("15.0 mi")).toBeTruthy();
    expect(screen.getByText("50%")).toBeTruthy();
    expect(screen.getByText("9 / 50")).toBeTruthy();

    // Expand Stations & lines panel -> shows dynamic stations including passed-through West Oakland
    fireEvent.click(screen.getByRole("button", { name: /Stations & lines/i }));
    const woakChip = screen.getByText("West Oakland").closest("[data-visited]");
    expect(woakChip?.getAttribute("data-visited")).toBe("true");

    // Filter to Train Sync -> only syncRide visible
    fireEvent.click(screen.getByRole("tab", { name: "Train Sync" }));
    expect(screen.getByText(/Downtown Berkeley → Lake Merritt/i)).toBeTruthy();
    expect(screen.queryByText(/Rockridge → Embarcadero/i)).toBeNull();

    // Expand & delete syncRide -> removes from logbook, tombstones ID, offers Undo toast
    fireEvent.click(screen.getByRole("button", { name: /Downtown Berkeley to Lake Merritt/i }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(readRideLogbook().map((e) => e.id)).toEqual(["solo:r-1"]);
    expect(isSyncReceiptDismissed(syncRide.id)).toBe(true);
    expect(showToastMock).toHaveBeenCalledWith(
      "Ride removed",
      expect.objectContaining({ actionLabel: "Undo" }),
    );
  });
});
