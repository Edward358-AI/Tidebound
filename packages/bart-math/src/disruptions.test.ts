import type { StationId, Trip } from "@tidebound/bart-data";
import { describe, expect, it } from "vitest";

import {
  annotateHeldTrains,
  deriveDisruptions,
  deriveHeldTrains,
  toTrainDelaySample,
  type Disruption,
  type TrainDelaySample,
} from "./disruptions";
import { getLineStationOrder } from "./line-order";
import type { TrainPosition } from "./positions";
import { createSyntheticData, getRealBartStaticData } from "./test-fixtures";
import { serviceClockToEpochSec, shiftGtfsDate } from "./time";
import { EMPTY_OVERLAY, type BartStaticData, type RealtimeOverlay } from "./types";

const THANKSGIVING = "20261126"; // the synthetic weekday service is removed, nothing replaces it
const WEEKDAY = "20261119";

function at(serviceDate: string, timeSec: number): Date {
  return new Date(serviceClockToEpochSec({ serviceDate, timeSec }) * 1000);
}

function train(
  tripId: string,
  partial: Partial<TrainPosition> & {
    previousStationId: StationId;
    nextStationId: StationId;
    delaySec: number;
  },
): TrainPosition {
  return {
    tripId,
    routeId: "1",
    lineId: "yellow",
    headsign: "Daly City",
    directionId: 1,
    lat: 0,
    lng: 0,
    bearingDeg: 0,
    status: "IN_TRANSIT",
    nextPlatformStopId: "",
    nextPlatformCode: "1",
    progress: 0.5,
    etaNextSec: 60,
    realtime: true,
    approximate: true,
    ...partial,
  };
}

const live = (
  trains: TrainPosition[],
  extra: Partial<Parameters<typeof deriveDisruptions>[2]> = {},
) =>
  deriveDisruptions(createSyntheticData(), EMPTY_OVERLAY, {
    now: at(WEEKDAY, 30_000),
    trains,
    liveFresh: true,
    ...extra,
  });

describe("getLineStationOrder", () => {
  it("lists a line's stations in travel order for each direction", () => {
    const data = createSyntheticData();
    expect(getLineStationOrder(data, "yellow", 1)).toEqual([
      "ROCK",
      "MCAR",
      "19TH",
      "WOAK",
      "EMBR",
      "DALY",
    ]);
    expect(getLineStationOrder(data, "yellow", 0)).toEqual([
      "DALY",
      "EMBR",
      "WOAK",
      "19TH",
      "MCAR",
      "ROCK",
    ]);
  });
});

describe("deriveDisruptions: late trains", () => {
  const lateRun = [
    train("A", { previousStationId: "MCAR", nextStationId: "19TH", delaySec: 360 }),
    train("B", { previousStationId: "WOAK", nextStationId: "EMBR", delaySec: 420 }),
  ];

  it("marks two late trains in a row, from the rear train's last station to the front's next", () => {
    const [d, ...rest] = live(lateRun);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      kind: "delayed",
      cause: "late-trains",
      lineId: "yellow",
      directionId: 1,
      stationIds: ["MCAR", "19TH", "WOAK", "EMBR"],
      delaySec: 390,
      alertIds: [],
    });
  });

  it("needs two late trains: one alone, or an on-time train between them, marks nothing", () => {
    expect(live([lateRun[0]!])).toEqual([]);
    const onTime = train("C", { previousStationId: "19TH", nextStationId: "WOAK", delaySec: 30 });
    expect(live([...lateRun, onTime])).toEqual([]);
  });

  it("keeps a mark at 3 minutes once it exists, but needs 5 to start one", () => {
    const milder = [
      train("A", { previousStationId: "MCAR", nextStationId: "19TH", delaySec: 200 }),
      train("B", { previousStationId: "WOAK", nextStationId: "EMBR", delaySec: 240 }),
    ];
    expect(live(milder)).toEqual([]);
    const previous = live(lateRun);
    expect(live(milder, { previous })).toHaveLength(1);
  });

  it("merges delays in both directions over the same stations into one mark", () => {
    const north = [
      train("N1", {
        directionId: 0,
        previousStationId: "EMBR",
        nextStationId: "WOAK",
        delaySec: 400,
      }),
      train("N2", {
        directionId: 0,
        previousStationId: "19TH",
        nextStationId: "MCAR",
        delaySec: 400,
      }),
    ];
    const [d, ...rest] = live([...lateRun, ...north]);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      directionId: null,
      stationIds: ["EMBR", "WOAK", "19TH", "MCAR"],
      delaySec: 400,
    });
  });

  it("ignores impossible delays, trains without live data, and a stale feed", () => {
    const noisy = [lateRun[0]!, { ...lateRun[1]!, delaySec: 20_000 }];
    expect(live(noisy)).toEqual([]);
    expect(live(lateRun.map((t) => ({ ...t, realtime: false })))).toEqual([]);
    expect(live(lateRun, { liveFresh: false })).toEqual([]);
  });

  it("keeps the id and start time while a delay moves along the line", () => {
    const first = live(lateRun);
    const moved = [
      train("A", { previousStationId: "19TH", nextStationId: "WOAK", delaySec: 360 }),
      train("B", { previousStationId: "EMBR", nextStationId: "DALY", delaySec: 420 }),
    ];
    const later = live(moved, { now: at(WEEKDAY, 30_060), previous: first });
    expect(later[0]!.id).toBe(first[0]!.id);
    expect(later[0]!.sinceMs).toBe(first[0]!.sinceMs);
    expect(later[0]!.stationIds).toEqual(["19TH", "WOAK", "EMBR", "DALY"]);
  });
});

describe("deriveDisruptions: held trains", () => {
  const now = at(WEEKDAY, 30_000);
  const nowMs = now.getTime();
  const stuck = train("H", { previousStationId: "WOAK", nextStationId: "EMBR", delaySec: 300 });
  const sample = (agoMs: number, delaySec: number, prev: StationId = "WOAK"): TrainDelaySample => ({
    atMs: nowMs - agoMs,
    delaySec,
    previousStationId: prev,
    nextStationId: prev === "WOAK" ? "EMBR" : "WOAK",
  });

  it("marks a train whose delay grew 3+ minutes while it stayed between two stations", () => {
    const delayHistory = new Map([
      ["H", [sample(300_000, 60), sample(150_000, 200), sample(0, 300)]],
    ]);
    const [d, ...rest] = live([stuck], { now, delayHistory });
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      kind: "delayed",
      cause: "held-train",
      directionId: 1,
      stationIds: ["WOAK", "EMBR"],
      delaySec: 300,
    });
  });

  it("doesn't mark a train that moved, or whose delay grew less", () => {
    const moved = new Map([["H", [sample(300_000, 60, "19TH"), sample(0, 300)]]]);
    expect(live([stuck], { now, delayHistory: moved })).toEqual([]);
    const slow = new Map([["H", [sample(300_000, 200), sample(0, 300)]]]);
    expect(live([stuck], { now, delayHistory: slow })).toEqual([]);
  });

  it("ignores a sudden +3 min delay jump over 10 seconds, and still catches mid-trip stalls", () => {
    const spike = new Map([["H", [sample(10_000, 0), sample(0, 300)]]]);
    expect(live([stuck], { now, delayHistory: spike })).toEqual([]);

    const midTrip = new Map([
      ["H", [sample(290_000, 30, "19TH"), sample(210_000, 60), sample(0, 300)]],
    ]);
    const [d, ...rest] = live([stuck], { now, delayHistory: midTrip });
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ cause: "held-train", stationIds: ["WOAK", "EMBR"] });
  });

  it("marks the true two-station stretch even when a shuttle runs opposite directionId order", () => {
    const shuttle = train("SH", { previousStationId: "DALY", nextStationId: "EMBR", delaySec: 300 });
    const delayHistory = new Map([
      [
        "SH",
        [
          { atMs: nowMs - 240_000, delaySec: 60, previousStationId: "DALY", nextStationId: "EMBR" },
          { atMs: nowMs, delaySec: 300, previousStationId: "DALY", nextStationId: "EMBR" },
        ],
      ],
    ]);
    const [d, ...rest] = live([shuttle], { now, delayHistory });
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ cause: "held-train", stationIds: ["EMBR", "DALY"] });
  });

  it("detects IN_TRANSIT ETA creep >= 4 min across a 15-min sliding window and annotates trains", () => {
    const t0 = nowMs - 10 * 60_000;
    const baseEtaMs = t0 + 180_000; // initially expected at t0 + 3m
    const mkTransit = (atMs: number, etaNextSec: number, delaySec: number, nextStationId: StationId = "EMBR") =>
      train("CREEP", {
        previousStationId: "WOAK",
        nextStationId,
        status: "IN_TRANSIT",
        etaNextSec,
        delaySec,
      });

    const history = new Map<string, TrainDelaySample[]>([
      [
        "CREEP",
        [
          {
            ...toTrainDelaySample(mkTransit(t0, 180, 0), t0),
            predictedArrivalMs: baseEtaMs,
          },
          {
            ...toTrainDelaySample(mkTransit(t0 + 4 * 60_000, 180, 240), t0 + 4 * 60_000),
            predictedArrivalMs: baseEtaMs + 240_000,
          },
          {
            ...toTrainDelaySample(mkTransit(nowMs, 150, 570), nowMs),
            predictedArrivalMs: baseEtaMs + 570_000,
          },
        ],
      ],
    ]);

    const current = mkTransit(nowMs, 150, 570);
    const held = deriveHeldTrains([current], history, nowMs);
    expect(held.get("CREEP")).toEqual({
      nextStationId: "EMBR",
      heldSec: 570,
      heldSinceMs: t0,
    });

    const [annotated] = annotateHeldTrains([current], held);
    expect(annotated!.heldSec).toBe(570);
    expect(annotated!.heldSinceMs).toBe(t0);
    expect(annotated!.speedMps).toBe(0);

    // Sub-threshold slip (< 240s) is not held
    const mildHistory = new Map<string, TrainDelaySample[]>([
      [
        "CREEP",
        [
          { atMs: t0, delaySec: 0, previousStationId: "WOAK", nextStationId: "EMBR", predictedArrivalMs: baseEtaMs },
          { atMs: nowMs, delaySec: 230, previousStationId: "WOAK", nextStationId: "EMBR", predictedArrivalMs: baseEtaMs + 230_000 },
        ],
      ],
    ]);
    expect(deriveHeldTrains([mkTransit(nowMs, 60, 230)], mildHistory, nowMs).size).toBe(0);

    // Advancing to nextStationId resets the hold
    const advanced = mkTransit(nowMs, 120, 570, "DALY");
    expect(deriveHeldTrains([advanced], history, nowMs).size).toBe(0);
    expect(annotateHeldTrains([advanced], held)[0]!.heldSec).toBeUndefined();

    // Sudden 10-second jump after 5 normal minutes on the same segment is rejected (< 3 min elapsed from min)
    const lateJumpHistory = new Map<string, TrainDelaySample[]>([
      [
        "CREEP",
        [
          { atMs: nowMs - 300_000, delaySec: 0, previousStationId: "WOAK", nextStationId: "EMBR", predictedArrivalMs: nowMs + 60_000 },
          { atMs: nowMs - 10_000, delaySec: 0, previousStationId: "WOAK", nextStationId: "EMBR", predictedArrivalMs: nowMs + 60_000 },
        ],
      ],
    ]);
    expect(deriveHeldTrains([mkTransit(nowMs, 360, 300)], lateJumpHistory, nowMs).size).toBe(0);

    // Feed directly into deriveDisruptions without any BART alerts
    const disruptions = live([annotated!], { now, alerts: [] });
    expect(disruptions).toMatchObject([
      {
        kind: "delayed",
        cause: "held-train",
        lineId: "yellow",
        stationIds: ["WOAK", "EMBR"],
      },
    ]);

    // Sub-second poll jitter (.050 vs .900) must not prevent base from advancing past normal polls
    const sec0 = Math.floor(nowMs / 1000) * 1000;
    const jitterHistory = new Map<string, TrainDelaySample[]>([
      [
        "JITTER",
        [
          toTrainDelaySample(mkTransit(sec0 - 200_000 + 50, 200, 0), sec0 - 200_000 + 50),
          toTrainDelaySample(mkTransit(sec0 - 10_000 + 900, 10, 0), sec0 - 10_000 + 900),
        ],
      ],
    ]);
    expect(deriveHeldTrains([mkTransit(sec0 + 100, 300, 300)], jitterHistory, sec0 + 100).size).toBe(
      0,
    );

    // An early train (-240s) waiting at a station to return to schedule (0s) is not held
    const earlyHistory = new Map<string, TrainDelaySample[]>([
      [
        "EARLY",
        [
          toTrainDelaySample(
            train("EARLY", {
              previousStationId: "WOAK",
              nextStationId: "WOAK",
              status: "AT_STATION",
              etaNextSec: 0,
              delaySec: -240,
            }),
            nowMs - 240_000,
          ),
        ],
      ],
    ]);
    const backOnTime = train("EARLY", {
      previousStationId: "WOAK",
      nextStationId: "WOAK",
      status: "AT_STATION",
      etaNextSec: 0,
      delaySec: 0,
    });
    expect(deriveHeldTrains([backOnTime], earlyHistory, nowMs).size).toBe(0);
  });

  it("ignores normal AT_STATION scheduled layovers while catching real platform holds", () => {
    const t0 = nowMs - 5 * 60_000;
    const layoverSamples: TrainDelaySample[] = [];
    for (let m = 0; m <= 5; m++) {
      const at = t0 + m * 60_000;
      layoverSamples.push(
        toTrainDelaySample(
          train("LAY", {
            previousStationId: "MCAR",
            nextStationId: "MCAR",
            status: "AT_STATION",
            etaNextSec: 0,
            delaySec: 0,
          }),
          at,
        ),
      );
    }
    expect(layoverSamples[0]!.predictedArrivalMs).toBeUndefined();
    const layoverCurrent = train("LAY", {
      previousStationId: "MCAR",
      nextStationId: "MCAR",
      status: "AT_STATION",
      etaNextSec: 0,
      delaySec: 0,
    });
    expect(deriveHeldTrains([layoverCurrent], new Map([["LAY", layoverSamples]]), nowMs).size).toBe(0);

    // Real platform hold: train arrived on time, then departureDelaySec crept to +240s over 4 min
    const holdHistory = new Map<string, TrainDelaySample[]>([
      [
        "PLAT",
        [
          toTrainDelaySample(
            train("PLAT", {
              previousStationId: "WOAK",
              nextStationId: "WOAK",
              status: "AT_STATION",
              etaNextSec: 0,
              delaySec: 0,
            }),
            nowMs - 240_000,
          ),
        ],
      ],
    ]);
    const heldPlat = train("PLAT", {
      previousStationId: "WOAK",
      nextStationId: "WOAK",
      status: "AT_STATION",
      etaNextSec: 0,
      delaySec: 240,
    });
    const res = deriveHeldTrains([heldPlat], holdHistory, nowMs);
    expect(res.get("PLAT")).toEqual({
      nextStationId: "WOAK",
      heldSec: 240,
      heldSinceMs: nowMs - 240_000,
    });
  });

  it("Bug 2: preserves hold continuity across AT_STATION -> IN_TRANSIT flip at the same station", () => {
    const t0 = nowMs - 300_000;
    const history = new Map<string, TrainDelaySample[]>([
      [
        "FTVL-HOLD",
        [
          // 4 min held AT_STATION at FTVL (nextStationId: "FTVL", predictedArrivalMs: undefined)
          toTrainDelaySample(
            train("FTVL-HOLD", {
              previousStationId: "FTVL",
              nextStationId: "FTVL",
              status: "AT_STATION",
              etaNextSec: 0,
              delaySec: 0,
            }),
            t0,
          ),
          toTrainDelaySample(
            train("FTVL-HOLD", {
              previousStationId: "FTVL",
              nextStationId: "FTVL",
              status: "AT_STATION",
              etaNextSec: 0,
              delaySec: 240,
            }),
            t0 + 240_000,
          ),
          // Train finally pulls out -> 2 IN_TRANSIT samples FTVL -> COLS
          toTrainDelaySample(
            train("FTVL-HOLD", {
              previousStationId: "FTVL",
              nextStationId: "COLS",
              status: "IN_TRANSIT",
              etaNextSec: 180,
              delaySec: 250,
            }),
            t0 + 270_000,
          ),
        ],
      ],
    ]);

    const current = train("FTVL-HOLD", {
      previousStationId: "FTVL",
      nextStationId: "COLS",
      status: "IN_TRANSIT",
      etaNextSec: 150,
      delaySec: 260,
    });
    const held = deriveHeldTrains([current], history, nowMs);
    expect(held.get("FTVL-HOLD")).toEqual({
      nextStationId: "COLS",
      heldSec: 260,
      heldSinceMs: t0,
    });
  });
});

/** The synthetic data plus one service that runs only on Thanksgiving. */
function withReplacement(
  trips: (base: Trip[]) => Trip[],
  extra?: (data: BartStaticData) => void,
): BartStaticData {
  const data = createSyntheticData();
  data.timetable.services.SP = {
    days: [0, 0, 0, 1, 0, 0, 0],
    startDate: THANKSGIVING,
    endDate: THANKSGIVING,
    added: [],
    removed: [],
    description: "Thanksgiving replacement",
  };
  const base = data.timetable.trips.filter((t) => t.serviceId === "WD");
  data.timetable.trips.push(
    ...trips(base).map((t) => ({ ...t, id: `SP-${t.id}`, serviceId: "SP" })),
  );
  extra?.(data);
  return data;
}

const scheduled = (data: BartStaticData, timeSec: number, lineId?: string) =>
  deriveDisruptions(data, EMPTY_OVERLAY, {
    now: at(THANKSGIVING, timeSec),
    trains: [],
    liveFresh: false,
  }).filter((d) => !lineId || d.lineId === lineId);

describe("deriveDisruptions: closures from the schedule", () => {
  it("marks every line off for the whole day when its service is removed with no replacement", () => {
    const ds = scheduled(createSyntheticData(), 30_000);
    expect(ds.map((d) => d.lineId).sort()).toEqual(["blue", "orange", "yellow"]);
    expect(ds.find((d) => d.lineId === "yellow")).toMatchObject({
      kind: "no-service",
      cause: "schedule",
      directionId: null,
      stationIds: ["DALY", "EMBR", "WOAK", "19TH", "MCAR", "ROCK"],
    });
  });

  it("uses the service day after midnight: nothing is marked once the day's trips are over", () => {
    expect(scheduled(createSyntheticData(), 90_000)).toEqual([]);
  });

  it("marks nothing on a holiday, when a weekly service is added in place of the usual one", () => {
    const data = createSyntheticData();
    data.timetable.services.SU = {
      days: [0, 0, 0, 0, 0, 0, 1],
      startDate: "20260101",
      endDate: "20261231",
      added: [THANKSGIVING],
      removed: [],
      description: "Sunday",
    };
    expect(scheduled(data, 30_000)).toEqual([]);
  });

  it("marks the stretch a replacement service skips, merging both directions", () => {
    const shortTurn = (base: Trip[]) =>
      base
        .filter((t) => t.routeId === "1" || t.routeId === "2")
        .map((t) => ({
          ...t,
          // Yellow turns back at West Oakland: drop Embarcadero and Daly City.
          stopTimes: t.routeId === "1" ? t.stopTimes.slice(0, 4) : t.stopTimes.slice(2),
        }));
    const [d, ...rest] = scheduled(withReplacement(shortTurn), 30_000, "yellow");
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      kind: "no-service",
      directionId: null,
      stationIds: ["DALY", "EMBR", "WOAK"],
    });
    expect(d!.untilSec).toBeUndefined();
    expect(d!.busBridge).toBeFalsy();
  });

  it("says when trains come back, and spots a bus bridge", () => {
    // Southbound Yellow turns back at West Oakland until 9:00, then runs the full line.
    const morningShortTurn = (base: Trip[]) =>
      base
        .filter((t) => t.routeId === "1" || t.routeId === "2")
        .map((t) =>
          t.routeId === "1" && t.stopTimes[0]![1] < 32_400
            ? { ...t, stopTimes: t.stopTimes.slice(0, 4) }
            : t,
        );
    const data = withReplacement(morningShortTurn, (d) => {
      d.lines.push({
        id: "bridgea",
        name: "BridgeA",
        color: "#888888",
        textColor: "#000000",
        kind: "bus",
        realtime: false,
        routes: [{ routeId: "BB", directionId: 1, direction: "South", longName: "Bus Bridge" }],
      });
      const embr = d.timetable.platforms.indexOf("M16-1");
      const daly = d.timetable.platforms.indexOf("M90-1");
      d.timetable.trips.push({
        id: "BUS-1",
        routeId: "BB",
        serviceId: "SP",
        directionId: 1,
        headsign: "Daly City",
        stopTimes: [
          [embr, 29_000, 29_000],
          [daly, 30_500, 30_500],
        ],
      });
    });
    // At 7:46 the full trips are over an hour away, so the stretch is still off.
    const [d, ...rest] = scheduled(data, 28_000, "yellow");
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      directionId: 1,
      stationIds: ["WOAK", "EMBR", "DALY"],
      busBridge: true,
    });
    // The first full trip (9:00 from Rockridge) leaves West Oakland at 9:14.
    expect(d!.untilSec).toBe(32_400 + 840);
  });
});

describe("deriveDisruptions: closures from the live feed", () => {
  it("marks a stretch when every train due over it is canceled", () => {
    const trips: RealtimeOverlay["trips"] = {};
    for (const h of ["01", "02", "03", "04", "05"]) {
      trips[`Y-S-${h}`] = { tripId: `Y-S-${h}`, canceled: true };
    }
    const ds = deriveDisruptions(
      createSyntheticData(),
      { trips },
      {
        now: at(WEEKDAY, 30_000),
        trains: [],
        liveFresh: true,
      },
    );
    expect(ds).toEqual([
      expect.objectContaining({
        kind: "no-service",
        cause: "canceled",
        lineId: "yellow",
        directionId: 1,
        stationIds: ["EMBR", "DALY"],
      }),
    ]);
  });

  it("detects missing-corridor-flow closures during broad live feeds without false positives on delays, ADDED shuttles, or sparse overlays", () => {
    const data = createSyntheticData();
    // Keep trips starting <= 30_300 and still active at 30_000 (>= 30_120) so network coverage is clear.
    const activeTrips = data.timetable.trips.filter(
      (t) => t.stopTimes[0]![2] <= 30_300 && t.stopTimes.at(-1)![1] > 30_120,
    );

    // Confirm Y-S-03 and Y-S-04 are due across the yellow:1 corridor around 30_000 while all other active trips report live.
    const baseTrips: RealtimeOverlay["trips"] = {};
    for (const t of activeTrips) {
      if (t.routeId === "1") continue; // yellow dir 1 missing from overlay (silent reroute/drop)
      baseTrips[t.id] = { tripId: t.id, serviceDate: WEEKDAY, delaySec: 0 };
    }

    const detected = deriveDisruptions(
      data,
      { trips: baseTrips },
      { now: at(WEEKDAY, 30_000), trains: [], liveFresh: true },
    );
    expect(detected).toContainEqual(
      expect.objectContaining({
        kind: "no-service",
        cause: "canceled",
        lineId: "yellow",
        directionId: 1,
      }),
    );

    // An active ADDED shuttle covering EMBR -> DALY prevents closing the EMBR -> DALY segment while keeping ROCK..EMBR closed
    const withAddedShuttle: RealtimeOverlay = {
      trips: {
        ...baseTrips,
        "101170510": {
          tripId: "101170510",
          serviceDate: WEEKDAY,
          added: true,
          stopTimeUpdates: [
            { stopId: "M16-1", arrivalTimeSec: 29_950, departureTimeSec: 29_970 },
            { stopId: "M90-1", arrivalTimeSec: 30_650, departureTimeSec: 30_650 },
          ],
        },
      },
    };
    const partialWithShuttle = deriveDisruptions(data, withAddedShuttle, {
      now: at(WEEKDAY, 30_000),
      trains: [],
      liveFresh: true,
    });
    const yellowClosures = partialWithShuttle.filter(
      (d) => d.kind === "no-service" && d.lineId === "yellow" && d.directionId === 1,
    );
    expect(yellowClosures).toHaveLength(1);
    expect(yellowClosures[0]!.stationIds).not.toContain("DALY");

    // Heavy delays on yellow:1 trips must NOT be misclassified as no-service closures
    const delayedYellowTrips: RealtimeOverlay["trips"] = { ...baseTrips };
    for (const t of activeTrips) {
      if (t.routeId === "1") {
        delayedYellowTrips[t.id] = { tripId: t.id, serviceDate: WEEKDAY, delaySec: 1500 };
      }
    }
    const delayedOnly = deriveDisruptions(
      data,
      { trips: delayedYellowTrips },
      { now: at(WEEKDAY, 30_000), trains: [], liveFresh: true },
    );
    expect(delayedOnly.filter((d) => d.kind === "no-service")).toEqual([]);

    // Sparse unit-test overlay (< 40% active network coverage) does NOT trigger missing-corridor-flow
    const sparse = deriveDisruptions(
      data,
      { trips: { "O-N-04": { tripId: "O-N-04", serviceDate: WEEKDAY, delaySec: 0 } } },
      { now: at(WEEKDAY, 30_000), trains: [], liveFresh: true },
    );
    expect(sparse.filter((d) => d.kind === "no-service")).toEqual([]);
  });
});

describe("deriveDisruptions on the real schedule", () => {
  const data = getRealBartStaticData();
  const services = Object.values(data.timetable.services);
  const allDates = (() => {
    const start = services.map((s) => s.startDate).sort()[0]!;
    const end = services
      .map((s) => s.endDate)
      .sort()
      .at(-1)!;
    const out: string[] = [];
    for (let d = start; d <= end; d = shiftGtfsDate(d, 1)) out.push(d);
    return out;
  })();
  const exceptionDates = new Set(services.flatMap((s) => [...s.added, ...s.removed]));
  const at4 = (date: string) =>
    [6, 12, 18, 23].flatMap((h) =>
      deriveDisruptions(data, EMPTY_OVERLAY, {
        now: at(date, h * 3600),
        trains: [],
        liveFresh: false,
      }),
    );

  it("marks nothing on regular days", () => {
    const regular = allDates.filter((d) => !exceptionDates.has(d));
    const sample = [0, 0.2, 0.4, 0.6, 0.8, 0.99].map(
      (f) => regular[Math.floor(f * regular.length)]!,
    );
    expect(sample.flatMap(at4)).toEqual([]);
  });

  it("marks nothing on holidays that run another day's timetable", () => {
    const holidays = allDates.filter((d) =>
      services.some((s) => s.added.includes(d) && s.days.includes(1)),
    );
    expect(holidays.flatMap(at4)).toEqual([]);
  });

  it("only marks stations that are on the marked line", () => {
    const special = allDates.filter((d) => services.some((s) => s.removed.includes(d)));
    const marks: Disruption[] = special.flatMap(at4);
    const stationLines = new Map(data.stations.map((s) => [s.id, s.lines]));
    expect(marks.length).toBeGreaterThan(0);
    for (const d of marks) {
      for (const id of d.stationIds) expect(stationLines.get(id)).toContain(d.lineId);
    }
  });
});
