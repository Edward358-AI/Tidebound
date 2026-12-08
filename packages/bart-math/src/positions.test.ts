import { describe, expect, it } from "vitest";

import { deriveDisruptions } from "./disruptions";
import { getTransitIndex } from "./index-data";
import { deriveLineHealth } from "./line-health";
import { deriveTrainPosition, deriveTrainPositions, deriveUpcomingStops } from "./positions";
import { isServiceActiveOnDate, serviceClockToEpochSec, shiftGtfsDate } from "./time";
import {
  createSyntheticData,
  findActiveServiceDate,
  getRealBartStaticData,
  SYNTHETIC_WEEKDAY,
} from "./test-fixtures";
import { EMPTY_OVERLAY, type RealtimeOverlay } from "./types";

describe("deriveTrainPositions (synthetic fixtures)", () => {
  const data = createSyntheticData();

  it("returns AT_STATION at stop times and omits inactive or canceled trips", () => {
    // Y-S-04 leaves ROCK at 28800 (08:00), reaches EMBR at 30120, DALY at 30900
    const before = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28799,
    });
    expect(before).toBeNull();

    const atRock = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    });
    expect(atRock).not.toBeNull();
    expect(atRock!.status).toBe("AT_STATION");
    expect(atRock!.nextStationId).toBe("ROCK");
    expect(atRock!.progress).toBe(0);
    expect(atRock!.approximate).toBe(true);

    const after = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30901,
    });
    expect(after).toBeNull();

    const canceledOverlay = {
      trips: { "Y-S-04": { tripId: "Y-S-04", canceled: true } },
    };
    expect(
      deriveTrainPosition(data, canceledOverlay, "Y-S-04", {
        serviceDate: SYNTHETIC_WEEKDAY,
        timeSec: 29000,
      }),
    ).toBeNull();
  });

  it("interpolates IN_TRANSIT trains along the curved GTFS shape and reflects delays", () => {
    // B-W-04 leaves BAYF at 30120 (28800+1320) and reaches WOAK at 31080 (28800+2280).
    // Shape shp_11 bends through (37.78, -122.22) halfway between BAYF (37.697, -122.1265) and WOAK (37.8049, -122.2951).
    // Straight-line midpoint would be (37.75095, -122.2108); the curved shape passes north of 37.77!
    const midClock = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30600 }; // midway between 30120 and 31080
    const onTime = deriveTrainPosition(data, EMPTY_OVERLAY, "B-W-04", midClock)!;
    expect(onTime.status).toBe("IN_TRANSIT");
    expect(onTime.previousStationId).toBe("BAYF");
    expect(onTime.nextStationId).toBe("WOAK");
    expect(onTime.progress).toBeGreaterThan(0.42);
    expect(onTime.progress).toBeLessThan(0.7);
    expect(onTime.speedMps).toBeGreaterThan(0);
    expect(onTime.lat).toBeGreaterThan(37.76);
    expect(onTime.bearingDeg).toBeGreaterThanOrEqual(0);
    expect(onTime.bearingDeg).toBeLessThan(360);

    // Apply a 300s (5-minute) delay: at 30600, train is only ~150s past delayed BAYF departure (30450)
    const delayed = deriveTrainPosition(
      data,
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 300 } } },
      "B-W-04",
      midClock,
    )!;
    expect(delayed.progress).toBeGreaterThan(0);
    expect(delayed.progress).toBeLessThan(onTime.progress);
    expect(delayed.delaySec).toBe(300);
    expect(delayed.realtime).toBe(true);
    expect(delayed.lat).toBeLessThan(onTime.lat);
  });

  it("filters active trains by lineId", () => {
    const all = deriveTrainPositions(data, EMPTY_OVERLAY, {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30600,
    });
    const yellowOnly = deriveTrainPositions(
      data,
      EMPTY_OVERLAY,
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30600 },
      { lineId: "yellow" },
    );
    expect(all.length).toBeGreaterThan(yellowOnly.length);
    expect(yellowOnly.length).toBeGreaterThan(0);
    expect(yellowOnly.every((t) => t.lineId === "yellow")).toBe(true);
  });

  it("derives upcoming stops with delays, skipped flags, and null when inactive or canceled", () => {
    const midClock = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29000 };
    const stops = deriveUpcomingStops(data, EMPTY_OVERLAY, "Y-S-04", midClock);
    expect(stops).not.toBeNull();
    expect(stops!.map((s) => s.stationId)).toEqual(["MCAR", "19TH", "WOAK", "EMBR", "DALY"]);
    expect(stops![0]!.skipped).toBe(false);

    const delayed = deriveUpcomingStops(
      data,
      {
        trips: {
          "Y-S-04": {
            tripId: "Y-S-04",
            delaySec: 180,
            stopTimeUpdates: [{ stopId: stops![0]!.platformStopId, skipped: true }],
          },
        },
      },
      "Y-S-04",
      midClock,
    );
    expect(delayed).not.toBeNull();
    expect(delayed![0]).toMatchObject({ stationId: "MCAR", skipped: true });
    expect(delayed![2]).toMatchObject({ stationId: "WOAK", delaySec: 180, skipped: false });

    expect(
      deriveUpcomingStops(
        data,
        { trips: { "Y-S-04": { tripId: "Y-S-04", canceled: true } } },
        "Y-S-04",
        midClock,
      ),
    ).toBeNull();
    expect(
      deriveUpcomingStops(data, EMPTY_OVERLAY, "Y-S-04", {
        serviceDate: SYNTHETIC_WEEKDAY,
        timeSec: 30901,
      }),
    ).toBeNull();
  });
});

describe("deriveTrainPositions unmatched platforms", () => {
  const data = createSyntheticData();

  it("marks a train at or next to an unmatched platform as not live", () => {
    // B-W-04 runs BAYF (A50-1) -> WOAK (M10-1) between 30120 and 31080.
    const clock = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30600 };
    const live = { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 0 } } };
    expect(deriveTrainPosition(data, live, "B-W-04", clock)!.realtime).toBe(true);
    const nextToUnmatched = { ...live, unmatchedStopIds: ["M10-1"] };
    expect(deriveTrainPosition(data, nextToUnmatched, "B-W-04", clock)!.realtime).toBe(false);
    const elsewhere = { ...live, unmatchedStopIds: ["M90-1"] };
    expect(deriveTrainPosition(data, elsewhere, "B-W-04", clock)!.realtime).toBe(true);
  });

  it("hides unconfirmed trips on realtime lines when hideUnconfirmedRealtime is true, keeping unmatched and empty-overlay fallbacks", () => {
    const clock = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30600 };
    const baseline = deriveTrainPositions(data, EMPTY_OVERLAY, clock);
    expect(baseline.length).toBeGreaterThan(2);

    // Empty overlay still falls back to the full timetable even with hideUnconfirmedRealtime
    const emptyFallback = deriveTrainPositions(data, EMPTY_OVERLAY, clock, {
      hideUnconfirmedRealtime: true,
    });
    expect(emptyFallback.map((t) => t.tripId)).toEqual(baseline.map((t) => t.tripId));

    // When live GTFS-RT has at least one trip, unconfirmed trips on realtime lines disappear
    const liveOverlay = { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 0 } } };
    const filtered = deriveTrainPositions(data, liveOverlay, clock, {
      hideUnconfirmedRealtime: true,
    });
    expect(filtered.map((t) => t.tripId)).toEqual(["B-W-04"]);

    // An unconfirmed trip currently touching an unmatched stop stays visible as scheduled
    const yAtClock = baseline.find((t) => t.lineId === "yellow")!;
    const withUnmatched = {
      ...liveOverlay,
      unmatchedStopIds: [yAtClock.nextPlatformStopId],
    };
    const keptWithUnmatched = deriveTrainPositions(data, withUnmatched, clock, {
      hideUnconfirmedRealtime: true,
    });
    expect(keptWithUnmatched.some((t) => t.tripId === yAtClock.tripId && !t.realtime)).toBe(true);
  });

  it("uses each trip's final non-skipped station name as headsign", () => {
    // Y-S-04 fixture headsign is "SFO / SF / Daly City" and terminates at DALY ("Daly City")
    const pos = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29000,
    })!;
    expect(pos.headsign).toBe("Daly City");

    // Skipping DALY (M90-1) makes EMBR ("Embarcadero") the final non-skipped stop
    const shortTurned = deriveTrainPosition(
      data,
      {
        trips: {
          "Y-S-04": {
            tripId: "Y-S-04",
            stopTimeUpdates: [{ stopId: "M90-1", skipped: true }],
          },
        },
      },
      "Y-S-04",
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29000 },
    )!;
    expect(shortTurned.headsign).toBe("Embarcadero");
  });
});

describe("deriveTrainPositions (real BART dataset invariants)", () => {
  const realData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(realData);

  it("derives valid Bay Area positions during weekday morning peak", () => {
    const trains = deriveTrainPositions(realData, EMPTY_OVERLAY, {
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(trains.length).toBeGreaterThanOrEqual(20);
    expect(trains.length).toBeLessThanOrEqual(120);

    const stationByStopId = new Map<string, string>();
    for (const s of realData.stations) {
      for (const p of s.platforms) {
        stationByStopId.set(p.stopId, s.name);
      }
    }
    const tripById = new Map(realData.timetable.trips.map((t) => [t.id, t]));

    for (const train of trains) {
      expect(Number.isFinite(train.lat)).toBe(true);
      expect(Number.isFinite(train.lng)).toBe(true);
      expect(train.lat).toBeGreaterThan(37.3);
      expect(train.lat).toBeLessThan(38.1);
      expect(train.lng).toBeGreaterThan(-122.6);
      expect(train.lng).toBeLessThan(-121.6);
      expect(train.bearingDeg).toBeGreaterThanOrEqual(0);
      expect(train.bearingDeg).toBeLessThan(360);
      expect(train.progress).toBeGreaterThanOrEqual(0);
      expect(train.progress).toBeLessThanOrEqual(1);
      expect(train.approximate).toBe(true);

      const trip = tripById.get(train.tripId)!;
      const lastStopId =
        realData.timetable.platforms[trip.stopTimes[trip.stopTimes.length - 1]![0]]!;
      expect(train.headsign).toBe(stationByStopId.get(lastStopId));
      expect(train.headsign).not.toContain(" / SF / ");
    }

    // With one live trip in overlay, hideUnconfirmedRealtime omits unconfirmed realtime-line trips
    // while keeping non-realtime lines (e.g. Grey / OAK).
    const liveYellow = trains.find((t) => t.lineId === "yellow")!;
    const liveOnly = deriveTrainPositions(
      realData,
      { trips: { [liveYellow.tripId]: { tripId: liveYellow.tripId, delaySec: 0 } } },
      { serviceDate, timeSec: 8 * 3600 + 30 * 60 },
      { hideUnconfirmedRealtime: true },
    );
    expect(liveOnly.some((t) => t.tripId === liveYellow.tripId && t.realtime)).toBe(true);
    expect(liveOnly.some((t) => t.lineId === "grey" && !t.realtime)).toBe(true);
    expect(liveOnly.every((t) => t.realtime || t.lineId === "grey")).toBe(true);
  });

  it("handles trips extending past their GTFS shape (Yellow -> MLBR) via linear fallback", () => {
    // Dynamically locate a route "1" trip whose last stop is MLBR (where 001A_shp ends at SFIA)
    const mlbrPlatIndices = new Set(
      realData.stations
        .find((s) => s.id === "MLBR")!
        .platforms.map((p) => realData.timetable.platforms.indexOf(p.stopId)),
    );
    const activeCalIds = new Set(Object.keys(realData.timetable.services));
    const lateYellow = realData.timetable.trips.find(
      (t) =>
        t.routeId === "1" &&
        activeCalIds.has(t.serviceId) &&
        mlbrPlatIndices.has(t.stopTimes[t.stopTimes.length - 1]![0]),
    );
    expect(lateYellow).toBeDefined();

    // Find a date where that specific trip runs
    const cal = realData.timetable.services[lateYellow!.serviceId]!;
    let validDate = cal.added[0] ?? cal.startDate;
    for (let d = 0; d < 14; d++) {
      const cand = shiftGtfsDate(cal.startDate, d);
      if (isServiceActiveOnDate(cal, cand)) {
        validDate = cand;
        break;
      }
    }

    const lastIdx = lateYellow!.stopTimes.length - 1;
    const depPrev = lateYellow!.stopTimes[lastIdx - 1]![2];
    const arrMlbr = lateYellow!.stopTimes[lastIdx]![1];
    const midTime = Math.floor((depPrev + arrMlbr) / 2);

    const pos = deriveTrainPosition(realData, EMPTY_OVERLAY, lateYellow!.id, {
      serviceDate: validDate,
      timeSec: midTime,
    });
    expect(pos).not.toBeNull();
    expect(pos!.nextStationId).toBe("MLBR");
    expect(pos!.status).toBe("IN_TRANSIT");
    expect(Number.isFinite(pos!.lat)).toBe(true);
    expect(Number.isFinite(pos!.lng)).toBe(true);
    expect(pos!.progress).toBeGreaterThan(0);
    expect(pos!.progress).toBeLessThan(1);
  });

  it("falls back to the route's longest shape when a trip's GTFS shapeId is missing", () => {
    // Synthetic check: cloning B-W-04 without shapeId still follows curved route 11 shape shp_11
    const base = createSyntheticData();
    const bwTrip = base.timetable.trips.find((t) => t.id === "B-W-04")!;
    const modData = {
      ...base,
      timetable: {
        ...base.timetable,
        trips: [...base.timetable.trips, { ...bwTrip, id: "B-W-04-NOSHAPE", shapeId: undefined }],
      },
    };
    const pos = deriveTrainPosition(modData, EMPTY_OVERLAY, "B-W-04-NOSHAPE", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30600,
    });
    expect(pos).not.toBeNull();
    // Same curved midpoint as B-W-04 (straight-line chord midpoint would be ~37.75095)
    expect(pos!.lat).toBeGreaterThan(37.76);
  });

  it("returns upcomingStops while a train dwells at its first station between arrivalSec and departureSec", () => {
    const base = createSyntheticData();
    const orig = base.timetable.trips.find((t) => t.id === "Y-S-04")!;
    const first = orig.stopTimes[0]!;
    const dwellingTrip = {
      ...orig,
      id: "Y-S-04-DWELL",
      stopTimes: [
        [first[0], first[1] - 120, first[2]] as [number, number, number],
        ...orig.stopTimes.slice(1),
      ],
    };
    const modData = {
      ...base,
      timetable: { ...base.timetable, trips: [...base.timetable.trips, dwellingTrip] },
    };
    const dwellClock = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: first[1] - 60 };
    expect(deriveTrainPosition(modData, EMPTY_OVERLAY, "Y-S-04-DWELL", dwellClock)).not.toBeNull();
    const stops = deriveUpcomingStops(modData, EMPTY_OVERLAY, "Y-S-04-DWELL", dwellClock);
    expect(stops).not.toBeNull();
    expect(stops!.length).toBe(orig.stopTimes.length - 1);
  });

  it("reflects held departureDelaySec on AT_STATION trains while keeping scheduled layovers at 0", () => {
    const data = createSyntheticData();
    // Y-S-04 arrives/departs ROCK at 28800; when departure slips +300s (held at platform), delaySec is 300.
    const normal = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    })!;
    expect(normal.status).toBe("AT_STATION");
    expect(normal.delaySec).toBe(0);

    const heldAtPlatform = deriveTrainPosition(
      data,
      {
        trips: {
          "Y-S-04": {
            tripId: "Y-S-04",
            stopTimeUpdates: [{ stopIndex: 0, arrivalDelaySec: 0, departureDelaySec: 300 }],
          },
        },
      },
      "Y-S-04",
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 28950 },
    )!;
    expect(heldAtPlatform.status).toBe("AT_STATION");
    expect(heldAtPlatform.nextStationId).toBe("ROCK");
    expect(heldAtPlatform.delaySec).toBe(300);
  });
});

describe("Layer 1A kinematics, dwells, 3-phase berth pin, and non-overtaking", () => {
  const data = createSyntheticData();

  it("models station-tier dwells when arrivalSec === departureSec (30s standard, 36s hub, <=25% span cap)", () => {
    // B-W-04: BAYF (standard) arrives at 30120, next span 960s -> 30s dwell: AT_STATION at +29s, IN_TRANSIT at +31s
    const atBayf = deriveTrainPosition(data, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30120 + 29,
    })!;
    expect(atBayf.status).toBe("AT_STATION");
    expect(atBayf.nextStationId).toBe("BAYF");
    expect(atBayf.speedMps).toBe(0);

    const leftBayf = deriveTrainPosition(data, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30120 + 31,
    })!;
    expect(leftBayf.status).toBe("IN_TRANSIT");
    expect(leftBayf.previousStationId).toBe("BAYF");
    expect(leftBayf.nextStationId).toBe("WOAK");
    expect(leftBayf.speedMps).toBeGreaterThan(0);

    // Y-S-04 at MCAR (busy hub, next span 240s): 36s dwell -> AT_STATION at +35s, IN_TRANSIT at +37s
    const atMcar = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29040 + 35,
    })!;
    expect(atMcar.status).toBe("AT_STATION");
    expect(atMcar.nextStationId).toBe("MCAR");

    const leftMcar = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29040 + 37,
    })!;
    expect(leftMcar.status).toBe("IN_TRANSIT");
    expect(leftMcar.previousStationId).toBe("MCAR");

    // Short 60s adjacent segment caps dwell at <=25% (15s)
    const orig = data.timetable.trips.find((t) => t.id === "Y-S-04")!;
    const shortHopData = {
      ...data,
      timetable: {
        ...data.timetable,
        trips: [
          ...data.timetable.trips,
          {
            ...orig,
            id: "Y-S-SHORT",
            stopTimes: [
              [orig.stopTimes[0]![0], 28800, 28800] as [number, number, number],
              [orig.stopTimes[1]![0], 29040, 29040] as [number, number, number],
              [orig.stopTimes[2]![0], 29100, 29100] as [number, number, number],
              ...orig.stopTimes.slice(3),
            ],
          },
        ],
      },
    };
    expect(
      deriveTrainPosition(shortHopData, EMPTY_OVERLAY, "Y-S-SHORT", {
        serviceDate: SYNTHETIC_WEEKDAY,
        timeSec: 29040 + 14,
      })!.status,
    ).toBe("AT_STATION");
    expect(
      deriveTrainPosition(shortHopData, EMPTY_OVERLAY, "Y-S-SHORT", {
        serviceDate: SYNTHETIC_WEEKDAY,
        timeSec: 29040 + 17,
      })!.status,
    ).toBe("IN_TRANSIT");
  });

  it("Bug 1: follows 3-phase berth/departure rule (no early pin, pin on ETD Leaving or RT stopTimeUpdate[0], release from observedDepartures)", async () => {
    const { serviceClockToEpochSec } = await import("./time");
    // Y-S-04: MCAR arr=29040, dep=29040 (+36s modeled dwell -> 29076), 19TH arr=29280
    const clockMs = (timeSec: number) =>
      new Date(serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec }) * 1000);

    const etdPinned = new Map<string, string>([["Y-S-04", "MCAR"]]);

    // Phase 1: approaching MCAR (29010 < 29040) -> do NOT pin early even when ETD flashes Leaving
    const approaching = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", clockMs(29010), {
      etdPinnedStations: etdPinned,
    })!;
    expect(approaching.status).toBe("IN_TRANSIT");
    expect(approaching.nextStationId).toBe("MCAR");
    expect(approaching.progress).toBeLessThan(1);
    expect(approaching.computedAtMs).toBe(clockMs(29010).getTime());

    // Phase 2a: berthed at MCAR past modeled departure (29180 > 29076) -> ETD pin holds AT_STATION
    const heldByEtd = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", clockMs(29180), {
      etdPinnedStations: etdPinned,
    })!;
    expect(heldByEtd.status).toBe("AT_STATION");
    expect(heldByEtd.nextStationId).toBe("MCAR");
    expect(heldByEtd.progress).toBe(0);
    expect(heldByEtd.speedMps).toBe(0);
    expect(heldByEtd.etaNextSec).toBe(0);

    // Phase 2b: without ETD pin, GTFS-RT retaining MCAR as stopTimeUpdate[0] past departureSec still pins AT_STATION
    const rtRetainedOverlay = {
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          serviceDate: SYNTHETIC_WEEKDAY,
          stopTimeUpdates: [
            { stopIndex: 1, arrivalDelaySec: 0, departureDelaySec: 0 },
            { stopIndex: 2, arrivalDelaySec: 180, departureDelaySec: 180 },
          ],
        },
      },
    };
    const heldByRt = deriveTrainPosition(data, rtRetainedOverlay, "Y-S-04", clockMs(29180))!;
    expect(heldByRt.status).toBe("AT_STATION");
    expect(heldByRt.nextStationId).toBe("MCAR");
    expect(heldByRt.speedMps).toBe(0);

    // Phase 3: observedDepartures clears MCAR at 29191 (offset 11s -> physical pullout at 29180)
    const observed = new Map<string, { stationId: string; departedAtMs: number }>([
      ["Y-S-04", { stationId: "MCAR", departedAtMs: clockMs(29191).getTime() }],
    ]);
    const launched = deriveTrainPosition(data, rtRetainedOverlay, "Y-S-04", clockMs(29210), {
      etdPinnedStations: etdPinned,
      observedDepartures: observed,
      departureClearOffsetSec: 11,
    })!;
    expect(launched.status).toBe("IN_TRANSIT");
    expect(launched.previousStationId).toBe("MCAR");
    expect(launched.nextStationId).toBe("19TH");
    expect(launched.progress).toBeGreaterThan(0);
    expect(launched.progress).toBeLessThan(0.5);
    expect(launched.speedMps).toBeGreaterThan(0);
  });

  it("clamps trailing IN_TRANSIT train >= 220m behind leader on same non-hub segment, excluding passing hubs", async () => {
    const { serviceClockToEpochSec } = await import("./time");
    const clockMs = (timeSec: number) =>
      new Date(serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec }) * 1000);

    // Two southbound trains on WOAK -> EMBR (neither is a passing hub or terminal):
    // Y-S-04 departs WOAK first (observed at 29676) then is held mid-tube (EMBR delayed +600s -> arr 30720).
    // Y-S-FOLLOW departs WOAK 180s later (29856) on time (EMBR arr 30300) and tries to overtake.
    const orig = data.timetable.trips.find((t) => t.id === "Y-S-04")!;
    const followerTrip = {
      ...orig,
      id: "Y-S-FOLLOW",
      stopTimes: orig.stopTimes.map(
        ([pi, arr, dep]) => [pi, arr + 180, dep + 180] as [number, number, number],
      ),
    };
    const modData = {
      ...data,
      timetable: { ...data.timetable, trips: [...data.timetable.trips, followerTrip] },
    };
    const overlay = {
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          delaySec: 1,
          stopTimeUpdates: [{ stopIndex: 4, arrivalDelaySec: 600, departureDelaySec: 600 }],
        },
        "Y-S-FOLLOW": { tripId: "Y-S-FOLLOW", delaySec: 0 },
      },
    };
    const observed = new Map([
      ["Y-S-04", { stationId: "WOAK", departedAtMs: clockMs(29676 + 11).getTime() }],
    ]);
    const trains = deriveTrainPositions(modData, overlay, clockMs(30150), {
      observedDepartures: observed,
    });
    const leader = trains.find((t) => t.tripId === "Y-S-04")!;
    const follower = trains.find((t) => t.tripId === "Y-S-FOLLOW")!;
    expect(leader.status).toBe("IN_TRANSIT");
    expect(leader.previousStationId).toBe("WOAK");
    expect(leader.nextStationId).toBe("EMBR");
    expect(follower.status).toBe("IN_TRANSIT");
    expect(follower.previousStationId).toBe("WOAK");
    expect(follower.nextStationId).toBe("EMBR");
    expect(follower.progress).toBeLessThan(leader.progress);

    // On a terminal / passing hub approach (EMBR -> DALY), overtaking is NOT clamped
    const dalyOverlay = {
      trips: {
        "Y-S-04": { tripId: "Y-S-04", delaySec: 360 },
        "Y-S-FOLLOW": { tripId: "Y-S-FOLLOW", delaySec: 0 },
      },
    };
    const atDalyApproach = deriveTrainPositions(modData, dalyOverlay, clockMs(30800));
    const leaderDaly = atDalyApproach.find((t) => t.tripId === "Y-S-04")!;
    const followerDaly = atDalyApproach.find((t) => t.tripId === "Y-S-FOLLOW")!;
    expect(leaderDaly.nextStationId).toBe("DALY");
    expect(followerDaly.nextStationId).toBe("DALY");
    expect(followerDaly.progress).toBeGreaterThan(leaderDaly.progress);

    // Cross-line opposing directionId (directionId: 0 vs 1) on same directed hop WOAK -> EMBR MUST clamp
    const crossDirTrip = {
      ...followerTrip,
      id: "CROSS-DIR-0",
      directionId: 0 as const,
      routeId: "2", // route 2 has directionId: 0
    };
    const crossData = {
      ...modData,
      timetable: { ...modData.timetable, trips: [...modData.timetable.trips, crossDirTrip] },
    };
    const crossTrains = deriveTrainPositions(
      crossData,
      {
        trips: {
          "Y-S-04": overlay.trips["Y-S-04"]!,
          "CROSS-DIR-0": { tripId: "CROSS-DIR-0", delaySec: 0 },
        },
      },
      clockMs(30150),
      { observedDepartures: observed },
    );
    const crossLeader = crossTrains.find((t) => t.tripId === "Y-S-04")!;
    const crossFollower = crossTrains.find((t) => t.tripId === "CROSS-DIR-0")!;
    expect(crossFollower.progress).toBeLessThan(crossLeader.progress);
  });

  it("handles penultimate-stop holds past last.arrivalSec, pre-arrival observedDep guards, and stale downstream compression", async () => {
    const { serviceClockToEpochSec } = await import("./time");
    const clockMs = (timeSec: number) =>
      new Date(serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec }) * 1000);

    // Y-S-04 penultimate stop is EMBR (arr 30120, modeled dep 30156), last stop DALY (arr 30900).
    // Held at EMBR at 30950 (> 30900) via ETD pin -> stays AT_STATION at EMBR instead of returning null.
    const etdPin = new Map([["Y-S-04", "EMBR"]]);
    const heldPastEnd = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", clockMs(30950), {
      etdPinnedStations: etdPin,
    });
    expect(heldPastEnd).not.toBeNull();
    expect(heldPastEnd!.status).toBe("AT_STATION");
    expect(heldPastEnd!.nextStationId).toBe("EMBR");

    // Pre-arrival observedDeparture (before MCAR arr 29040) must NOT disable subsequent hold pinning at MCAR
    const bogusEarlyObs = new Map([
      ["Y-S-04", { stationId: "MCAR", departedAtMs: clockMs(29020 + 11).getTime() }],
    ]);
    const pinnedAfterFlicker = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", clockMs(29180), {
      etdPinnedStations: new Map([["Y-S-04", "MCAR"]]),
      observedDepartures: bogusEarlyObs,
    });
    expect(pinnedAfterFlicker?.status).toBe("AT_STATION");
    expect(pinnedAfterFlicker?.nextStationId).toBe("MCAR");

    // Stale downstream effArr only 5s after observedDepSec on a 240s hop (MCAR->19TH) must expand, not warp at 80 mph
    const obsAt29275 = new Map([
      ["Y-S-04", { stationId: "MCAR", departedAtMs: clockMs(29275 + 11).getTime() }],
    ]);
    const released = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", clockMs(29285), {
      observedDepartures: obsAt29275,
      departureClearOffsetSec: 11,
    });
    expect(released).not.toBeNull();
    expect(released!.status).toBe("IN_TRANSIT");
    expect(released!.previousStationId).toBe("MCAR");
    expect(released!.nextStationId).toBe("19TH");
    expect(released!.speedMps!).toBeLessThan(31);
  });
});

describe("Layer 2A calibrated segment profiles and timetable-padding compensation", () => {
  const data = createSyntheticData();

  it("keeps live/per-line baseMotion curves for log-calibrated profiles and overrides curve only for gps-calibrated", () => {
    // B-W-04: BAYF arr/dep=30120 (equal -> Layer 1 defaults to 30s), WOAK arr=31080 (960s span).
    // With calibrated originDwellSec=45 and custom linear curve on BAYF->WOAK:
    const customCurve = Array.from({ length: 21 }, (_, i) => Number((i / 20).toFixed(4)));
    const logCalibratedData = {
      ...data,
      segmentProfiles: {
        generatedAt: "2026-12-06T00:00:00Z",
        segments: {
          "BAYF->WOAK": {
            medianRunSec: 960,
            scheduledRunSec: 960,
            originDwellSec: 45,
            curve: customCurve,
            samples: 12,
            source: "log-calibrated" as const,
          },
          // samples < 3 must be ignored (fallback to Layer 1 36s hub dwell at MCAR)
          "MCAR->19TH": {
            medianRunSec: 120,
            scheduledRunSec: 240,
            originDwellSec: 10,
            curve: customCurve,
            samples: 2,
            source: "physics" as const,
          },
        },
      },
    };

    // At 30120 + 40s: Layer 1 (30s) would be IN_TRANSIT; calibrated (45s) stays AT_STATION
    const stillDwelling = deriveTrainPosition(logCalibratedData, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30120 + 40,
    })!;
    expect(stillDwelling.status).toBe("AT_STATION");
    expect(stillDwelling.nextStationId).toBe("BAYF");

    // At halfway through moving segment (30165 + 457.5 = 30622.5 -> timeFrac = 0.5):
    // log-calibrated keeps Layer 1 asymmetric ATO baseMotion.curve (> 0.53) instead of customCurve (0.50)
    const halfwayLog = deriveTrainPosition(logCalibratedData, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30165 + (31080 - 30165) * 0.5,
    })!;
    expect(halfwayLog.status).toBe("IN_TRANSIT");
    expect(halfwayLog.progress).toBeGreaterThan(0.53);

    // gps-calibrated applies profile.curve (0.50 on custom linear curve)
    const gpsCalibratedData = {
      ...logCalibratedData,
      segmentProfiles: {
        generatedAt: "2026-12-06T00:00:00Z",
        segments: {
          "BAYF->WOAK": {
            ...logCalibratedData.segmentProfiles.segments["BAYF->WOAK"],
            source: "gps-calibrated" as const,
          },
        },
      },
    };
    const halfwayGps = deriveTrainPosition(gpsCalibratedData, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30165 + (31080 - 30165) * 0.5,
    })!;
    expect(halfwayGps.status).toBe("IN_TRANSIT");
    expect(halfwayGps.progress).toBeCloseTo(0.5, 2);

    // Explicit GTFS/RT hold (departureDelaySec: 180 > arrival) still holds past calibrated 45s
    const rtHold = deriveTrainPosition(
      logCalibratedData,
      {
        trips: {
          "B-W-04": {
            tripId: "B-W-04",
            stopTimeUpdates: [{ stopIndex: 1, arrivalDelaySec: 0, departureDelaySec: 180 }],
          },
        },
      },
      "B-W-04",
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30120 + 100 },
    )!;
    expect(rtHold.status).toBe("AT_STATION");

    // samples: 2 (< 3) on MCAR->19TH falls back to Layer 1 hub dwell (36s, so +35s is still AT_STATION)
    const lowSamplesMcar = deriveTrainPosition(logCalibratedData, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29040 + 35,
    })!;
    expect(lowSamplesMcar.status).toBe("AT_STATION");
  });

  it("dispatches WOAK->12TH differently for Yellow vs Red lines on real BART data", () => {
    const realData = getRealBartStaticData();
    const serviceDate = findActiveServiceDate(realData);
    const activeCalIds = new Set(
      Object.entries(realData.timetable.services)
        .filter(([, cal]) => isServiceActiveOnDate(cal, serviceDate))
        .map(([id]) => id),
    );
    const woakPlats = new Set(
      realData.stations
        .find((s) => s.id === "WOAK")!
        .platforms.map((p) => realData.timetable.platforms.indexOf(p.stopId)),
    );
    const twelfthPlats = new Set(
      realData.stations
        .find((s) => s.id === "12TH")!
        .platforms.map((p) => realData.timetable.platforms.indexOf(p.stopId)),
    );
    const findWoakTo12th = (lineId: string) => {
      const routeIds = new Set(
        realData.lines.find((l) => l.id === lineId)!.routes.map((r) => r.routeId),
      );
      for (const trip of realData.timetable.trips) {
        if (!routeIds.has(trip.routeId) || !activeCalIds.has(trip.serviceId)) continue;
        for (let i = 0; i < trip.stopTimes.length - 1; i++) {
          if (woakPlats.has(trip.stopTimes[i]![0]) && twelfthPlats.has(trip.stopTimes[i + 1]![0])) {
            return { trip, woakIdx: i };
          }
        }
      }
      return undefined;
    };

    const y = findWoakTo12th("yellow")!;
    const r = findWoakTo12th("red")!;
    expect(y).toBeDefined();
    expect(r).toBeDefined();

    // Clone Yellow's trip onto a Red routeId so both share identical stopTimes/effectiveSpan,
    // isolating the lineId dispatch from GTFS timetable differences (180s Red vs 300s Yellow).
    const redRouteId = realData.lines.find((l) => l.id === "red")!.routes[0]!.routeId;
    const clonedRedTrip = { ...y.trip, id: "WOAK-12TH-RED-CLONE", routeId: redRouteId };
    const cloneData = {
      ...realData,
      timetable: {
        ...realData.timetable,
        trips: [...realData.timetable.trips, clonedRedTrip],
      },
    };
    const dep = y.trip.stopTimes[y.woakIdx]![2];
    const arr = y.trip.stopTimes[y.woakIdx + 1]![1];
    const evalTime = dep + (arr - dep) * 0.65;

    const yPos = deriveTrainPosition(cloneData, EMPTY_OVERLAY, y.trip.id, {
      serviceDate,
      timeSec: evalTime,
    })!;
    const rPos = deriveTrainPosition(cloneData, EMPTY_OVERLAY, clonedRedTrip.id, {
      serviceDate,
      timeSec: evalTime,
    })!;
    expect(yPos.previousStationId).toBe("WOAK");
    expect(yPos.nextStationId).toBe("12TH");
    expect(rPos.previousStationId).toBe("WOAK");
    expect(rPos.nextStationId).toBe("12TH");
    // At 65%, Yellow cruises CX at 15.4 m/s (scaled) while Red is inside the 7.2 m/s C1 curve
    expect(yPos.speedMps!).toBeGreaterThan(rPos.speedMps! + 3);
    expect(rPos.progress).toBeGreaterThan(yPos.progress);
  });

  it("applies bounded timetable-padding compensation and clamps progress <= 0.98 until arrival", () => {
    // B-W-04: BAYF dep=30150 (with calibrated originDwellSec: 30), WOAK arr=31080 -> scheduledSpan=930s.
    // Suppose empirical medianRunSec is 744s (20% faster due to timetable padding), with samples: 25 (full confidence).
    const linearCurve = Array.from({ length: 21 }, (_, i) => i / 20);
    const paddedData = {
      ...data,
      segmentProfiles: {
        generatedAt: "2026-12-06T00:00:00Z",
        segments: {
          "BAYF->WOAK": {
            medianRunSec: 744,
            scheduledRunSec: 930,
            originDwellSec: 30,
            curve: linearCurve,
            samples: 25,
            source: "gps-calibrated" as const,
          },
        },
      },
    };

    // At 372s into the 930s scheduled segment (50% of 744s effectiveSpan, vs only 40% of 930s):
    const mid = deriveTrainPosition(paddedData, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30150 + 372,
    })!;
    expect(mid.status).toBe("IN_TRANSIT");
    expect(mid.progress).toBeCloseTo(0.5, 2);

    // At 800s into the 930s segment (past 744s effectiveSpan, before 930s arrival):
    // progress MUST be strictly clamped <= 0.98 until arrSec clears!
    const nearEnd = deriveTrainPosition(paddedData, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30150 + 800,
    })!;
    expect(nearEnd.status).toBe("IN_TRANSIT");
    expect(nearEnd.nextStationId).toBe("WOAK");
    expect(nearEnd.progress).toBeLessThanOrEqual(0.98);
    expect(nearEnd.progress).toBe(0.98);
    expect(nearEnd.speedMps).toBe(0);

    // Once arrSec (31080) arrives, train transitions cleanly to AT_STATION at WOAK
    const arrived = deriveTrainPosition(paddedData, EMPTY_OVERLAY, "B-W-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 31080,
    })!;
    expect(arrived.status).toBe("AT_STATION");
    expect(arrived.nextStationId).toBe("WOAK");

    // Active mid-segment downstream delay (+300s at WOAK) must NOT compress span via padding compensation
    const midDelayed = deriveTrainPosition(
      paddedData,
      {
        trips: {
          "B-W-04": {
            tripId: "B-W-04",
            stopTimeUpdates: [{ stopIndex: 2, arrivalDelaySec: 300, departureDelaySec: 300 }],
          },
        },
      },
      "B-W-04",
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30150 + 372 },
    )!;
    expect(midDelayed.status).toBe("IN_TRANSIT");
    expect(midDelayed.progress).toBeLessThan(0.4);
  });
});

describe("Observed-departure downstream cascade and effective delaySec regressions", () => {
  const data = createSyntheticData();

  it("cascades observedDepartures monotonically so trains never teleport onto stale downstream stops and surfaces real delaySec", async () => {
    const { serviceClockToEpochSec } = await import("./time");
    const clockMs = (timeSec: number) =>
      new Date(serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec }) * 1000);

    // Y-S-04: MCAR (29040), 19TH (29280), WOAK (29640..29676 with 36s hub dwell).
    // Held at MCAR and physically released at 29610 while BART RT feed stays frozen at +0s/+130s.
    // Evaluate at timeSec = 29650 (inside stale WOAK dwell [29640, 29676]!).
    const obsAt29610 = new Map([
      ["Y-S-04", { stationId: "MCAR", departedAtMs: clockMs(29610 + 11).getTime() }],
    ]);
    const staleOverlay: RealtimeOverlay = {
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          stopTimeUpdates: [
            { stopIndex: 2, arrivalDelaySec: 130, departureDelaySec: 130 },
            { stopIndex: 3, arrivalDelaySec: 0, departureDelaySec: 0 },
          ],
        },
      },
    };

    const pos = deriveTrainPosition(data, staleOverlay, "Y-S-04", clockMs(29650), {
      observedDepartures: obsAt29610,
      departureClearOffsetSec: 11,
    })!;
    expect(pos.status).toBe("IN_TRANSIT");
    expect(pos.previousStationId).toBe("MCAR");
    expect(pos.nextStationId).toBe("19TH");
    // Cascaded 19TH arrival is 29610 + 240 = 29850 vs scheduled 29280 -> +570s late (not frozen +130s)
    expect(pos.delaySec).toBeGreaterThanOrEqual(570);

    // Held AT_STATION via ETD pin past scheduled departure also surfaces live elapsed lateness
    const pinnedHeld = deriveTrainPosition(data, staleOverlay, "Y-S-04", clockMs(29520), {
      etdPinnedStations: new Map([["Y-S-04", "MCAR"]]),
    })!;
    expect(pinnedHeld.status).toBe("AT_STATION");
    expect(pinnedHeld.nextStationId).toBe("MCAR");
    expect(pinnedHeld.delaySec).toBeGreaterThanOrEqual(480);
  });

  it("keeps observedDepSec anchored when downstream delay back-propagates past already-departed stop", async () => {
    const { serviceClockToEpochSec } = await import("./time");
    const clockMs = (timeSec: number) =>
      new Date(serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec }) * 1000);

    // Y-S-04: MCAR (stopIndex 1, sched 29040), 19TH (stopIndex 2, sched 29280).
    // Train physically departed MCAR at 29110 (observedDepartures cleared stop 1 at 29110 + 11s),
    // and GTFS-RT already dropped MCAR so firstRemainingStu is 19TH (stopIndex 2).
    // When 19TH delay bumps from +40s to +95s (effArr[MCAR] back-propagates to 29040+95 = 29135 > 29110),
    // progress at 29160 MUST stay anchored to 29110 (NOT jump backward toward 0!).
    const obsAt29110 = new Map([
      ["Y-S-04", { stationId: "MCAR", departedAtMs: clockMs(29110 + 11).getTime() }],
    ]);
    const beforeBump = deriveTrainPosition(
      data,
      {
        trips: {
          "Y-S-04": {
            tripId: "Y-S-04",
            stopTimeUpdates: [{ stopIndex: 2, arrivalDelaySec: 40, departureDelaySec: 40 }],
          },
        },
      },
      "Y-S-04",
      clockMs(29150),
      { observedDepartures: obsAt29110, departureClearOffsetSec: 11 },
    )!;
    const afterBump = deriveTrainPosition(
      data,
      {
        trips: {
          "Y-S-04": {
            tripId: "Y-S-04",
            stopTimeUpdates: [{ stopIndex: 2, arrivalDelaySec: 95, departureDelaySec: 95 }],
          },
        },
      },
      "Y-S-04",
      clockMs(29160),
      { observedDepartures: obsAt29110, departureClearOffsetSec: 11 },
    )!;
    expect(beforeBump.status).toBe("IN_TRANSIT");
    expect(afterBump.status).toBe("IN_TRANSIT");
    expect(afterBump.previousStationId).toBe("MCAR");
    expect(afterBump.nextStationId).toBe("19TH");
    // Without anchoring observedDepSec against back-propagation, afterBump snapped back to AT_STATION (0)
    expect(afterBump.progress).toBeGreaterThan(0.1);
  });

  it("Bug 4: pins AT_STATION on single-tracking platform swaps and ignores out-of-order STUs", async () => {
    const { serviceClockToEpochSec } = await import("./time");
    const clockMs = (timeSec: number) =>
      new Date(serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec }) * 1000);

    // Y-S-04 expects EMBR M16-1 at 30120 (stopIndex 4). Single-tracking reports M16-2 at +60s past departure (30220).
    const platformSwapOverlay = {
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          stopTimeUpdates: [
            { stopId: "M16-2", arrivalDelaySec: 0, departureDelaySec: 0 },
            { stopId: "M90-1", arrivalDelaySec: 0, departureDelaySec: 0 },
          ],
        },
      },
    };
    const heldOnSwap = deriveTrainPosition(data, platformSwapOverlay, "Y-S-04", clockMs(30220))!;
    expect(heldOnSwap.status).toBe("AT_STATION");
    expect(heldOnSwap.nextStationId).toBe("EMBR");
    expect(heldOnSwap.speedMps).toBe(0);

    // BART sends out-of-order STUs [19TH (stopIndex 2), MCAR (stopIndex 1)] at 29120 (> MCAR sched dep 29076).
    // Earliest stopIndex is MCAR so it must stay AT_STATION MCAR.
    const outOfOrderOverlay = {
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          stopTimeUpdates: [
            { stopId: "K20-1", arrivalDelaySec: 60, departureDelaySec: 60 },
            { stopId: "K30-4", arrivalDelaySec: 0, departureDelaySec: 0 },
          ],
        },
      },
    };
    const heldOutOfOrder = deriveTrainPosition(data, outOfOrderOverlay, "Y-S-04", clockMs(29120))!;
    expect(heldOutOfOrder.status).toBe("AT_STATION");
    expect(heldOutOfOrder.nextStationId).toBe("MCAR");
    expect(heldOutOfOrder.speedMps).toBe(0);
  });

  it("uses route.directionId so northbound MLBR->SFIA trips (trip.directionId=1) do not trigger southbound Yellow delays", async () => {
    const realData = getRealBartStaticData();
    const idx = getTransitIndex(realData);
    const { serviceClockToEpochSec } = await import("./time");
    // Check Sunday first (full-day SFO/MLBR shuttle), falling back to weekday (evening shuttle)
    const serviceDate = findActiveServiceDate(realData, 0);

    // BART GTFS tags route-2 MLBR->SFIA shuttle trips with trip.directionId === 1 while route.directionId === 0
    const shuttle = realData.timetable.trips.find((t) => {
      const route = idx.routeById.get(t.routeId);
      const first = idx.platformByIndex[t.stopTimes[0]![0]]?.stationId;
      const last = idx.platformByIndex[t.stopTimes.at(-1)![0]]?.stationId;
      return (
        isServiceActiveOnDate(realData.timetable.services[t.serviceId]!, serviceDate) &&
        route?.lineId === "yellow" &&
        route.directionId === 0 &&
        t.directionId === 1 &&
        first === "MLBR" &&
        last === "SFIA"
      );
    });
    expect(shuttle).toBeDefined();

    // Find a southbound ANTC->SFIA trip overlapping the shuttle's delayed window
    const shuttleStart = shuttle!.stopTimes[0]![2];
    const activeTimeSec = shuttleStart + 360;
    const southTrip = realData.timetable.trips.find((t) => {
      const route = idx.routeById.get(t.routeId);
      const first = idx.platformByIndex[t.stopTimes[0]![0]]?.stationId;
      const last = idx.platformByIndex[t.stopTimes.at(-1)![0]]?.stationId;
      return (
        isServiceActiveOnDate(realData.timetable.services[t.serviceId]!, serviceDate) &&
        route?.lineId === "yellow" &&
        route.directionId === 1 &&
        first === "ANTC" &&
        last === "SFIA" &&
        t.stopTimes[0]![2] <= activeTimeSec - 300 &&
        t.stopTimes.at(-1)![1] >= activeTimeSec - 300
      );
    });
    expect(southTrip).toBeDefined();

    const now = new Date(serviceClockToEpochSec({ serviceDate, timeSec: activeTimeSec }) * 1000);
    const overlay: RealtimeOverlay = {
      updatedAtMs: now.getTime(),
      trips: {
        [shuttle!.id]: { tripId: shuttle!.id, serviceDate, delaySec: 300 },
        [southTrip!.id]: { tripId: southTrip!.id, serviceDate, delaySec: 300 },
      },
    };
    const trains = deriveTrainPositions(realData, overlay, now, { hideUnconfirmedRealtime: true });
    const shuttlePos = trains.find((t) => t.tripId === shuttle!.id);
    expect(shuttlePos).toBeDefined();
    expect(shuttlePos!.directionId).toBe(0);

    const disruptions = deriveDisruptions(realData, overlay, { now, trains, liveFresh: true });
    const delayedSouth = disruptions.filter((d) => d.kind === "delayed" && d.lineId === "yellow");
    expect(delayedSouth).toEqual([]);
  });

  it("derives additive positionBasis for scheduled, rt-physics, rt-calibrated, and etd-pinned states", () => {
    // 1. Scheduled (empty overlay)
    const sched = deriveTrainPosition(data, EMPTY_OVERLAY, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29100,
    })!;
    expect(sched.realtime).toBe(false);
    expect(sched.approximate).toBe(true);
    expect(sched.positionBasis).toBe("scheduled");

    // 2. Live RT on uncalibrated segment (no segmentProfiles on synthetic data) -> rt-physics
    const liveOverlay: RealtimeOverlay = {
      updatedAtMs: 1_000,
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          serviceDate: SYNTHETIC_WEEKDAY,
          stopTimeUpdates: [{ stopId: "K20-1", arrivalDelaySec: 0, departureDelaySec: 0 }],
        },
      },
    };
    const rtPhys = deriveTrainPosition(data, liveOverlay, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29100,
    })!;
    expect(rtPhys.realtime).toBe(true);
    expect(rtPhys.approximate).toBe(true);
    expect(rtPhys.positionBasis).toBe("rt-physics");

    // 3. Live RT on calibrated segment (samples >= 3) -> rt-calibrated
    const linearCurve = Array.from({ length: 21 }, (_, i) => i / 20);
    const calibratedData = {
      ...data,
      segmentProfiles: {
        generatedAt: "2026-12-06T00:00:00Z",
        segments: {
          "MCAR->19TH": {
            medianRunSec: 120,
            scheduledRunSec: 120,
            originDwellSec: 30,
            curve: linearCurve,
            samples: 10,
            source: "log-calibrated" as const,
          },
        },
      },
    };
    const rtCal = deriveTrainPosition(calibratedData, liveOverlay, "Y-S-04", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 29100,
    })!;
    expect(rtCal.realtime).toBe(true);
    expect(rtCal.approximate).toBe(true);
    expect(rtCal.positionBasis).toBe("rt-calibrated");

    // 4. Held at station by ETD "Leaving" pin -> etd-pinned
    const etdPinned = deriveTrainPosition(
      calibratedData,
      liveOverlay,
      "Y-S-04",
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29085 },
      { etdPinnedStations: new Map([["Y-S-04", "MCAR"]]) },
    )!;
    expect(etdPinned.status).toBe("AT_STATION");
    expect(etdPinned.realtime).toBe(true);
    expect(etdPinned.approximate).toBe(true);
    expect(etdPinned.positionBasis).toBe("etd-pinned");
  });

  it("synthesizes live positions, upcoming stops, and line-health counts for unscheduled ADDED trips with strict guards", () => {
    const addedMidOverlay: RealtimeOverlay = {
      updatedAtMs: 30_000_000,
      trips: {
        "113170410": {
          tripId: "113170410",
          serviceDate: SYNTHETIC_WEEKDAY,
          added: true,
          delaySec: 60,
          stopTimeUpdates: [
            { stopId: "C20-1", arrivalTimeSec: 29_970, departureTimeSec: 29_980, arrivalDelaySec: 60, departureDelaySec: 60 },
            { stopId: "K30-4", arrivalTimeSec: 30_100, departureTimeSec: 30_120, arrivalDelaySec: 60, departureDelaySec: 60 },
            { stopId: "K20-1", arrivalTimeSec: 30_280, departureTimeSec: 30_300, arrivalDelaySec: 60, departureDelaySec: 60 },
            { stopId: "M16-1", arrivalTimeSec: 30_700, departureTimeSec: 30_720, arrivalDelaySec: 60, departureDelaySec: 60 },
            { stopId: "M90-1", arrivalTimeSec: 31_200, departureTimeSec: 31_200, arrivalDelaySec: 60, departureDelaySec: 60 },
          ],
        },
      },
    };

    const clockMid = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30_020 };
    const positions = deriveTrainPositions(data, addedMidOverlay, clockMid);
    const addedPos = positions.find((p) => p.tripId === "113170410");
    expect(addedPos).toBeDefined();
    expect(addedPos!.realtime).toBe(true);
    expect(addedPos!.lineId).toBe("yellow");
    expect(addedPos!.directionId).toBe(1);
    expect(addedPos!.headsign).toBe("Daly City");
    // While C20-1 remains stopTimeUpdates[0] past departure, 3-phase berth pin holds at ROCK until observed or dropped
    expect(addedPos!.status).toBe("AT_STATION");
    expect(addedPos!.nextStationId).toBe("ROCK");

    const singlePos = deriveTrainPosition(data, addedMidOverlay, "113170410", clockMid);
    expect(singlePos).toEqual(addedPos);

    // Passing observedDepartures for ROCK releases it immediately into IN_TRANSIT ROCK -> MCAR
    const obsClearedMs =
      serviceClockToEpochSec({ serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30_020 }) * 1000;
    const obsCleared = new Map([["113170410", { stationId: "ROCK", departedAtMs: obsClearedMs }]]);
    const inTransitPos = deriveTrainPosition(
      data,
      addedMidOverlay,
      "113170410",
      { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30_030 },
      { observedDepartures: obsCleared, departureClearOffsetSec: 10 },
    );
    expect(inTransitPos?.status).toBe("IN_TRANSIT");
    expect(inTransitPos?.previousStationId).toBe("ROCK");
    expect(inTransitPos?.nextStationId).toBe("MCAR");
    expect(inTransitPos!.progress).toBeGreaterThan(0);
    expect(inTransitPos!.progress).toBeLessThan(1);

    const upcoming = deriveUpcomingStops(data, addedMidOverlay, "113170410", clockMid);
    expect(upcoming).not.toBeNull();
    expect(upcoming!.map((s) => s.stationId)).toEqual(["MCAR", "19TH", "EMBR", "DALY"]);

    // When feed drops departed ROCK so first live STU is MCAR (+60s away), approach-window keeps tracking
    const approachOverlay: RealtimeOverlay = {
      updatedAtMs: 30_000_000,
      trips: {
        "113170410": {
          tripId: "113170410",
          serviceDate: SYNTHETIC_WEEKDAY,
          added: true,
          stopTimeUpdates: [
            { stopId: "K30-4", arrivalTimeSec: 30_100, departureTimeSec: 30_120 },
            { stopId: "K20-1", arrivalTimeSec: 30_280, departureTimeSec: 30_300 },
            { stopId: "M16-1", arrivalTimeSec: 30_700, departureTimeSec: 30_720 },
            { stopId: "M90-1", arrivalTimeSec: 31_200, departureTimeSec: 31_200 },
          ],
        },
      },
    };
    const approachPos = deriveTrainPosition(data, approachOverlay, "113170410", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30_040,
    });
    expect(approachPos).toBeDefined();
    expect(approachPos!.status).toBe("IN_TRANSIT");
    expect(approachPos!.previousStationId).toBe("ROCK");
    expect(approachPos!.nextStationId).toBe("MCAR");
    const approachUpcoming = deriveUpcomingStops(data, approachOverlay, "113170410", {
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 30_040,
    });
    expect(approachUpcoming?.map((s) => s.stationId)).toEqual(["MCAR", "19TH", "EMBR", "DALY"]);

    // Progress must advance monotonically across typicalHopSec (240s) boundary without jumping backward
    const approachLeadTimes = [30_100 - 300, 30_100 - 250, 30_100 - 230, 30_100 - 90];
    const approachProgresses = approachLeadTimes.map(
      (t) =>
        deriveTrainPosition(data, approachOverlay, "113170410", {
          serviceDate: SYNTHETIC_WEEKDAY,
          timeSec: t,
        })!.progress,
    );
    for (let i = 1; i < approachProgresses.length; i++) {
      expect(approachProgresses[i]!).toBeGreaterThanOrEqual(approachProgresses[i - 1]!);
    }

    // Guards: reject 1-stop, expired, far-future, garbled, and unmatched non-ADDED (eBART) trips
    const guardOverlay: RealtimeOverlay = {
      updatedAtMs: 30_000_000,
      unmatchedStopIds: ["R60-1"],
      trips: {
        "1-stop": {
          tripId: "1-stop",
          serviceDate: SYNTHETIC_WEEKDAY,
          added: true,
          stopTimeUpdates: [{ stopId: "K30-4", arrivalTimeSec: 30_050 }],
        },
        expired: {
          tripId: "expired",
          serviceDate: SYNTHETIC_WEEKDAY,
          added: true,
          stopTimeUpdates: [
            { stopId: "K30-4", arrivalTimeSec: 29_000, departureTimeSec: 29_020 },
            { stopId: "K20-1", arrivalTimeSec: 29_200, departureTimeSec: 29_200 },
          ],
        },
        "far-future": {
          tripId: "far-future",
          serviceDate: SYNTHETIC_WEEKDAY,
          added: true,
          stopTimeUpdates: [
            { stopId: "K30-4", arrivalTimeSec: 34_000, departureTimeSec: 34_020 },
            { stopId: "K20-1", arrivalTimeSec: 34_200, departureTimeSec: 34_200 },
          ],
        },
        "non-added-unmatched": {
          tripId: "non-added-unmatched",
          serviceDate: SYNTHETIC_WEEKDAY,
          stopTimeUpdates: [
            { stopId: "R60-1", arrivalTimeSec: 30_000, departureTimeSec: 30_010 },
            { stopId: "K30-4", arrivalTimeSec: 30_300, departureTimeSec: 30_300 },
          ],
        },
      },
    };
    const guarded = deriveTrainPositions(data, guardOverlay, clockMid);
    expect(guarded.find((p) => p.tripId === "1-stop")).toBeUndefined();
    expect(guarded.find((p) => p.tripId === "expired")).toBeUndefined();
    expect(guarded.find((p) => p.tripId === "far-future")).toBeUndefined();
    expect(guarded.find((p) => p.tripId === "non-added-unmatched")).toBeUndefined();

    // deriveLineHealth includes active synthesized ADDED trains
    const health = deriveLineHealth(data, addedMidOverlay, clockMid);
    const yellowHealth = health.find((h) => h.lineId === "yellow")!;
    expect(yellowHealth.activeTrains).toBeGreaterThanOrEqual(1);
  });
});
