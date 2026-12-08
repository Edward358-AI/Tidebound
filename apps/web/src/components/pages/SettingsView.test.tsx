// @vitest-environment jsdom
import type { RideLogEntry } from "@tidebound/bart-math";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SettingsView } from "@/components/pages/SettingsView";
import {
  readRideLogbook,
  serializeRideLogbookExport,
  upsertRideLogEntry,
} from "@/lib/ride-log-storage";

const showToastMock = vi.fn();

vi.mock("@/components/transit/SavedStationsSheet", () => ({
  SavedStationsSheet: () => null,
}));

vi.mock("@/lib/offline-map", () => ({
  cancelOfflineMapDownload: vi.fn(),
  DEFAULT_OFFLINE_MAP_BYTES: 0,
  fetchOfflineMapSize: vi.fn(async () => null),
  formatMb: () => "0 MB",
  getOfflineMapDownloadState: () => ({ phase: "idle", pct: 0, loadedBytes: 0, totalBytes: 0 }),
  getOfflineMapStatus: vi.fn(async () => ({ saved: false, bytes: null, backend: null })),
  isIosSafariNotStandalone: () => false,
  onOfflineMapChange: () => () => {},
  reconcileOfflineMapDownload: vi.fn(async () => ({
    phase: "idle",
    pct: 0,
    loadedBytes: 0,
    totalBytes: 0,
  })),
  removeOfflineMap: vi.fn(async () => {}),
  startOfflineMapDownload: vi.fn(),
  subscribeOfflineMapDownload: () => () => {},
}));

vi.mock("@/lib/push", () => ({
  detectPushEnvironment: () => "unsupported",
  ensurePushSubscription: vi.fn(async () => null),
  ensurePushSubscriptionWithResult: vi.fn(async () => ({ subscription: null, reason: "unsupported" })),
  registerAlarmPush: vi.fn(async () => null),
  registerSyncPush: vi.fn(async () => null),
  sendTestPushNotification: vi.fn(async () => ({ ok: true })),
  unregisterAlarmPush: vi.fn(async () => {}),
  unregisterSyncPush: vi.fn(async () => {}),
  unsubscribePushSubscription: vi.fn(async () => {}),
}));

vi.mock("@/lib/sw-client", () => ({
  clearAppCaches: vi.fn(async () => {}),
}));

vi.mock("@/lib/preferences", () => ({
  applyResolvedTheme: vi.fn(),
  usePreferences: () => ({
    hydrated: true,
    themeMode: "dark",
    setThemeMode: vi.fn(),
    fareCategory: "clipper",
    setFareCategory: vi.fn(),
    defaultAlarmLeadMin: 2,
    setDefaultAlarmLeadMin: vi.fn(),
    showHomeFeatures: true,
    setShowHomeFeatures: vi.fn(),
    notificationPrefs: { enabled: false, stopAlarms: true, syncCritical: true, syncUpdates: true },
    setNotificationPrefs: vi.fn(),
    savedStations: [],
    recentStations: [],
    clearRecentStations: vi.fn(),
    dismissedAlerts: [],
    clearDismissedAlerts: vi.fn(),
    stopAlarms: [],
    activeSync: null,
    applyImportedSettings: vi.fn(() => ({ needsPushPermission: false })),
    resetAllLocalData: vi.fn(),
    showToast: showToastMock,
  }),
}));

const baseEntry: RideLogEntry = {
  id: "solo:s-1",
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
      actualArrivalSec: 32_100,
      departureDelaySec: 0,
      arrivalDelaySec: 0,
      stopCount: 5,
      intermediateStationIds: ["MCAR", "19TH", "12TH", "WOAK"],
      distanceM: 16_093.44,
    },
  ],
  totalDistanceM: 16_093.44,
  totalDurationSec: 1_500,
  totalDelaySec: 0,
  transferCount: 0,
  fareCents: 465,
  fareCategory: "clipper",
  completionKind: "arrived",
  source: "web-manual",
};

describe("SettingsView Ride Logbook backup (ACTIVE-TRIP §4.5)", () => {
  beforeEach(() => {
    window.localStorage.clear();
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

  it("shows ride count + station progress, imports JSON with dedup summary, and clears with 2-click confirmation", async () => {
    upsertRideLogEntry(baseEntry);
    render(<SettingsView />);

    expect(screen.getByText("1 ride · 6 of 50 stations")).toBeTruthy();

    const importedJson = serializeRideLogbookExport([
      baseEntry,
      { ...baseEntry, id: "solo:s-2", completedAtMs: 1_796_585_000_000 },
    ]);
    const file = new File([importedJson], "tidebound-logbook-2026-12-08.json", {
      type: "application/json",
    });
    // jsdom File.text polyfill if needed
    Object.defineProperty(file, "text", { value: async () => importedJson });

    const input = screen.getByLabelText("Import ride logbook JSON") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText("Added 1 ride (1 duplicate skipped)")).toBeTruthy();
    });
    expect(readRideLogbook()).toHaveLength(2);

    // 2-click inline clear confirmation
    fireEvent.click(screen.getByRole("button", { name: "Clear logbook" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm clear" }));
    expect(readRideLogbook()).toHaveLength(0);
    expect(showToastMock).toHaveBeenCalledWith("Ride logbook cleared");
  });
});
