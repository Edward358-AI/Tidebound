import { describe, expect, it } from "vitest";

import {
  computeDepartureCorridorCue,
  deriveScheduledDepartures,
  isLargeTrailingGap,
  isLastTrain,
} from "./departures";
import {
  createSyntheticData,
  findActiveServiceDate,
  getRealBartStaticData,
  SYNTHETIC_WEEKDAY,
} from "./test-fixtures";
import { EMPTY_OVERLAY } from "./types";

describe("deriveScheduledDepartures (synthetic fixtures)", () => {
  const data = createSyntheticData();
  // 08:00 at Daly City: Yellow and Blue trains start here, and other trains end here.
  const now = { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 28800 };

  it("lists timetable departures in time order and leaves out trains ending here", () => {
    const deps = deriveScheduledDepartures(data, EMPTY_OVERLAY, { stationId: "DALY", now });
    expect(deps.length).toBeGreaterThan(0);
    expect(deps.length).toBeLessThanOrEqual(12);
    for (const [i, d] of deps.entries()) {
      expect(d.departureSec).toBe(d.scheduledDepartureSec);
      expect(d.departureSec).toBeGreaterThanOrEqual(now.timeSec);
      expect(d.departureSec).toBeLessThanOrEqual(now.timeSec + 2 * 3600);
      expect(d.destinationStationId).not.toBe("DALY");
      expect(d.realtime).toBe(false);
      if (i > 0) expect(d.departureSec).toBeGreaterThanOrEqual(deps[i - 1]!.departureSec);
    }
    expect(deps.map((d) => d.tripId)).toContain("Y-N-B1");
  });

  it("shifts delayed trips, drops canceled ones, and filters by line", () => {
    const overlay = {
      trips: {
        "Y-N-B1": { tripId: "Y-N-B1", delaySec: 300 },
        "Y-N-B2": { tripId: "Y-N-B2", canceled: true },
      },
    };
    const deps = deriveScheduledDepartures(data, overlay, { stationId: "DALY", now });
    const b1 = deps.find((d) => d.tripId === "Y-N-B1")!;
    expect(b1.delaySec).toBe(300);
    expect(b1.departureSec).toBe(b1.scheduledDepartureSec + 300);
    expect(b1.realtime).toBe(true);
    expect(deps.some((d) => d.tripId === "Y-N-B2")).toBe(false);

    const blue = deriveScheduledDepartures(data, overlay, {
      stationId: "DALY",
      now,
      lineIds: ["blue"],
    });
    expect(blue.length).toBeGreaterThan(0);
    expect(blue.every((d) => d.lineId === "blue")).toBe(true);
  });

  it("marks departures from unmatched platforms as not live", () => {
    const overlay = {
      trips: { "Y-N-B1": { tripId: "Y-N-B1", delaySec: 60 } },
      unmatchedStopIds: ["M90-2"],
    };
    const deps = deriveScheduledDepartures(data, overlay, { stationId: "DALY", now });
    expect(deps.find((d) => d.tripId === "Y-N-B1")!.realtime).toBe(false);
  });

  it("uses the last non-skipped stop as destination when the final stop is skipped", () => {
    // Y-S-04 runs ROCK -> MCAR -> 19TH -> WOAK -> EMBR -> DALY; skip DALY (M90-1).
    const overlay = {
      trips: {
        "Y-S-04": {
          tripId: "Y-S-04",
          stopTimeUpdates: [{ stopId: "M90-1", skipped: true }],
        },
      },
    };
    const atEmbr = deriveScheduledDepartures(data, overlay, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 28_000 },
    });
    expect(atEmbr.some((d) => d.tripId === "Y-S-04")).toBe(false);

    const atWoak = deriveScheduledDepartures(data, overlay, {
      stationId: "WOAK",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 28_000 },
    });
    const trip = atWoak.find((d) => d.tripId === "Y-S-04")!;
    expect(trip.destinationStationId).toBe("EMBR");
  });

  it("scans the full service day (past 2h window / limit 12) for isLastTrain & trailing gaps", () => {
    // At 08:30, Y-S-08..Y-S-16 run every 15 min up to 11:00 (ROCK 39600, EMBR 40920).
    // Even with a tight 30-min window & limit: 2, Y-S-06 is NOT the last train and has nextAfterSec=900.
    const narrow = deriveScheduledDepartures(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 31_900 },
      lineIds: ["yellow"],
      windowSec: 1800,
      limit: 2,
    });
    const ys06 = narrow.find((d) => d.tripId === "Y-S-06")!;
    expect(ys06.isLastTrain).toBe(false);
    expect(ys06.nextAfterSec).toBe(900);
    expect(ys06.scheduledHeadwaySec).toBe(900);
    expect(isLargeTrailingGap(ys06.nextAfterSec, ys06.scheduledHeadwaySec)).toBe(true);

    // Near end of synthetic day: Y-S-15 (40020) followed by Y-S-16 (40920) -> Y-S-16 is last train!
    const late = deriveScheduledDepartures(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 39_800 },
      lineIds: ["yellow"],
    });
    const ys15 = late.find((d) => d.tripId === "Y-S-15")!;
    const ys16 = late.find((d) => d.tripId === "Y-S-16")!;
    expect(ys15.isLastTrain).toBe(false);
    expect(ys16.isLastTrain).toBe(true);
    expect(ys16.nextAfterSec).toBeNull();

    // Canceling Y-S-16 makes Y-S-15 the last train tonight!
    const canceledLast = deriveScheduledDepartures(data, {
      trips: { "Y-S-16": { tripId: "Y-S-16", canceled: true } },
    }, {
      stationId: "EMBR",
      now: { serviceDate: SYNTHETIC_WEEKDAY, timeSec: 39_800 },
      lineIds: ["yellow"],
    });
    const ys15Updated = canceledLast.find((d) => d.tripId === "Y-S-15")!;
    expect(ys15Updated.isLastTrain).toBe(true);
    expect(ys15Updated.nextAfterSec).toBeNull();
  });

  it("flags 1.5x headway trailing gaps when a mid-day train is canceled", () => {
    // Y-N-B1 at 29760 (08:16) sits between Y-N-04 (29580, 08:13) and Y-N-B2 (30000, 08:20).
    // If Y-N-B2 is canceled, Y-N-B1's next Yellow North train is Y-N-05 at 30480 (+12 min = 720s vs 900s sched? Check cue).
    const cue = computeDepartureCorridorCue(data, EMPTY_OVERLAY, {
      stationId: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      lineId: "yellow",
      directionId: 1,
      departureSec: 31_920, // Y-S-06 at EMBR
      tripId: "Y-S-06",
    });
    expect(cue.isLastTrain).toBe(false);
    expect(cue.nextAfterSec).toBe(900);
    expect(cue.hasLargeGap).toBe(true);

    // Canceling Y-S-07 doubles Y-S-06's trailing gap to 1800s while scheduledHeadwaySec stays 900s.
    const gapCue = computeDepartureCorridorCue(
      data,
      { trips: { "Y-S-07": { tripId: "Y-S-07", canceled: true } } },
      {
        stationId: "EMBR",
        serviceDate: SYNTHETIC_WEEKDAY,
        lineId: "yellow",
        directionId: 1,
        departureSec: 31_920,
        tripId: "Y-S-06",
      },
    );
    expect(gapCue.nextAfterSec).toBe(1800);
    expect(gapCue.scheduledHeadwaySec).toBe(900);
    expect(gapCue.hasLargeGap).toBe(true);
  });

  it("supports post-midnight (>86,400s) last-train detection on real BART data", () => {
    const realData = getRealBartStaticData();
    const serviceDate = findActiveServiceDate(realData);
    // At 23:45 (85,500s) at EMBR, scan full late-night window across all lines
    const lateDeps = deriveScheduledDepartures(realData, EMPTY_OVERLAY, {
      stationId: "EMBR",
      now: { serviceDate, timeSec: 85_500 },
      windowSec: 4 * 3600,
      limit: 100,
    });
    const yellowSouth = lateDeps.filter((d) => d.lineId === "yellow" && d.directionId === 1);
    expect(yellowSouth.length).toBeGreaterThanOrEqual(2);
    const lastYs = yellowSouth[yellowSouth.length - 1]!;
    expect(lastYs.departureSec).toBeGreaterThan(86_400);
    expect(lastYs.isLastTrain).toBe(true);
    expect(yellowSouth[0]!.isLastTrain).toBe(false);

    expect(
      isLastTrain(realData, EMPTY_OVERLAY, {
        stationId: "EMBR",
        serviceDate,
        lineId: "yellow",
        directionId: 1,
        departureSec: lastYs.departureSec,
        tripId: lastYs.tripId,
      }),
    ).toBe(true);
    expect(
      isLastTrain(realData, EMPTY_OVERLAY, {
        stationId: "EMBR",
        serviceDate,
        lineId: "yellow",
        directionId: 1,
        departureSec: yellowSouth[0]!.departureSec,
        tripId: yellowSouth[0]!.tripId,
      }),
    ).toBe(false);
  });
});
