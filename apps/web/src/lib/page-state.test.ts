import { STORAGE_KEYS } from "@tidebound/bart-ui";
import { describe, expect, it } from "vitest";

import {
  clearPageState,
  clearSpaState,
  handleStandaloneResume,
  PAGE_STATE_TTL_MS,
  readPersistentSlice,
  readSpaScroll,
  readSpaSlice,
  resolveAlertsInitialState,
  resolveDeparturesStation,
  resolveMapInitialState,
  resolvePlanInitialState,
  resolveStationDetailSelection,
  resolveSyncHomeMobileTab,
  shouldResetSpaStateOnResume,
  STANDALONE_RESUME_RESET_MS,
  subscribeSpaStateReset,
  writePersistentSlice,
  writeSpaScroll,
  writeSpaSlice,
  type StorageLike,
} from "./page-state";

function makeMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem(key) {
      return store.get(key) ?? null;
    },
    setItem(key, value) {
      store.set(key, value);
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

describe("page-state persistence blueprint (reload vs page swap)", () => {
  const baseNow = 1_764_000_000_000;

  it("persists ONLY dashboard station & arrivals station in localStorage across reloads", () => {
    const storage = makeMemoryStorage();

    writePersistentSlice("home", { carouselIndex: 2, previewStationId: "EMBR" }, baseNow, storage);
    writePersistentSlice("departures", { selectedStation: "POWL" }, baseNow + 1_000, storage);

    expect(storage.store.has(STORAGE_KEYS.pageState)).toBe(true);
    expect(readPersistentSlice("home", baseNow + 2_000, storage)).toEqual({
      carouselIndex: 2,
      previewStationId: "EMBR",
    });
    expect(readPersistentSlice("departures", baseNow + 2_000, storage)).toEqual({
      selectedStation: "POWL",
    });

    // Rejects/ignores any non-persistent keys even if legacy data exists in localStorage
    storage.setItem(
      STORAGE_KEYS.pageState,
      JSON.stringify({
        home: {
          updatedAtMs: baseNow,
          data: {
            carouselIndex: 1,
            previewStationId: null,
            fromStation: "19TH",
            toStation: "DUBL",
          },
        },
        plan: { updatedAtMs: baseNow, data: { fromStation: "19TH", toStation: "DUBL" } },
      }),
    );
    expect(readPersistentSlice("home", baseNow + 1_000, storage)).toEqual({
      carouselIndex: 1,
      previewStationId: null,
    });
  });

  it("expires persistent slices past PAGE_STATE_TTL_MS and ignores corrupt JSON", () => {
    const storage = makeMemoryStorage();
    writePersistentSlice("departures", { selectedStation: "MCAR" }, baseNow, storage);

    expect(readPersistentSlice("departures", baseNow + PAGE_STATE_TTL_MS - 1, storage)).toEqual({
      selectedStation: "MCAR",
    });
    expect(readPersistentSlice("departures", baseNow + PAGE_STATE_TTL_MS + 1, storage)).toBeNull();

    storage.setItem(STORAGE_KEYS.pageState, "{not-valid-json");
    expect(readPersistentSlice("departures", baseNow, storage)).toBeNull();

    clearPageState(storage);
    expect(storage.store.has(STORAGE_KEYS.pageState)).toBe(false);
  });

  it("keeps all page forms, map zoom/filters, toggles, and scroll in SPA memory and resets them on reload", () => {
    const storage = makeMemoryStorage();
    clearSpaState();

    writePersistentSlice("home", { carouselIndex: 2, previewStationId: "EMBR" }, baseNow, storage);
    writeSpaSlice("homeDraft", { fromStation: "19TH", toStation: "DUBL", activeTabId: "sync" });
    writeSpaSlice("plan", {
      fromStation: "19TH",
      toStation: "DUBL",
      mode: "depart",
      dateInput: "2026-12-04",
      timeInput: "17:45",
      laterOffsetSec: 1800,
      laterFromSec: 63_900,
      mobileFormOpen: true,
    });
    writeSpaSlice("map", {
      selectedLineFilter: "yellow",
      selectedTripId: "TRIP-99",
      selectedStationId: "12TH",
      selectedDisruptionId: null,
      followedTripId: "TRIP-99",
      showList: true,
      showAlarm: false,
      sheetSnap: "full",
      desktopCollapsed: true,
      desktopWidth: 420,
      viewport: { center: [-122.27, 37.8], zoom: 12.5 },
    });
    writeSpaSlice("alerts", {
      sourceFilter: "elevator",
      lineFilter: "blue",
      stationFilter: "BAYF",
    });
    writeSpaSlice("stations", {
      query: "oak",
      viewMode: "line",
      selectedLineId: "red",
      reversed: true,
    });
    writeSpaSlice("syncHome", {
      mobileTab: "join",
      startOrigin: "FRMT",
      startName: "Edward",
      startDest: "EMBR",
      moreOpen: true,
      nexusHint: "BAYF",
      padding: { minMinutes: 5, maxMinutes: 12 },
      rawCode: "K7P4M2",
      joinOrigin: "HAYW",
      joinName: "Maya",
    });
    writeSpaScroll("/alerts", 480);

    // Everything persists during page swaps in the same SPA session
    expect(readSpaSlice("homeDraft")?.fromStation).toBe("19TH");
    expect(readSpaSlice("plan")?.fromStation).toBe("19TH");
    expect(readSpaSlice("map")?.viewport?.zoom).toBe(12.5);
    expect(readSpaSlice("alerts")?.lineFilter).toBe("blue");
    expect(readSpaSlice("stations")?.query).toBe("oak");
    expect(readSpaSlice("syncHome")?.mobileTab).toBe("join");
    expect(readSpaScroll("/alerts")).toBe(480);

    // Simulated reload / iOS app close clears ALL SPA state while keeping ONLY persistent dashboard/arrivals station
    clearSpaState();
    expect(readSpaSlice("homeDraft")).toBeNull();
    expect(readSpaSlice("plan")).toBeNull();
    expect(readSpaSlice("map")).toBeNull();
    expect(readSpaSlice("alerts")).toBeNull();
    expect(readSpaSlice("stations")).toBeNull();
    expect(readSpaSlice("syncHome")).toBeNull();
    expect(readSpaScroll("/alerts")).toBeNull();
    expect(readPersistentSlice("home", baseNow + 1_000, storage)).toEqual({
      carouselIndex: 2,
      previewStationId: "EMBR",
    });
  });

  it("resets SPA state on standalone PWA resume after grace window while leaving brief switches intact", () => {
    clearSpaState();
    writeSpaSlice("syncHome", {
      mobileTab: "join",
      startOrigin: "FRMT",
      startName: "Edward",
      startDest: "EMBR",
      moreOpen: false,
      nexusHint: null,
      padding: { minMinutes: 5, maxMinutes: 8 },
      rawCode: "K7P4M2",
      joinOrigin: "HAYW",
      joinName: "Maya",
    });
    writeSpaScroll("/stations", 320);

    let notified = 0;
    const unsub = subscribeSpaStateReset(() => {
      notified += 1;
    });

    // Quick switch to Messages (< threshold): keep SPA state
    expect(
      shouldResetSpaStateOnResume({
        standalone: true,
        hiddenAtMs: baseNow,
        resumedAtMs: baseNow + STANDALONE_RESUME_RESET_MS - 1_000,
      }),
    ).toBe(false);
    expect(
      handleStandaloneResume({
        standalone: true,
        hiddenAtMs: baseNow,
        resumedAtMs: baseNow + 5_000,
      }),
    ).toBe(false);
    expect(readSpaSlice("syncHome")?.rawCode).toBe("K7P4M2");
    expect(notified).toBe(0);

    // Non-standalone desktop browser tab switching does not wipe SPA state
    expect(
      shouldResetSpaStateOnResume({
        standalone: false,
        hiddenAtMs: baseNow,
        resumedAtMs: baseNow + STANDALONE_RESUME_RESET_MS + 60_000,
      }),
    ).toBe(false);

    // Standalone PWA returned to >= grace window wipes SPA state & notifies mounted views
    expect(
      handleStandaloneResume({
        standalone: true,
        hiddenAtMs: baseNow,
        resumedAtMs: baseNow + STANDALONE_RESUME_RESET_MS,
      }),
    ).toBe(true);
    expect(readSpaSlice("syncHome")).toBeNull();
    expect(readSpaScroll("/stations")).toBeNull();
    expect(notified).toBe(1);

    unsub();
  });

  it("restores PlanView state on page swaps while resetting to empty on reload unless URL deep-linked", () => {
    const fallback = { date: "2026-12-04", time: "15:00" };
    const spaSaved = {
      fromStation: "POWL" as const,
      toStation: "OAKL" as const,
      mode: "depart" as const,
      dateInput: "2026-12-04",
      timeInput: "17:45",
      laterOffsetSec: 1800,
      laterFromSec: 63_900,
      mobileFormOpen: true,
    };

    const emptyPlan = resolvePlanInitialState(
      { from: null, to: null, mode: null, time: null },
      null,
      fallback,
    );
    expect(emptyPlan.fromStation).toBeNull();
    expect(emptyPlan.toStation).toBeNull();
    expect(emptyPlan.mode).toBe("now");

    expect(
      resolvePlanInitialState({ from: null, to: null, mode: null, time: null }, spaSaved, fallback),
    ).toEqual({
      ...spaSaved,
      hasScheduledTimeOverride: true,
    });

    const fromLink = resolvePlanInitialState(
      { from: "EMBR", to: "MONT", mode: "now", time: null },
      spaSaved,
      fallback,
    );
    expect(fromLink.fromStation).toBe("EMBR");
    expect(fromLink.toStation).toBe("MONT");
    expect(fromLink.mode).toBe("now");
    expect(fromLink.laterOffsetSec).toBe(0);
  });

  it("restores AlertsView & MapView state from SPA memory unless URL deep-linked", () => {
    const spaAlerts = {
      sourceFilter: "elevator" as const,
      lineFilter: "blue",
      stationFilter: "BAYF" as const,
    };
    expect(resolveAlertsInitialState({ type: null, line: null, station: null }, spaAlerts)).toEqual(
      spaAlerts,
    );
    expect(
      resolveAlertsInitialState({ type: "gtfs-rt", line: "red", station: null }, spaAlerts),
    ).toEqual({
      sourceFilter: "gtfs-rt",
      lineFilter: "red",
      stationFilter: "BAYF",
    });

    const spaMap = {
      selectedLineFilter: "yellow",
      selectedTripId: "TRIP-99",
      selectedStationId: "12TH" as const,
      selectedDisruptionId: null,
      followedTripId: "TRIP-99",
      showList: true,
      showAlarm: false,
      sheetSnap: "full" as const,
      desktopCollapsed: true,
      desktopWidth: 420,
      viewport: { center: [-122.27, 37.8] as [number, number], zoom: 12.5 },
    };
    const clamp = (w: number) => Math.max(280, Math.min(480, w));

    const bare = resolveMapInitialState(
      { line: null, train: null, station: null, follow: false },
      spaMap,
      clamp,
    );
    expect(bare.viewport).toEqual({ center: [-122.27, 37.8], zoom: 12.5 });
    expect(bare.selectedLineFilter).toBe("yellow");
    expect(bare.selectedTripId).toBe("TRIP-99");

    const stationLink = resolveMapInitialState(
      { line: null, train: null, station: "EMBR", follow: false },
      spaMap,
      clamp,
    );
    expect(stationLink.selectedStationId).toBe("EMBR");
    expect(stationLink.selectedTripId).toBeNull();
    expect(stationLink.viewport).toBeNull();
  });

  it("validates DeparturesView, StationDetailView, and Train Sync mobileTab", () => {
    expect(resolveDeparturesStation("EMBR", ["FRMT", "EMBR", "POWL"])).toBe("EMBR");
    expect(resolveDeparturesStation("DELN", ["FRMT", "EMBR"])).toBe("DELN");
    expect(resolveDeparturesStation("EMBR", [])).toBe("EMBR");
    expect(resolveDeparturesStation(null, ["FRMT", "EMBR"])).toBe("FRMT");
    expect(resolveDeparturesStation(null, [])).toBeNull();
    expect(resolveDeparturesStation("INVALID" as never, ["FRMT"], (id) => id === "FRMT")).toBe(
      "FRMT",
    );

    const groups = [
      {
        dayType: "weekday" as const,
        destinations: [
          { headsign: "Antioch", lineId: "yellow" },
          { headsign: "Millbrae", lineId: "yellow" },
        ],
      },
      {
        dayType: "saturday" as const,
        destinations: [{ headsign: "Daly City", lineId: "blue" }],
      },
    ];
    expect(
      resolveStationDetailSelection(
        { dayType: "saturday", selectedDestKey: "Daly City::blue" },
        groups,
      ),
    ).toEqual({ dayType: "saturday", selectedDestKey: "Daly City::blue" });
    expect(
      resolveStationDetailSelection({ dayType: "sunday", selectedDestKey: "Unknown::red" }, groups),
    ).toEqual({ dayType: "weekday", selectedDestKey: "Antioch::yellow" });

    expect(
      resolveSyncHomeMobileTab({
        hasActiveSync: false,
        savedMobileTab: "join",
        spaMobileTab: "join",
      }),
    ).toBe("join");
    expect(
      resolveSyncHomeMobileTab({
        hasActiveSync: false,
        savedMobileTab: "join",
        spaMobileTab: null,
      }),
    ).toBe("start");
    expect(
      resolveSyncHomeMobileTab({ hasActiveSync: true, savedMobileTab: "join", spaMobileTab: null }),
    ).toBe("join");
  });

  it("writes persistent slices to window.localStorage only", () => {
    const localMock = makeMemoryStorage();
    const sessionMock = makeMemoryStorage();
    const origWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: localMock, sessionStorage: sessionMock },
    });
    try {
      writePersistentSlice("home", { carouselIndex: 2, previewStationId: "EMBR" });
      expect(localMock.store.has(STORAGE_KEYS.pageState)).toBe(true);
      expect(sessionMock.store.has(STORAGE_KEYS.pageState)).toBe(false);
      expect(readPersistentSlice("home")?.carouselIndex).toBe(2);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
      }
    }
  });
});
