import { describe, expect, it } from "vitest";

import { getActiveResolvedTrips, getTransitIndex } from "./index-data";
import { resolveDeparture, resolveDepartures } from "./resolve";
import {
  createSyntheticData,
  findActiveServiceDate,
  getRealBartStaticData,
  SYNTHETIC_WEEKDAY,
} from "./test-fixtures";
import { EMPTY_OVERLAY } from "./types";

describe("resolveDeparture / resolveDepartures (synthetic fixtures)", () => {
  const data = createSyntheticData();

  it('matches exact scheduled departures, "Leaving" (0 min), and destination names', () => {
    // Y-S-04 leaves ROCK at 28800 (08:00), MCAR at 29040, EMBR at 30120, DALY at 30900
    const leaving = resolveDeparture(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 30120 },
      estimate: {
        minutes: 0,
        platformCode: "1",
        destinationStationId: "DALY",
        lineId: "yellow",
      },
    });
    expect(leaving).not.toBeNull();
    expect(leaving!.tripId).toBe("Y-S-04");
    expect(leaving!.platformMatched).toBe(true);
    expect(leaving!.timeDiffSec).toBe(0);
    expect(leaving!.confidence).toBeGreaterThan(0.9);

    const byName = resolveDeparture(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29520 },
      estimate: {
        minutes: 10,
        platformCode: "1",
        destinationName: "Daly City",
        lineId: "yellow",
      },
    });
    expect(byName?.tripId).toBe("Y-S-04");
  });

  it("prefers realtime TripUpdate times and tolerates single-tracking platform overrides", () => {
    // Y-S-04 scheduled at EMBR 30120, delayed +360s -> 30480 (10 min after 29880)
    const overlay = {
      trips: { "Y-S-04": { tripId: "Y-S-04", delaySec: 360 } },
    };
    const resolved = resolveDeparture(data, overlay, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29880 },
      estimate: {
        minutes: 10,
        platformCode: "2", // single-tracking override on opposite platform
        destinationStationId: "DALY",
        lineId: "yellow",
      },
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.tripId).toBe("Y-S-04");
    expect(resolved!.platformMatched).toBe(false);
    expect(resolved!.realtime).toBe(true);
    expect(resolved!.departureSec).toBe(30480);
  });

  it("resolves bunched rush-hour same-line trains 1-to-1 without collisions", () => {
    // At EMBR Yellow North has 3 closely spaced trains:
    // - Y-N-04 at 29580 (08:13)
    // - Y-N-B1 at 29760 (08:16, +3 min)
    // - Y-N-B2 at 30000 (08:20, +7 min)
    // Observed from now = 29460 (08:11): estimates are 2, 5, and 9 minutes (with ±20s jitter in RT)
    const now = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29460 };
    const resolved = resolveDepartures(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now,
      estimates: [
        { minutes: 2, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
        { minutes: 5, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
        { minutes: 9, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
      ],
    });

    expect(resolved.map((r) => r?.tripId)).toEqual(["Y-N-04", "Y-N-B1", "Y-N-B2"]);
    expect(new Set(resolved.map((r) => r?.tripId)).size).toBe(3);

    // Even if ETD estimates arrive out-of-order or slightly noisy, 1-to-1 matching preserves distinct trips
    const outOfOrder = resolveDepartures(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now,
      estimates: [
        { minutes: 5, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
        { minutes: 2, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
      ],
    });
    expect(outOfOrder.map((r) => r?.tripId)).toEqual(["Y-N-B1", "Y-N-04"]);
  });

  it("skips canceled middle trains during bunching and returns null for unmatchable ETDs", () => {
    const now = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 29460 };
    const overlay = {
      trips: { "Y-N-B1": { tripId: "Y-N-B1", canceled: true } },
    };
    const resolved = resolveDepartures(data, overlay, {
      stationId: "EMBR",
      now,
      maxTimeDiffSec: 300,
      estimates: [
        { minutes: 2, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
        { minutes: 9, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
        // Gap between 17 min (Y-N-05) and 32 min (Y-N-06) exceeds 300s (5-min) window
        { minutes: 25, platformCode: "2", destinationStationId: "ROCK", lineId: "yellow" },
      ],
    });

    expect(resolved[0]?.tripId).toBe("Y-N-04");
    expect(resolved[1]?.tripId).toBe("Y-N-B2");
    expect(resolved[2]).toBeNull();
  });

  it("populates directionId, isLastTrain, nextAfterSec, and scheduledHeadwaySec on resolved departures", () => {
    const now = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 40_020 };
    const overlay = {
      trips: { "Y-S-16": { tripId: "Y-S-16", canceled: true } },
    };
    // Y-S-15 is at EMBR at 40020 (0 min); with Y-S-16 canceled it becomes last train tonight.
    const resolved = resolveDepartures(data, overlay, {
      stationId: "EMBR",
      now,
      estimates: [
        { minutes: 0, platformCode: "1", destinationStationId: "DALY", lineId: "yellow" },
      ],
    });
    expect(resolved[0]?.tripId).toBe("Y-S-15");
    expect(resolved[0]?.directionId).toBe(1);
    expect(resolved[0]?.isLastTrain).toBe(true);
    expect(resolved[0]?.nextAfterSec).toBeNull();
    expect(resolved[0]?.scheduledHeadwaySec).toBe(900);
  });
});

describe("resolveDepartures (real BART dataset invariants)", () => {
  const realData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(realData);

  it("resolves morning Embarcadero departures 1-to-1 with zero duplicate tripIds", () => {
    const nowSec = 8 * 3600 + 30 * 60;
    const index = getTransitIndex(realData);
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate, {
      includeBus: false,
    });

    const upcoming: Array<{
      tripId: string;
      minutes: number;
      platformCode: string;
      destinationStationId: string;
      lineId: string;
    }> = [];

    for (const rt of active) {
      const stops = rt.stops.filter((s) => !s.skipped);
      for (let i = 0; i < stops.length - 1; i++) {
        const stop = stops[i]!;
        if (stop.stationId !== "EMBR") continue;
        const deltaMin = Math.round((stop.departureSec - nowSec) / 60);
        if (deltaMin >= 1 && deltaMin <= 20) {
          upcoming.push({
            tripId: rt.trip.id,
            minutes: deltaMin,
            platformCode: stop.platformCode,
            destinationStationId: stops[stops.length - 1]!.stationId,
            lineId: rt.route.lineId,
          });
        }
      }
    }

    expect(upcoming.length).toBeGreaterThanOrEqual(6);
    const estimates = upcoming.slice(0, 8).map((u) => ({
      minutes: u.minutes,
      platformCode: u.platformCode,
      destinationStationId: u.destinationStationId,
      lineId: u.lineId,
    }));

    const resolved = resolveDepartures(realData, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now: { serviceDate, timeSec: nowSec },
      estimates,
    });

    const tripIds = resolved.map((r) => r?.tripId);
    expect(tripIds.every((id) => id !== undefined)).toBe(true);
    expect(new Set(tripIds).size).toBe(tripIds.length);
  });

  it('Bug 3: matches Yellow South "SFO/Millbrae" (MLBR) ETDs to SFIA-terminating Yellow trips', () => {
    const nowSec = 16 * 3600 + 50 * 60;
    const index = getTransitIndex(realData);
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate, {
      includeBus: false,
    });

    const sfiaYellow = active.find((rt) => {
      if (rt.route.lineId !== "yellow" || rt.route.direction !== "South") return false;
      const stops = rt.stops.filter((s) => !s.skipped);
      const term = stops[stops.length - 1]!.stationId;
      const dalyStop = stops.find((s, i) => i < stops.length - 1 && s.stationId === "DALY");
      return term === "SFIA" && dalyStop !== undefined && dalyStop.departureSec >= nowSec;
    });
    expect(sfiaYellow).toBeDefined();

    const dalyStop = sfiaYellow!.stops.find((s) => s.stationId === "DALY")!;
    const minAway = Math.round((dalyStop.departureSec - nowSec) / 60);
    const resolved = resolveDeparture(realData, EMPTY_OVERLAY, {
      stationId: "DALY",
      now: { serviceDate, timeSec: nowSec },
      estimate: {
        minutes: minAway,
        platformCode: dalyStop.platformCode,
        destinationStationId: "MLBR",
        destinationName: "SFO/Millbrae",
        lineId: "yellow",
        direction: "South",
      },
    });
    expect(resolved?.tripId).toBe(sfiaYellow!.trip.id);
  });

  it('resolves Blue->DUBL at COLS when ETD reports local compass direction "South"', () => {
    const nowSec = 18 * 3600;
    const index = getTransitIndex(realData);
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate, {
      includeBus: false,
    });

    const blueDubl = active.find((rt) => {
      if (rt.route.lineId !== "blue" || rt.route.direction !== "North") return false;
      const stops = rt.stops.filter((s) => !s.skipped);
      const term = stops[stops.length - 1]!.stationId;
      const colsStop = stops.find((s, i) => i < stops.length - 1 && s.stationId === "COLS");
      return term === "DUBL" && colsStop !== undefined && colsStop.departureSec >= nowSec;
    });
    expect(blueDubl).toBeDefined();

    const colsStop = blueDubl!.stops.find((s) => s.stationId === "COLS")!;
    const minAway = Math.round((colsStop.departureSec - nowSec) / 60);

    const resolved = resolveDeparture(realData, EMPTY_OVERLAY, {
      stationId: "COLS",
      now: { serviceDate, timeSec: nowSec },
      estimate: {
        minutes: minAway,
        platformCode: colsStop.platformCode,
        destinationStationId: "DUBL",
        destinationName: "Dublin/Pleasanton",
        lineId: "blue",
        direction: "South",
      },
    });
    expect(resolved?.tripId).toBe(blueDubl!.trip.id);

    // Without destination fields, an opposite route direction still rejects the trip
    const noDestOpposite = resolveDeparture(realData, EMPTY_OVERLAY, {
      stationId: "COLS",
      now: { serviceDate, timeSec: nowSec },
      estimate: {
        minutes: minAway,
        platformCode: colsStop.platformCode,
        lineId: "blue",
        direction: "South",
      },
    });
    expect(noDestOpposite?.tripId).not.toBe(blueDubl!.trip.id);
  });

  it('resolves short-turn ETDs with undefined or placeholder "white" lineId by destination and platform', () => {
    const nowSec = 18 * 3600;
    const index = getTransitIndex(realData);
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate, {
      includeBus: false,
    });

    const blueDubl = active.find((rt) => {
      if (rt.route.lineId !== "blue" || rt.route.direction !== "North") return false;
      const stops = rt.stops.filter((s) => !s.skipped);
      const term = stops[stops.length - 1]!.stationId;
      const colsStop = stops.find((s, i) => i < stops.length - 1 && s.stationId === "COLS");
      return term === "DUBL" && colsStop !== undefined && colsStop.departureSec >= nowSec;
    });
    expect(blueDubl).toBeDefined();

    const colsStop = blueDubl!.stops.find((s) => s.stationId === "COLS")!;
    const minAway = Math.round((colsStop.departureSec - nowSec) / 60);

    const noLine = resolveDeparture(realData, EMPTY_OVERLAY, {
      stationId: "COLS",
      now: { serviceDate, timeSec: nowSec },
      estimate: {
        minutes: minAway,
        platformCode: colsStop.platformCode,
        destinationStationId: "DUBL",
        destinationName: "Dublin/Pleasanton",
        lineId: undefined,
      },
    });
    expect(noLine?.tripId).toBe(blueDubl!.trip.id);
    expect(noLine?.lineId).toBe("blue");

    const whitePlaceholder = resolveDeparture(realData, EMPTY_OVERLAY, {
      stationId: "COLS",
      now: { serviceDate, timeSec: nowSec },
      estimate: {
        minutes: minAway,
        platformCode: colsStop.platformCode,
        destinationStationId: "DUBL",
        destinationName: "Dublin/Pleasanton",
        lineId: "white",
      },
    });
    expect(whitePlaceholder?.tripId).toBe(blueDubl!.trip.id);
    expect(whitePlaceholder?.lineId).toBe("blue");
  });
});
