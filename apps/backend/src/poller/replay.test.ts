import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  deriveDisruptions,
  deriveLineHealth,
  deriveTrainPosition,
  deriveTrainPositions,
  deriveUpcomingStops,
  getTransitIndex,
  isGhostUnconfirmedLeg,
  planSync,
  resolveDepartures,
  toServiceClock,
  type BartStaticData,
  type Disruption,
} from "@tidebound/bart-math";
import { afterEach, describe, expect, it } from "vitest";

import { DisruptionWatcher } from "../disruptions/watcher";
import { InMemorySnapshotStore } from "../stores/snapshot-store";
import {
  parseAlertsProtobuf,
  parseLegacyElevatorsJson,
  parseLegacyEtdJson,
  parseTripUpdatesProtobuf,
} from "./parsers";

interface FixtureTick {
  receivedAtMs: number;
  tripUpdatesBase64: string;
  etd: { receivedAtMs: number; payload: unknown };
  alerts: { receivedAtMs: number; base64: string };
  elevators: { receivedAtMs: number; payload: unknown };
}

interface FixtureTicksFile {
  scenario: string;
  extractedFrom: { date: string; startIndex: number };
  ticks: FixtureTick[];
}

interface ScenarioFixture {
  name: string;
  staticData: BartStaticData;
  ticksFile: FixtureTicksFile;
}

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__");

function loadScenario(name: string): ScenarioFixture {
  const dir = path.join(FIXTURES_DIR, name);
  const staticData = JSON.parse(
    readFileSync(path.join(dir, "static.json"), "utf8"),
  ) as BartStaticData;
  const ticksFile = JSON.parse(
    readFileSync(path.join(dir, "ticks.json"), "utf8"),
  ) as FixtureTicksFile;
  return { name, staticData, ticksFile };
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function expectFiniteNumber(value: number | undefined, label: string): void {
  if (value === undefined) return;
  expect(Number.isFinite(value), `${label} should be finite, got ${value}`).toBe(true);
}

const SCENARIOS = [
  "peak-disrupted",
  "steady-baseline",
  "post-midnight",
  "dec7-meltdown",
] as const;

describe("NDJSON feed replay", () => {
  const activeWatchers: DisruptionWatcher[] = [];

  afterEach(() => {
    while (activeWatchers.length > 0) {
      activeWatchers.pop()!.stop();
    }
  });

  function startWatcher(staticData: BartStaticData, initialNowMs: number) {
    let currentNowMs = initialNowMs;
    const store = new InMemorySnapshotStore();
    const watcher = new DisruptionWatcher({
      staticData,
      snapshotStore: store,
      nowMs: () => currentNowMs,
      logError: (msg, err) => {
        throw new Error(`${msg}: ${String(err)}`);
      },
    });
    activeWatchers.push(watcher);
    watcher.start();
    return {
      store,
      watcher,
      setNowMs: (ms: number) => {
        currentNowMs = ms;
      },
    };
  }

  for (const scenarioName of SCENARIOS) {
    describe(scenarioName, () => {
      const { staticData, ticksFile } = loadScenario(scenarioName);
      const index = getTransitIndex(staticData);
      const validStationNames = new Set(staticData.stations.map((s) => s.name));
      const rawCorridorHeadsigns = new Set(
        staticData.timetable.trips
          .map((t) => t.headsign)
          .filter((h) => !validStationNames.has(h) && h.includes(" / ")),
      );

      it("replays all 3 ticks with zero NaNs, normalized headsigns, ghost filtering, and valid sync", () => {
        expect(ticksFile.ticks).toHaveLength(3);

        // Confirm the frozen static fixture actually contains raw corridor headsigns so the leak check is non-vacuous.
        expect(rawCorridorHeadsigns.size).toBeGreaterThan(0);
        expect(rawCorridorHeadsigns.has("SFO / SF / Antioch")).toBe(true);

        let previousDisruptions: Disruption[] = [];
        let sawHiddenGhost = false;

        for (const tick of ticksFile.ticks) {
          const now = new Date(tick.receivedAtMs);
          const clock = toServiceClock(now);

          const overlay = parseTripUpdatesProtobuf(
            decodeBase64(tick.tripUpdatesBase64),
            staticData,
            tick.receivedAtMs,
          );
          const gtfsRtAlerts = parseAlertsProtobuf(decodeBase64(tick.alerts.base64), staticData);
          const elevAlerts = parseLegacyElevatorsJson(tick.elevators.payload, staticData);
          const alerts = [...gtfsRtAlerts, ...elevAlerts];
          const etdByStation = parseLegacyEtdJson(tick.etd.payload);

          const trains = deriveTrainPositions(staticData, overlay, now, {
            hideUnconfirmedRealtime: true,
          });
          const unfilteredTrains = deriveTrainPositions(staticData, overlay, now, {
            hideUnconfirmedRealtime: false,
          });
          expect(trains.length).toBeGreaterThan(0);
          if (unfilteredTrains.length > trains.length) {
            sawHiddenGhost = true;
          }

          const unmatched = new Set(overlay.unmatchedStopIds ?? []);
          for (const train of trains) {
            expectFiniteNumber(train.lat, `${scenarioName} train.lat`);
            expectFiniteNumber(train.lng, `${scenarioName} train.lng`);
            expectFiniteNumber(train.bearingDeg, `${scenarioName} train.bearingDeg`);
            expectFiniteNumber(train.progress, `${scenarioName} train.progress`);
            expectFiniteNumber(train.delaySec, `${scenarioName} train.delaySec`);
            expectFiniteNumber(train.etaNextSec, `${scenarioName} train.etaNextSec`);
            expectFiniteNumber(train.heldSec, `${scenarioName} train.heldSec`);
            expectFiniteNumber(train.heldSinceMs, `${scenarioName} train.heldSinceMs`);
            expect(train.etaNextSec).toBeGreaterThanOrEqual(0);

            expect(validStationNames.has(train.headsign)).toBe(true);
            expect(rawCorridorHeadsigns.has(train.headsign)).toBe(false);
            expect(train.headsign).not.toBe("SFO / SF / Antioch");

            const route = index.routeById.get(train.routeId);
            if (route?.realtime) {
              const isAntiochUnmatched =
                unmatched.has(train.nextPlatformStopId) ||
                train.previousStationId === "PCTR" ||
                train.previousStationId === "ANTC" ||
                train.nextStationId === "PCTR" ||
                train.nextStationId === "ANTC";
              if (!isAntiochUnmatched) {
                expect(train.realtime).toBe(true);
              }
            }
          }

          for (const stationId of ["ROCK", "19TH", "PCTR"] as const) {
            const estimates = etdByStation[stationId] ?? [];
            const resolved = resolveDepartures(staticData, overlay, {
              stationId,
              estimates,
              now,
            });
            for (const dep of resolved) {
              if (!dep) continue;
              expectFiniteNumber(dep.departureSec, `${stationId} departureSec`);
              expectFiniteNumber(dep.scheduledDepartureSec, `${stationId} scheduledDepartureSec`);
              expectFiniteNumber(dep.timeDiffSec, `${stationId} timeDiffSec`);
              expectFiniteNumber(dep.confidence, `${stationId} confidence`);
              expect(validStationNames.has(dep.headsign)).toBe(true);
              expect(rawCorridorHeadsigns.has(dep.headsign)).toBe(false);
              expect(dep.headsign).not.toBe("SFO / SF / Antioch");
            }
          }

          const disruptions = deriveDisruptions(staticData, overlay, {
            now,
            trains,
            liveFresh: true,
            alerts,
            previous: previousDisruptions,
          });
          previousDisruptions = disruptions;
          for (const d of disruptions) {
            expectFiniteNumber(d.sinceMs, `${d.id} sinceMs`);
            expectFiniteNumber(d.delaySec, `${d.id} delaySec`);
            expectFiniteNumber(d.untilSec, `${d.id} untilSec`);
          }

          const sync = planSync(staticData, overlay, {
            riders: [
              { id: "r1", origin: "ROCK" },
              { id: "r2", origin: "19TH" },
            ],
            destination: "EMBR",
            serviceDate: clock.serviceDate,
            timeSec: clock.timeSec,
          });
          expect(sync).not.toBeNull();
          expectFiniteNumber(sync!.meetTimeSec, "sync.meetTimeSec");
          expectFiniteNumber(sync!.totalWaitSec, "sync.totalWaitSec");
          expectFiniteNumber(sync!.arrivalSpreadSec, "sync.arrivalSpreadSec");
          expectFiniteNumber(sync!.scoreSec, "sync.scoreSec");
          for (const rp of sync!.riders) {
            expectFiniteNumber(rp.departureSec, "rider.departureSec");
            expectFiniteNumber(rp.arrivalAtMeetSec, "rider.arrivalAtMeetSec");
            expectFiniteNumber(rp.finalArrivalSec, "rider.finalArrivalSec");
            expectFiniteNumber(rp.meetWaitSec, "rider.meetWaitSec");
            expect(rp.legs.length).toBeGreaterThan(0);
            for (const leg of rp.legs) {
              expectFiniteNumber(leg.departureSec, "leg.departureSec");
              expectFiniteNumber(leg.arrivalSec, "leg.arrivalSec");
              expect(leg.arrivalSec).toBeGreaterThanOrEqual(leg.departureSec);
              expect(validStationNames.has(leg.headsign)).toBe(true);
              expect(rawCorridorHeadsigns.has(leg.headsign)).toBe(false);
              expect(leg.headsign).not.toBe("SFO / SF / Antioch");
              const originEtds = (etdByStation[leg.originStationId] ?? []).map((e) => ({
                lineId: e.lineId,
                platformCode: e.platformCode,
                minutes: e.minutes,
                isLeaving: e.isLeaving,
                destinationStationId: e.destinationStationId,
                destinationName: e.destinationName,
                direction: e.direction,
              }));
              expect(
                isGhostUnconfirmedLeg(
                  staticData,
                  overlay,
                  originEtds,
                  leg,
                  clock,
                  true,
                  originEtds.length > 0,
                ),
              ).toBe(false);
            }
          }
        }

        expect(sawHiddenGhost).toBe(true);
      });
    });
  }

  it("peak-disrupted: parses active GTFS-RT & elevator alerts, resolves eBART despite unmatchedStopIds, and keeps DisruptionWatcher steady", () => {
    const { staticData, ticksFile } = loadScenario("peak-disrupted");
    const { store, watcher, setNowMs } = startWatcher(staticData, ticksFile.ticks[0]!.receivedAtMs);

    const disruptionSnapshots: string[][] = [];

    for (const tick of ticksFile.ticks) {
      setNowMs(tick.receivedAtMs);
      const overlay = parseTripUpdatesProtobuf(
        decodeBase64(tick.tripUpdatesBase64),
        staticData,
        tick.receivedAtMs,
      );
      const gtfsRtAlerts = parseAlertsProtobuf(decodeBase64(tick.alerts.base64), staticData);
      const elevAlerts = parseLegacyElevatorsJson(tick.elevators.payload, staticData);
      const etdByStation = parseLegacyEtdJson(tick.etd.payload);
      const alerts = [...gtfsRtAlerts, ...elevAlerts];

      // Active GTFS-RT + elevator alerts
      expect(gtfsRtAlerts.length).toBeGreaterThan(0);
      expect(elevAlerts.length).toBeGreaterThan(0);
      expect(elevAlerts.some((a) => a.affectedStationIds.includes("MCAR"))).toBe(true);

      // Antioch eBART unmatchedStopIds + live ETD resolution
      expect(overlay.unmatchedStopIds).toBeDefined();
      expect(overlay.unmatchedStopIds!.some((id) => id.startsWith("E20-") || id.startsWith("E30-"))).toBe(
        true,
      );
      expect((etdByStation["ANTC"] ?? []).length).toBeGreaterThan(0);
      const pctrEtds = etdByStation["PCTR"] ?? [];
      expect(pctrEtds.length).toBeGreaterThan(0);
      const pctrResolved = resolveDepartures(staticData, overlay, {
        stationId: "PCTR",
        estimates: pctrEtds,
        now: new Date(tick.receivedAtMs),
      });
      const resolvedNorth = pctrResolved.filter(
        (r, i): r is NonNullable<typeof r> => r !== null && pctrEtds[i]?.direction === "North",
      );
      expect(resolvedNorth.length).toBeGreaterThan(0);
      expect(resolvedNorth.every((r) => r.headsign === "Antioch")).toBe(true);
      const resolvedSouth = pctrResolved.filter(
        (r, i): r is NonNullable<typeof r> => r !== null && pctrEtds[i]?.direction === "South",
      );
      expect(resolvedSouth.length).toBeGreaterThan(0);
      expect(resolvedSouth.every((r) => r.headsign === "San Francisco International Airport")).toBe(
        true,
      );

      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: tick.receivedAtMs,
        tripUpdatesUpdatedAtMs: tick.receivedAtMs,
        etdUpdatedAtMs: tick.etd.receivedAtMs,
        alertsUpdatedAtMs: tick.alerts.receivedAtMs,
        overlay,
        etdByStation,
        alerts,
      }));

      const active = watcher.current();
      expect(active.length).toBeGreaterThan(0);
      // GTFS-RT alert attaches to the delayed stretch; elevator alerts never attach to stretches.
      const elevIds = new Set(elevAlerts.map((a) => a.id));
      for (const d of active) {
        for (const aid of d.alertIds) {
          expect(elevIds.has(aid)).toBe(false);
        }
      }
      expect(active.some((d) => d.alertIds.length > 0)).toBe(true);
      disruptionSnapshots.push(active.map((d) => d.id));
    }

    // No flickering: identical active disruption ID(s) across all 3 consecutive 10s ticks
    expect(disruptionSnapshots[1]).toEqual(disruptionSnapshots[0]);
    expect(disruptionSnapshots[2]).toEqual(disruptionSnapshots[0]);
  });

  it("steady-baseline: DisruptionWatcher reports zero disruptions without false-positive flicker", () => {
    const { staticData, ticksFile } = loadScenario("steady-baseline");
    const { store, watcher, setNowMs } = startWatcher(staticData, ticksFile.ticks[0]!.receivedAtMs);

    for (const tick of ticksFile.ticks) {
      setNowMs(tick.receivedAtMs);
      const overlay = parseTripUpdatesProtobuf(
        decodeBase64(tick.tripUpdatesBase64),
        staticData,
        tick.receivedAtMs,
      );
      const alerts = [
        ...parseAlertsProtobuf(decodeBase64(tick.alerts.base64), staticData),
        ...parseLegacyElevatorsJson(tick.elevators.payload, staticData),
      ];
      const etdByStation = parseLegacyEtdJson(tick.etd.payload);

      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: tick.receivedAtMs,
        tripUpdatesUpdatedAtMs: tick.receivedAtMs,
        etdUpdatedAtMs: tick.etd.receivedAtMs,
        alertsUpdatedAtMs: tick.alerts.receivedAtMs,
        overlay,
        etdByStation,
        alerts,
      }));

      expect(watcher.current()).toEqual([]);
    }
  });

  it("post-midnight: resolves >= 86400s trips to prior serviceDate 20261204 with unwrapped ETAs", () => {
    const { staticData, ticksFile } = loadScenario("post-midnight");

    for (const tick of ticksFile.ticks) {
      const now = new Date(tick.receivedAtMs);
      const clock = toServiceClock(now);
      expect(clock.serviceDate).toBe("20261204");
      expect(clock.timeSec).toBeGreaterThanOrEqual(86_400);

      const overlay = parseTripUpdatesProtobuf(
        decodeBase64(tick.tripUpdatesBase64),
        staticData,
        tick.receivedAtMs,
      );
      const etdByStation = parseLegacyEtdJson(tick.etd.payload);
      const trains = deriveTrainPositions(staticData, overlay, now, {
        hideUnconfirmedRealtime: true,
      });
      expect(trains.length).toBeGreaterThan(0);
      for (const train of trains) {
        expect(train.etaNextSec).toBeGreaterThanOrEqual(0);
      }

      // Live eBART departures at PCTR even with E20-1 in overlay.unmatchedStopIds
      expect(overlay.unmatchedStopIds).toContain("E20-1");
      const pctrResolved = resolveDepartures(staticData, overlay, {
        stationId: "PCTR",
        estimates: etdByStation["PCTR"] ?? [],
        now,
      });
      const validPctr = pctrResolved.filter((r): r is NonNullable<typeof r> => r !== null);
      expect(validPctr.length).toBeGreaterThan(0);
      for (const dep of validPctr) {
        expect(dep.departureSec).toBeGreaterThanOrEqual(86_400);
        expect(dep.scheduledDepartureSec).toBeGreaterThanOrEqual(86_400);
        const etaSec = dep.departureSec - clock.timeSec;
        expect(etaSec).toBeGreaterThanOrEqual(0);
      }

      const sync = planSync(staticData, overlay, {
        riders: [
          { id: "r1", origin: "ROCK" },
          { id: "r2", origin: "19TH" },
        ],
        destination: "EMBR",
        serviceDate: clock.serviceDate,
        timeSec: clock.timeSec,
      });
      expect(sync).not.toBeNull();
      expect(sync!.serviceDate).toBe("20261204");
      for (const rp of sync!.riders) {
        expect(rp.departureSec).toBeGreaterThanOrEqual(86_400);
        expect(rp.finalArrivalSec).toBeGreaterThanOrEqual(rp.departureSec);
      }
    }
  });

  it("dec7-meltdown: synthesizes unscheduled ADDED short-turns, detects Green-line corridor loss, and avoids false closures on normal fixtures", () => {
    // 1. Existing baseline/disrupted/post-midnight fixtures must emit ZERO no-service closures
    for (const cleanName of ["steady-baseline", "peak-disrupted", "post-midnight", "evening-peak-sync"] as const) {
      const { staticData: s, ticksFile: tf } = loadScenario(cleanName);
      for (const tick of tf.ticks) {
        const now = new Date(tick.receivedAtMs);
        const overlay = parseTripUpdatesProtobuf(
          decodeBase64(tick.tripUpdatesBase64),
          s,
          tick.receivedAtMs,
        );
        const trains = deriveTrainPositions(s, overlay, now, { hideUnconfirmedRealtime: true });
        const disruptions = deriveDisruptions(s, overlay, { now, trains, liveFresh: true });
        expect(
          disruptions.filter((d) => d.kind === "no-service"),
          `${cleanName} should not trigger false no-service closures`,
        ).toEqual([]);
      }
    }

    // 2. Dec 7 meltdown replay verifies ADDED trains + Green corridor loss
    const { staticData, ticksFile } = loadScenario("dec7-meltdown");
    const { store, watcher, setNowMs } = startWatcher(staticData, ticksFile.ticks[0]!.receivedAtMs);

    for (let i = 0; i < ticksFile.ticks.length; i++) {
      const tick = ticksFile.ticks[i]!;
      const now = new Date(tick.receivedAtMs);
      setNowMs(tick.receivedAtMs);
      const overlay = parseTripUpdatesProtobuf(
        decodeBase64(tick.tripUpdatesBase64),
        staticData,
        tick.receivedAtMs,
      );
      const alerts = [
        ...parseAlertsProtobuf(decodeBase64(tick.alerts.base64), staticData),
        ...parseLegacyElevatorsJson(tick.elevators.payload, staticData),
      ];
      const etdByStation = parseLegacyEtdJson(tick.etd.payload);

      const trains = deriveTrainPositions(staticData, overlay, now, {
        hideUnconfirmedRealtime: true,
      });

      // Trip 101170510 is ADDED in EMBR->MONT->BALB (drops EMBR by tick 1 yet stays continuously tracked)
      const added101 = trains.find((t) => t.tripId === "101170510");
      expect(added101, `tick ${i} missing ADDED 101170510`).toBeDefined();
      expect(added101!.realtime).toBe(true);
      expect(added101!.headsign).toBe("Balboa Park");
      expect(deriveTrainPosition(staticData, overlay, "101170510", now)).toBeDefined();
      const upcoming101 = deriveUpcomingStops(staticData, overlay, "101170510", now);
      expect(upcoming101).not.toBeNull();
      expect(upcoming101!.length).toBeGreaterThanOrEqual(5);

      if (i >= 1) {
        // 113170410 (19TH -> BALB) enters the approach window at tick 1
        const added113 = trains.find((t) => t.tripId === "113170410");
        expect(added113, `tick ${i} missing ADDED 113170410`).toBeDefined();
        expect(added113!.realtime).toBe(true);
        expect(added113!.headsign).toBe("Balboa Park");
      }

      // Unmatched eBART trip IDs (684..697) must NOT be synthesized as separate duplicate trains
      for (const ebartId of ["684", "691", "693"]) {
        expect(trains.find((t) => t.tripId === ebartId)).toBeUndefined();
      }

      const health = deriveLineHealth(staticData, overlay, now, { trains });
      expect(health.every((h) => h.lineId && Number.isFinite(h.activeTrains))).toBe(true);

      store.update((cur) => ({
        ...cur,
        version: cur.version + 1,
        updatedAtMs: tick.receivedAtMs,
        tripUpdatesUpdatedAtMs: tick.receivedAtMs,
        etdUpdatedAtMs: tick.etd.receivedAtMs,
        alertsUpdatedAtMs: tick.alerts.receivedAtMs,
        overlay,
        etdByStation,
        alerts,
      }));

      const closures = watcher.current().filter((d) => d.kind === "no-service");
      expect(closures.some((d) => d.lineId === "green" && d.directionId === 1)).toBe(true);
      expect(closures.some((d) => d.lineId === "green" && d.directionId === 0)).toBe(true);
    }
  });
});
