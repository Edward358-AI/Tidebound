// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AlertsView } from "@/components/pages/AlertsView";
import type { LineHealth, PlannedAdvisory, ServiceAlert } from "@/lib/types";

let mockAlerts: ServiceAlert[] = [];
let mockPlanned: PlannedAdvisory[] = [];
let mockLineHealth: LineHealth[] = [];
let mockOffline = false;
let mockAlertsUpdatedAtMs: number | null = Date.UTC(2026, 11, 8, 17, 0, 0);
const estimateLineHealthOfflineMock = vi.fn<() => LineHealth[]>(() => []);

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("@/lib/offline-loader", () => ({
  loadOfflineEngine: async () => ({
    estimateLineHealthOffline: estimateLineHealthOfflineMock,
  }),
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({
    alerts: mockAlerts,
    planned: mockPlanned,
    lineHealth: mockLineHealth,
    alertsUpdatedAtMs: mockAlertsUpdatedAtMs,
    snapshot: { version: 1, updatedAtMs: mockAlertsUpdatedAtMs, ageMs: 0, stale: false },
    offline: mockOffline,
    storedOverlay: null,
    reportSnapshot: vi.fn(),
    setOffline: vi.fn(),
  }),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    hydrated: true,
    dismissedAlerts: [],
    dismissAlert: vi.fn(),
  }),
}));

describe("AlertsView Line Health telemetry strip (T-39)", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/alerts");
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
    mockAlerts = [];
    mockPlanned = [];
    mockLineHealth = [];
    mockOffline = false;
    mockAlertsUpdatedAtMs = Date.UTC(2026, 11, 8, 17, 0, 0);
    estimateLineHealthOfflineMock.mockReset();
    estimateLineHealthOfflineMock.mockReturnValue([]);
  });

  it("renders per-line health rows with train count, gap/delay summary, and toggles line filter on click", () => {
    mockAlerts = [
      {
        id: "alert-yellow",
        source: "gtfs-rt",
        header: "Delays near Concord",
        description: "Minor delays.",
        activePeriods: [],
        affectedLineIds: ["yellow"],
        affectedStationIds: ["CONC"],
      },
      {
        id: "alert-blue",
        source: "gtfs-rt",
        header: "Single tracking near Dublin",
        description: "Single tracking.",
        activePeriods: [],
        affectedLineIds: ["blue"],
        affectedStationIds: ["DUBL"],
      },
    ];
    mockLineHealth = [
      {
        lineId: "yellow",
        lineName: "Yellow",
        activeTrains: 14,
        delayedTrains: 3,
        liveMaxGapSec: 1320,
        scheduledMaxGapSec: 600,
        hasGapDiscrepancy: true,
        realtime: true,
        status: "gap",
        summary: "22m max gap (sched 10m), 3 delayed",
      },
      {
        lineId: "blue",
        lineName: "Blue",
        activeTrains: 8,
        delayedTrains: 0,
        liveMaxGapSec: 900,
        scheduledMaxGapSec: 900,
        hasGapDiscrepancy: false,
        realtime: true,
        status: "ok",
        summary: "On schedule",
      },
      {
        lineId: "red",
        lineName: "Red",
        activeTrains: 0,
        delayedTrains: 0,
        liveMaxGapSec: null,
        scheduledMaxGapSec: null,
        hasGapDiscrepancy: false,
        realtime: true,
        status: "no-service",
        summary: "No trains running",
      },
    ];

    render(<AlertsView />);

    const healthSection = screen.getByRole("region", { name: /line health/i });
    expect(within(healthSection).getByText("14 trains")).toBeTruthy();
    expect(within(healthSection).getByText("22m max gap (sched 10m), 3 delayed")).toBeTruthy();
    expect(within(healthSection).getByText("8 trains")).toBeTruthy();
    expect(within(healthSection).getByText("On schedule")).toBeTruthy();
    expect(within(healthSection).getByText("No trains running")).toBeTruthy();

    expect(screen.getByText("Delays near Concord")).toBeTruthy();
    expect(screen.getByText("Single tracking near Dublin")).toBeTruthy();

    const yellowBtn = within(healthSection).getByRole("button", { name: /yellow/i });
    expect(yellowBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(yellowBtn);

    expect(yellowBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Delays near Concord")).toBeTruthy();
    expect(screen.queryByText("Single tracking near Dublin")).toBeNull();

    // Clicking again clears the filter
    fireEvent.click(yellowBtn);
    expect(yellowBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Single tracking near Dublin")).toBeTruthy();
  });

  it("omits the Line Health section when lineHealth is empty before first poll", () => {
    mockAlertsUpdatedAtMs = null;
    render(<AlertsView />);
    expect(screen.queryByRole("region", { name: /line health/i })).toBeNull();
  });

  it("lazily computes Line Health on device when navigating to /alerts offline", async () => {
    mockOffline = true;
    mockAlertsUpdatedAtMs = null;
    estimateLineHealthOfflineMock.mockReturnValue([
      {
        lineId: "yellow",
        lineName: "Yellow",
        activeTrains: 10,
        delayedTrains: 0,
        liveMaxGapSec: 900,
        scheduledMaxGapSec: 900,
        hasGapDiscrepancy: false,
        realtime: true,
        status: "ok",
        summary: "On schedule",
      },
    ]);
    render(<AlertsView />);
    const healthSection = await screen.findByRole("region", { name: /line health/i });
    expect(within(healthSection).getByText("10 trains")).toBeTruthy();
    expect(within(healthSection).getByText("On schedule")).toBeTruthy();
  });
});
