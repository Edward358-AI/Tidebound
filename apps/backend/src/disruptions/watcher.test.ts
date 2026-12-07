import {
  deriveTrainPositions,
  getTransitIndex,
  toServiceClock,
  type Disruption,
  type deriveDisruptions,
} from "@tidebound/bart-math";
import { describe, expect, it, vi } from "vitest";

import { getStaticData } from "../static-data";
import { InMemorySnapshotStore } from "../stores/snapshot-store";
import { findActiveTripOnCorridor } from "../test-helpers";
import { DisruptionWatcher } from "./watcher";

const staticData = getStaticData();

function mark(id: string, cause: Disruption["cause"] = "late-trains"): Disruption {
  return {
    id,
    kind: cause === "schedule" || cause === "canceled" ? "no-service" : "delayed",
    cause,
    lineId: "yellow",
    directionId: 1,
    stationIds: ["WOAK", "EMBR"],
    alertIds: [],
    sinceMs: 0,
  };
}

/** A watcher whose disruption math returns `results` in order, one per run. */
function setup(results: (Disruption[] | Error)[]) {
  let now = Date.UTC(2026, 10, 19, 17, 0, 0);
  const store = new InMemorySnapshotStore();
  const derive = vi.fn<typeof deriveDisruptions>(() => {
    const next = results.shift() ?? [];
    if (next instanceof Error) throw next;
    return next;
  });
  const watcher = new DisruptionWatcher({
    staticData,
    snapshotStore: store,
    nowMs: () => now,
    derive,
    logError: () => {},
  });
  /** A new trip-updates feed arrives now. */
  const feed = () =>
    store.update((cur) => ({
      ...cur,
      version: cur.version + 1,
      updatedAtMs: now,
      tripUpdatesUpdatedAtMs: now,
    }));
  const advance = (ms: number) => {
    now += ms;
  };
  const ids = () => watcher.current().map((d) => d.id);
  return { store, derive, watcher, feed, advance, ids };
}

describe("DisruptionWatcher", () => {
  it("runs once per trip-updates update and serves the result", () => {
    const { store, derive, watcher, feed, ids } = setup([[], [mark("a")]]);
    watcher.start();
    expect(derive).toHaveBeenCalledTimes(1);
    expect(derive.mock.calls[0]![2].liveFresh).toBe(false);

    feed();
    expect(derive).toHaveBeenCalledTimes(2);
    expect(derive.mock.calls[1]![2].liveFresh).toBe(true);
    expect(ids()).toEqual(["a"]);

    // An update to another feed doesn't rerun the math.
    store.update((cur) => ({ ...cur, version: cur.version + 1, etdUpdatedAtMs: 1 }));
    expect(derive).toHaveBeenCalledTimes(2);
    watcher.stop();
  });

  it("keeps the last good result when the math throws", () => {
    const { watcher, feed, advance, ids } = setup([[], [mark("a")], new Error("boom")]);
    watcher.start();
    feed();
    advance(10_000);
    feed();
    expect(ids()).toEqual(["a"]);
    watcher.stop();
  });

  it("keeps a live disruption missing from one update, and drops it after two", () => {
    const { watcher, feed, advance, ids } = setup([[], [mark("a")], [], []]);
    watcher.start();
    feed();
    advance(10_000);
    feed();
    expect(ids()).toEqual(["a"]);
    advance(10_000);
    feed();
    expect(ids()).toEqual([]);
    watcher.stop();
  });

  it("holds live marks for 2 minutes of a stale feed, and keeps schedule closures", () => {
    const { watcher, feed, advance, ids } = setup([
      [],
      [mark("a"), mark("s", "schedule")],
      [mark("s", "schedule")],
    ]);
    watcher.start();
    feed();
    advance(60_000);
    watcher.update(); // the timer's run while the feed is stale
    expect(ids()).toEqual(["a", "s"]);
    advance(90_000);
    expect(ids()).toEqual(["s"]);
    watcher.stop();
  });

  it("records each live train's delay for held-train checks", () => {
    const { store, derive, watcher, feed, advance } = setup([]);
    const { serviceDate, timeSec } = toServiceClock(new Date(Date.UTC(2026, 10, 19, 17, 0, 0)));
    const trip = findActiveTripOnCorridor(staticData, serviceDate, "EMBR", "POWL", timeSec - 120);
    store.update((cur) => ({
      ...cur,
      overlay: { trips: { [trip.tripId]: { tripId: trip.tripId, delaySec: 240 } } },
    }));
    watcher.start();
    feed();
    advance(10_000);
    feed();
    const params = derive.mock.calls[2]![2];
    const train = params.trains.find((t) => t.tripId === trip.tripId);
    expect(train?.realtime).toBe(true);
    const samples = params.delayHistory?.get(trip.tripId) ?? [];
    expect(samples).toHaveLength(2);
    expect(samples.at(-1)?.delaySec).toBe(train!.delaySec);
    watcher.stop();
  });

  it("tracks IN_TRANSIT ETA creep across 15 min, emits held-train disruption before alerts, and clears after grace", () => {
    let now = Date.UTC(2026, 10, 19, 17, 0, 0);
    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData,
      snapshotStore: store,
      nowMs: () => now,
      logError: () => {},
    });
    const inTransit = deriveTrainPositions(staticData, { trips: {} }, new Date(now)).find(
      (t) => t.status === "IN_TRANSIT" && t.etaNextSec >= 180 && t.lineId !== "grey",
    )!;
    expect(inTransit).toBeDefined();
    const t0 = now;
    const pushDelay = (delaySec: number) =>
      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: now,
        tripUpdatesUpdatedAtMs: now,
        alerts: [],
        overlay: { trips: { [inTransit.tripId]: { tripId: inTransit.tripId, delaySec } } },
      }));

    watcher.start();
    pushDelay(0);
    expect(watcher.heldTrains().size).toBe(0);

    // 10 min later (inside 15-min sliding window), delay grew +600s so train stayed on same segment
    now += 600_000;
    pushDelay(600);

    const held = watcher.heldTrains().get(inTransit.tripId);
    expect(held).toEqual({
      nextStationId: inTransit.nextStationId,
      heldSec: 600,
      heldSinceMs: t0,
    });
    expect(watcher.current()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "delayed",
          cause: "held-train",
          lineId: inTransit.lineId,
        }),
      ]),
    );

    // Once feed stays stale past liveGraceMs (120s), heldTrains clears
    now += 150_000;
    expect(watcher.heldTrains().size).toBe(0);
    watcher.stop();
  });

  it("Bug 2: tracks etdPinnedStations, observedDepartures (first-clear), and stuck-Leaving HeldTrainInfo with layover guard", () => {
    const baseClock = toServiceClock(new Date(Date.UTC(2026, 10, 19, 17, 0, 0)));
    const trip = findActiveTripOnCorridor(
      staticData,
      baseClock.serviceDate,
      "FTVL",
      "COLS",
      baseClock.timeSec + 60,
    );
    const rawTrip = staticData.timetable.trips.find((t) => t.id === trip.tripId)!;
    const ftvlIdx = rawTrip.stopTimes.findIndex(([pi]) =>
      staticData.stations
        .find((s) => s.id === "FTVL")!
        .platforms.some((p) => p.stopId === staticData.timetable.platforms[pi]),
    );
    expect(ftvlIdx).toBeGreaterThan(0);
    const ftvlArrSec = rawTrip.stopTimes[ftvlIdx]![1];
    const colsIdx = ftvlIdx + 1;
    let now = Date.UTC(2026, 10, 19, 17, 0, 0) + (ftvlArrSec - baseClock.timeSec) * 1000;

    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData,
      snapshotStore: store,
      nowMs: () => now,
      logError: () => {},
    });

    const pushTick = (opts: { isLeaving: boolean; delaySec: number; stopIndex: number }) => {
      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: now,
        tripUpdatesUpdatedAtMs: now,
        etdUpdatedAtMs: now,
        overlay: {
          updatedAtMs: now,
          trips: {
            [trip.tripId]: {
              tripId: trip.tripId,
              serviceDate: baseClock.serviceDate,
              delaySec: opts.delaySec,
              stopTimeUpdates: [{ stopIndex: opts.stopIndex, delaySec: opts.delaySec }],
            },
          },
        },
        etdByStation: {
          FTVL: opts.isLeaving
            ? [
                {
                  destinationStationId: trip.terminusStationId,
                  destinationName: trip.terminusStationId,
                  minutes: 0,
                  isLeaving: true,
                  platformCode: trip.originPlatformCode,
                  lineId: trip.lineId,
                },
              ]
            : [],
        },
      }));
    };

    watcher.start();
    const tStart = now;
    pushTick({ isLeaving: true, delaySec: 0, stopIndex: ftvlIdx });
    expect(watcher.etdPinnedStations().get(trip.tripId)).toBe("FTVL");
    expect(watcher.heldTrains().has(trip.tripId)).toBe(false);

    // 60s normal Leaving cycle does NOT false-trigger Held
    now += 60_000;
    pushTick({ isLeaving: true, delaySec: 0, stopIndex: ftvlIdx });
    expect(watcher.heldTrains().has(trip.tripId)).toBe(false);

    // 120s with delaySec >= 120 emits HeldTrainInfo
    now += 60_000;
    pushTick({ isLeaving: true, delaySec: 120, stopIndex: ftvlIdx });
    expect(watcher.heldTrains().get(trip.tripId)).toMatchObject({
      nextStationId: "FTVL",
      heldSinceMs: tStart,
    });
    expect(watcher.heldTrains().get(trip.tripId)!.heldSec).toBeGreaterThanOrEqual(240);

    // First-clear: GTFS-RT stopTimeUpdate[0] drops FTVL (advances to COLS) while ETD still says Leaving
    now += 30_000;
    const clearMs = now;
    pushTick({ isLeaving: true, delaySec: 150, stopIndex: colsIdx });
    expect(watcher.observedDepartures().get(trip.tripId)).toEqual({
      stationId: "FTVL",
      departedAtMs: clearMs,
    });

    // When ETD Leaving later clears too, first-clear timestamp is preserved
    now += 15_000;
    pushTick({ isLeaving: false, delaySec: 150, stopIndex: colsIdx });
    expect(watcher.observedDepartures().get(trip.tripId)).toEqual({
      stationId: "FTVL",
      departedAtMs: clearMs,
    });

    watcher.stop();
  });

  it("ignores scheduled >=180s layovers in stuck-Leaving until >120s past scheduled departure", () => {
    // Clone a trip with an explicit 240s scheduled layover at MCAR
    const baseClock = toServiceClock(new Date(Date.UTC(2026, 10, 19, 17, 0, 0)));
    const trip = findActiveTripOnCorridor(
      staticData,
      baseClock.serviceDate,
      "MCAR",
      "19TH",
      baseClock.timeSec + 60,
    );
    const rawTrip = staticData.timetable.trips.find((t) => t.id === trip.tripId)!;
    const mcarIdx = rawTrip.stopTimes.findIndex(([pi]) =>
      staticData.stations
        .find((s) => s.id === "MCAR")!
        .platforms.some((p) => p.stopId === staticData.timetable.platforms[pi]),
    );
    expect(mcarIdx).toBeGreaterThan(0);
    const arrSec = rawTrip.stopTimes[mcarIdx]![1];
    const depSec = arrSec + 240;
    const modStatic = {
      ...staticData,
      timetable: {
        ...staticData.timetable,
        trips: staticData.timetable.trips.map((t) =>
          t.id !== trip.tripId
            ? t
            : {
                ...t,
                stopTimes: t.stopTimes.map((st, idx) =>
                  idx === mcarIdx ? ([st[0], arrSec, depSec] as [number, number, number]) : st,
                ),
              },
        ),
      },
    };

    let now = Date.UTC(2026, 10, 19, 17, 0, 0) + (arrSec - baseClock.timeSec) * 1000;
    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData: modStatic,
      snapshotStore: store,
      nowMs: () => now,
      logError: () => {},
    });

    const push = (delaySec: number) =>
      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: now,
        tripUpdatesUpdatedAtMs: now,
        etdUpdatedAtMs: now,
        overlay: {
          updatedAtMs: now,
          trips: {
            [trip.tripId]: {
              tripId: trip.tripId,
              serviceDate: baseClock.serviceDate,
              delaySec,
              stopTimeUpdates: [{ stopIndex: mcarIdx, delaySec }],
            },
          },
        },
        etdByStation: {
          MCAR: [
            {
              destinationStationId: trip.terminusStationId,
              destinationName: trip.terminusStationId,
              minutes: 0,
              isLeaving: true,
              platformCode: trip.originPlatformCode,
              lineId: trip.lineId,
            },
          ],
        },
      }));

    watcher.start();
    push(0);
    // 200s into a 240s scheduled layover: still <= scheduledDepartureSec + 120 -> NOT held
    now += 200_000;
    push(0);
    expect(watcher.heldTrains().has(trip.tripId)).toBe(false);

    // 400s in (> 240s + 120s = 360s): past layover guard -> held!
    now += 200_000;
    push(180);
    expect(watcher.heldTrains().has(trip.tripId)).toBe(true);
    watcher.stop();
  });

  it("ignores pre-arrival ETD Leaving flicker and triggers stuck-Leaving at 180s even with delaySec: 0", () => {
    const baseClock = toServiceClock(new Date(Date.UTC(2026, 10, 19, 17, 0, 0)));
    const trip = findActiveTripOnCorridor(
      staticData,
      baseClock.serviceDate,
      "FTVL",
      "COLS",
      baseClock.timeSec + 60,
    );
    const rawTrip = staticData.timetable.trips.find((t) => t.id === trip.tripId)!;
    const ftvlIdx = rawTrip.stopTimes.findIndex(([pi]) =>
      staticData.stations
        .find((s) => s.id === "FTVL")!
        .platforms.some((p) => p.stopId === staticData.timetable.platforms[pi]),
    );
    const ftvlArrSec = rawTrip.stopTimes[ftvlIdx]![1];
    // Start 20s BEFORE FTVL arrival (approaching FTVL)
    let now = Date.UTC(2026, 10, 19, 17, 0, 0) + (ftvlArrSec - 20 - baseClock.timeSec) * 1000;

    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData,
      snapshotStore: store,
      nowMs: () => now,
      logError: () => {},
    });

    const push = (isLeaving: boolean) =>
      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: now,
        tripUpdatesUpdatedAtMs: now,
        etdUpdatedAtMs: now,
        overlay: {
          updatedAtMs: now,
          trips: {
            [trip.tripId]: {
              tripId: trip.tripId,
              serviceDate: baseClock.serviceDate,
              delaySec: 0,
              stopTimeUpdates: [{ stopIndex: ftvlIdx, delaySec: 0 }],
            },
          },
        },
        etdByStation: {
          FTVL: isLeaving
            ? [
                {
                  destinationStationId: trip.terminusStationId,
                  destinationName: trip.terminusStationId,
                  minutes: 0,
                  isLeaving: true,
                  platformCode: trip.originPlatformCode,
                  lineId: trip.lineId,
                },
              ]
            : [],
        },
      }));

    watcher.start();
    // Approaching FTVL: ETD flashes Leaving then flickers off 5s later (still 15s before arrival)
    push(true);
    expect(watcher.etdPinnedStations().get(trip.tripId)).toBe("FTVL");
    now += 5_000;
    push(false);
    // Must NOT record an observedDeparture before arrival!
    expect(watcher.observedDepartures().has(trip.tripId)).toBe(false);

    // Train reaches FTVL and ETD stays Leaving for 180s with frozen delaySec: 0 -> triggers Held!
    now += 20_000; // now = arr + 5s (berthed)
    const berthStart = now;
    push(true);
    expect(watcher.heldTrains().has(trip.tripId)).toBe(false);

    now += 180_000;
    push(true);
    expect(watcher.heldTrains().get(trip.tripId)).toMatchObject({
      nextStationId: "FTVL",
      heldSinceMs: berthStart,
    });
    watcher.stop();
  });

  it("Bug 2 & Bug 4: ignores out-of-order STUs and clears observedDepartures on RT rollback or ETD re-entry", () => {
    const index = getTransitIndex(staticData);
    const startMs = Date.UTC(2026, 10, 19, 17, 0, 0);
    const baseClock = toServiceClock(new Date(startMs));
    const trip = findActiveTripOnCorridor(
      staticData,
      baseClock.serviceDate,
      "FTVL",
      "LAKE",
      baseClock.timeSec + 60,
    );
    const staticTrip = staticData.timetable.trips.find((t) => t.id === trip.tripId)!;
    const ftvlIdx = staticTrip.stopTimes.findIndex(
      ([pi]) => index.platformByIndex[pi]!.stationId === "FTVL",
    );
    const lakeIdx = ftvlIdx + 1;
    expect(ftvlIdx).toBeGreaterThan(0);
    const [, arrSec] = staticTrip.stopTimes[ftvlIdx]!;
    const ftvlStopId = index.platformByIndex[staticTrip.stopTimes[ftvlIdx]![0]]!.stopId;
    const lakeStopId = index.platformByIndex[staticTrip.stopTimes[lakeIdx]![0]]!.stopId;

    let now = startMs + (arrSec + 10 - baseClock.timeSec) * 1000;
    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData,
      snapshotStore: store,
      nowMs: () => now,
      logError: () => {},
    });

    const pushUpdate = (
      stopTimeUpdates: Array<{ stopId: string; delaySec: number }>,
      etdLeavingAtFtvl: boolean,
    ) =>
      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: now,
        tripUpdatesUpdatedAtMs: now,
        etdUpdatedAtMs: now,
        overlay: {
          updatedAtMs: now,
          trips: {
            [trip.tripId]: {
              tripId: trip.tripId,
              serviceDate: baseClock.serviceDate,
              delaySec: 0,
              stopTimeUpdates,
            },
          },
        },
        etdByStation: {
          FTVL: etdLeavingAtFtvl
            ? [
                {
                  destinationStationId: trip.terminusStationId,
                  destinationName: trip.terminusStationId,
                  minutes: 0,
                  isLeaving: true,
                  platformCode: trip.originPlatformCode,
                  lineId: trip.lineId,
                },
              ]
            : [],
        },
      }));

    watcher.start();
    // Tick 1: FTVL is first stop
    pushUpdate(
      [
        { stopId: ftvlStopId, delaySec: 0 },
        { stopId: lakeStopId, delaySec: 0 },
      ],
      false,
    );
    // Tick 2: Out-of-order [LAKE, FTVL] -> earliest stop is still FTVL, must NOT latch FTVL departure
    now += 10_000;
    pushUpdate(
      [
        { stopId: lakeStopId, delaySec: 0 },
        { stopId: ftvlStopId, delaySec: 0 },
      ],
      false,
    );
    expect(watcher.observedDepartures().has(trip.tripId)).toBe(false);

    // Tick 3: Real or glitch drop to LAKE -> latches observedDeparture at FTVL
    now += 10_000;
    pushUpdate([{ stopId: lakeStopId, delaySec: 0 }], false);
    expect(watcher.observedDepartures().get(trip.tripId)?.stationId).toBe("FTVL");

    // Tick 4: RT rolls back to FTVL -> clears stale observedDeparture at FTVL
    now += 10_000;
    pushUpdate(
      [
        { stopId: ftvlStopId, delaySec: 0 },
        { stopId: lakeStopId, delaySec: 0 },
      ],
      false,
    );
    expect(watcher.observedDepartures().has(trip.tripId)).toBe(false);

    // Tick 5: Drop to LAKE again -> latches FTVL, then ETD re-enters Leaving at FTVL -> clears it
    now += 10_000;
    pushUpdate([{ stopId: lakeStopId, delaySec: 0 }], false);
    expect(watcher.observedDepartures().get(trip.tripId)?.stationId).toBe("FTVL");
    now += 10_000;
    pushUpdate([{ stopId: lakeStopId, delaySec: 0 }], true);
    expect(watcher.observedDepartures().has(trip.tripId)).toBe(false);

    watcher.stop();
  });

  it("reset() wipes history, held trains, ETD pins, observed departures, and published disruptions", () => {
    const baseClock = toServiceClock(new Date(Date.UTC(2026, 10, 19, 17, 0, 0)));
    const trip = findActiveTripOnCorridor(
      staticData,
      baseClock.serviceDate,
      "FTVL",
      "COLS",
      baseClock.timeSec + 60,
    );
    const rawTrip = staticData.timetable.trips.find((t) => t.id === trip.tripId)!;
    const ftvlIdx = rawTrip.stopTimes.findIndex(([pi]) =>
      staticData.stations
        .find((s) => s.id === "FTVL")!
        .platforms.some((p) => p.stopId === staticData.timetable.platforms[pi]),
    );
    const colsIdx = ftvlIdx + 1;
    const ftvlArrSec = rawTrip.stopTimes[ftvlIdx]![1];
    let now = Date.UTC(2026, 10, 19, 17, 0, 0) + (ftvlArrSec - baseClock.timeSec) * 1000;

    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData,
      snapshotStore: store,
      nowMs: () => now,
      logError: () => {},
    });
    watcher.start();
    const pushTick = (isLeaving: boolean, delaySec: number, stopIndex: number) => {
      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: now,
        tripUpdatesUpdatedAtMs: now,
        etdUpdatedAtMs: now,
        alertsUpdatedAtMs: now,
        overlay: {
          updatedAtMs: now,
          trips: {
            [trip.tripId]: {
              tripId: trip.tripId,
              serviceDate: baseClock.serviceDate,
              delaySec,
              stopTimeUpdates: [{ stopIndex, delaySec }],
            },
          },
        },
        etdByStation: {
          FTVL: isLeaving
            ? [
                {
                  destinationStationId: trip.terminusStationId,
                  destinationName: trip.terminusStationId,
                  minutes: 0,
                  isLeaving: true,
                  platformCode: trip.originPlatformCode,
                  lineId: trip.lineId,
                },
              ]
            : [],
        },
        alerts: [
          {
            id: "alert-reset-1",
            source: "gtfs-rt",
            header: "Major delays between Fruitvale and Coliseum",
            description: "Train delays on corridor.",
            effect: "SIGNIFICANT_DELAYS",
            activePeriods: [{ startEpochSec: Math.floor(now / 1000) - 60 }],
            affectedLineIds: [trip.lineId],
            affectedStationIds: ["FTVL", "COLS"],
          },
        ],
      }));
    };

    pushTick(true, 0, ftvlIdx);
    now += 60_000;
    pushTick(true, 0, ftvlIdx);
    now += 60_000;
    pushTick(true, 120, ftvlIdx);
    expect(watcher.etdPinnedStations().size).toBeGreaterThan(0);
    expect(watcher.heldTrains().size).toBeGreaterThan(0);
    expect(watcher.current().length).toBeGreaterThan(0);

    watcher.reset();
    expect(watcher.heldTrains().size).toBe(0);
    expect(watcher.etdPinnedStations().size).toBe(0);
    expect(watcher.current()).toEqual([]);

    // Re-populate pin + first-clear departure, then reset() clears observedDepartures too
    now += 30_000;
    pushTick(true, 150, ftvlIdx);
    now += 30_000;
    pushTick(true, 150, colsIdx);
    expect(watcher.observedDepartures().size).toBeGreaterThan(0);

    watcher.reset();
    expect(watcher.heldTrains().size).toBe(0);
    expect(watcher.etdPinnedStations().size).toBe(0);
    expect(watcher.observedDepartures().size).toBe(0);
    expect(watcher.current()).toEqual([]);

    watcher.stop();
  });
});
