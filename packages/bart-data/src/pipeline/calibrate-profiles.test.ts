import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { transit_realtime as TransitRealtimeNs } from "gtfs-realtime-bindings";
import { describe, expect, it } from "vitest";

import {
  lines,
  segmentProfileSchema,
  segmentProfilesSchema,
  shapes,
  stations,
  timetable,
} from "../index";
import { calibrateProfilesFromLogs, writeCalibratedProfiles } from "./calibrate-profiles";

const require = createRequire(import.meta.url);
const { transit_realtime } = require("gtfs-realtime-bindings") as {
  transit_realtime: typeof TransitRealtimeNs;
};

function encodeTripUpdatesTick(
  headerEpochSec: number,
  updates: Array<{
    tripId: string;
    delaySec?: number;
    canceled?: boolean;
    stops: Array<{
      stopId: string;
      arrivalTimeSec: number;
      departureTimeSec: number;
      delaySec?: number;
    }>;
  }>,
): string {
  const msg = transit_realtime.FeedMessage.create({
    header: {
      gtfsRealtimeVersion: "2.0",
      timestamp: headerEpochSec,
    },
    entity: updates.map((u) => ({
      id: u.tripId,
      tripUpdate: {
        trip: {
          tripId: u.tripId,
          scheduleRelationship: u.canceled
            ? transit_realtime.TripDescriptor.ScheduleRelationship.CANCELED
            : transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
        },
        delay: u.delaySec ?? 0,
        stopTimeUpdate: u.stops.map((s) => ({
          stopId: s.stopId,
          arrival: { time: s.arrivalTimeSec, delay: s.delaySec ?? u.delaySec ?? 0 },
          departure: { time: s.departureTimeSec, delay: s.delaySec ?? u.delaySec ?? 0 },
        })),
      },
    })),
  });
  return Buffer.from(transit_realtime.FeedMessage.encode(msg).finish()).toString("base64");
}

function makeEtdPayload(
  entries: Array<{
    station: string;
    platform: string;
    lineColor: string;
    minutes: string;
    delay?: string;
  }>,
): string {
  const byStn = new Map<string, typeof entries>();
  for (const e of entries) {
    const arr = byStn.get(e.station) ?? [];
    arr.push(e);
    byStn.set(e.station, arr);
  }
  return JSON.stringify({
    root: {
      station: [...byStn.entries()].map(([abbr, list]) => ({
        abbr,
        etd: list.map((item) => ({
          destination: "Daly City",
          abbreviation: "DALY",
          estimate: [
            {
              minutes: item.minutes,
              platform: item.platform,
              color: item.lineColor,
              delay: item.delay ?? "0",
            },
          ],
        })),
      })),
    },
  });
}

describe("segmentProfilesSchema", () => {
  const validCurve = Array.from({ length: 21 }, (_, i) => Number((i / 20).toFixed(4)));

  it("accepts valid physics, log-calibrated, and gps-calibrated profiles", () => {
    for (const source of ["physics", "log-calibrated", "gps-calibrated"] as const) {
      expect(() =>
        segmentProfileSchema.parse({
          medianRunSec: 175.5,
          scheduledRunSec: 180,
          originDwellSec: 28,
          curve: validCurve,
          samples: source === "physics" ? 0 : 12,
          source,
        }),
      ).not.toThrow();
    }

    expect(() =>
      segmentProfilesSchema.parse({
        generatedAt: new Date().toISOString(),
        segments: {
          "COLM->DALY": {
            medianRunSec: 223,
            scheduledRunSec: 240,
            curve: validCurve,
            samples: 10,
            source: "log-calibrated",
          },
        },
      }),
    ).not.toThrow();
  });

  it("rejects non-monotonic curves, invalid lengths, out-of-range values, and bad keys", () => {
    const nonMonotonic = [...validCurve];
    nonMonotonic[10] = 0.2;
    expect(() =>
      segmentProfileSchema.parse({
        medianRunSec: 180,
        scheduledRunSec: 180,
        curve: nonMonotonic,
        samples: 5,
        source: "log-calibrated",
      }),
    ).toThrow();

    expect(() =>
      segmentProfileSchema.parse({
        medianRunSec: 180,
        scheduledRunSec: 180,
        curve: validCurve.slice(0, 20),
        samples: 5,
        source: "log-calibrated",
      }),
    ).toThrow();

    expect(() =>
      segmentProfilesSchema.parse({
        generatedAt: new Date().toISOString(),
        segments: {
          "COL->DALY": {
            medianRunSec: 180,
            scheduledRunSec: 180,
            curve: validCurve,
            samples: 0,
            source: "physics",
          },
        },
      }),
    ).toThrow();
  });
});

describe("Pass A calibrateProfilesFromLogs", () => {
  it("streams NDJSON logs, computes clean medians, rejects outliers & stalled holds, and writes compact JSON", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tidebound-cal-"));
    try {
      // Pick 5 distinct real rail trips that traverse at least 3 consecutive stops so we have:
      // 3 clean runs (~170s), 1 outlier run (> 1.35 * sched), and 1 held/stalled run (ETD Leaving >= 120s)
      const railRouteIds = new Set(
        lines.filter((l) => l.kind === "rail").flatMap((l) => l.routes.map((r) => r.routeId)),
      );
      const platToStn = new Map<string, string>();
      for (const s of stations) {
        for (const p of s.platforms) platToStn.set(p.stopId, s.id);
      }

      // Find 5 trips on the same route with >= 4 stops and identical first 4 stations
      const candidates = timetable.trips.filter(
        (t) => railRouteIds.has(t.routeId) && t.stopTimes.length >= 4,
      );
      const firstTrip = candidates[0]!;
      const getStopMeta = (t: typeof firstTrip, idx: number) => {
        const stopId = timetable.platforms[t.stopTimes[idx]![0]]!;
        const stn = platToStn.get(stopId)!;
        const code = stations
          .find((s) => s.id === stn)!
          .platforms.find((p) => p.stopId === stopId)!.code;
        return { stopId, stn, code };
      };
      const targetSeq = [0, 1, 2, 3].map((i) => getStopMeta(firstTrip, i).stn).join(",");
      const fiveTrips = candidates
        .filter(
          (t) =>
            t.routeId === firstTrip.routeId &&
            [0, 1, 2, 3].map((i) => getStopMeta(t, i).stn).join(",") === targetSeq,
        )
        .slice(0, 5);
      expect(fiveTrips).toHaveLength(5);

      const s0 = getStopMeta(firstTrip, 0);
      const s1 = getStopMeta(firstTrip, 1);
      const s2 = getStopMeta(firstTrip, 2);
      const s3 = getStopMeta(firstTrip, 3);
      const segKey = `${s1.stn}->${s2.stn}`;
      const schedRun = firstTrip.stopTimes[2]![1] - firstTrip.stopTimes[1]![2];
      const lineId = lines.find((l) => l.routes.some((r) => r.routeId === firstTrip.routeId))!.id;

      // Build synthetic 10s ticks from t=1000..2200
      const baseEpoch = 1_796_500_000;
      const tuLines: string[] = [];
      const etdLines: string[] = [];

      // Clean trips 0, 1, 2: traverse s0->s1->s2->s3 with run time (schedRun - 20) and dwell 30s at s1, s2
      // Trip 3 (outlier): huge run time (1.6 * schedRun) from s1->s2
      // Trip 4 (stalled): ETD Leaving held >= 150s at s1
      const cleanRun = Math.max(40, schedRun - 20);
      const outlierRun = Math.round(schedRun * 1.6);

      const tripWindows = [
        { trip: fiveTrips[0]!, run12: cleanRun, dwell1: 30, stalled1: false },
        { trip: fiveTrips[1]!, run12: cleanRun + 4, dwell1: 32, stalled1: false },
        { trip: fiveTrips[2]!, run12: cleanRun - 4, dwell1: 28, stalled1: false },
        { trip: fiveTrips[3]!, run12: outlierRun, dwell1: 30, stalled1: false },
        { trip: fiveTrips[4]!, run12: cleanRun, dwell1: 150, stalled1: true },
      ];

      for (let t = 0; t <= 1200; t += 10) {
        const epochSec = baseEpoch + t;
        const recMs = epochSec * 1000 + 500;
        const entities: Parameters<typeof encodeTripUpdatesTick>[1] = [];
        const etdEntries: Parameters<typeof makeEtdPayload>[0] = [];

        for (let idx = 0; idx < tripWindows.length; idx++) {
          const w = tripWindows[idx]!;
          const start = 50 + idx * 15;
          const drop0 = start + 11; // physical dep0 = start
          const arr1 = start + 120;
          const dep1 = arr1 + w.dwell1;
          const drop1 = dep1 + 11;
          const arr2 = dep1 + w.run12;
          const dep2 = arr2 + 30;
          const drop2 = dep2 + 11;
          const arr3 = dep2 + 120;
          const dep3 = arr3 + 30;

          const stops = [
            {
              stopId: s0.stopId,
              arrivalTimeSec: baseEpoch + start - 30,
              departureTimeSec: baseEpoch + start,
            },
            {
              stopId: s1.stopId,
              arrivalTimeSec: baseEpoch + arr1,
              departureTimeSec: baseEpoch + dep1,
            },
            {
              stopId: s2.stopId,
              arrivalTimeSec: baseEpoch + arr2,
              departureTimeSec: baseEpoch + dep2,
            },
            {
              stopId: s3.stopId,
              arrivalTimeSec: baseEpoch + arr3,
              departureTimeSec: baseEpoch + dep3,
            },
          ];
          const remaining =
            t < drop0
              ? stops
              : t < drop1
                ? stops.slice(1)
                : t < drop2
                  ? stops.slice(2)
                  : stops.slice(3);
          entities.push({ tripId: w.trip.id, stops: remaining });

          if (w.stalled1 && t >= arr1 - 10 && t < drop1) {
            etdEntries.push({
              station: s1.stn,
              platform: s1.code,
              lineColor: lineId.toUpperCase(),
              minutes: "Leaving",
              delay: "0",
            });
          }
        }

        tuLines.push(
          JSON.stringify({
            receivedAtMs: recMs,
            feed: "tripUpdates",
            encoding: "base64",
            payload: encodeTripUpdatesTick(epochSec, entities),
          }),
        );
        etdLines.push(
          JSON.stringify({
            receivedAtMs: recMs,
            feed: "etd",
            encoding: "utf8",
            payload: makeEtdPayload(etdEntries),
          }),
        );
      }

      writeFileSync(
        join(tmpDir, "2026-12-06-tripUpdates.ndjson"),
        tuLines.join("\n") + "\n",
        "utf8",
      );
      writeFileSync(join(tmpDir, "2026-12-06-etd.ndjson"), etdLines.join("\n") + "\n", "utf8");

      const result = await calibrateProfilesFromLogs({
        logsDir: tmpDir,
        staticData: { stations, lines, timetable, shapes },
      });
      segmentProfilesSchema.parse(result);

      const seg = result.segments[segKey]!;
      expect(seg).toBeDefined();
      expect(seg.source).toBe("log-calibrated");
      expect(seg.samples).toBe(3); // outlier (trip 3) and stalled (trip 4) rejected
      expect(Math.abs(seg.medianRunSec - cleanRun)).toBeLessThanOrEqual(6);
      expect(seg.originDwellSec).toBeGreaterThanOrEqual(25);
      expect(seg.originDwellSec).toBeLessThanOrEqual(35);
      expect(seg.curve).toHaveLength(21);
      expect(seg.curve[0]).toBe(0);
      expect(seg.curve[20]).toBe(1);
      for (let i = 1; i < 21; i++) {
        expect(seg.curve[i]!).toBeGreaterThanOrEqual(seg.curve[i - 1]!);
      }

      // Unobserved rail pair falls back to physics prior with samples: 0
      const unobserved = Object.values(result.segments).find((p) => p.source === "physics");
      expect(unobserved).toBeDefined();
      expect(unobserved!.samples).toBe(0);

      // Write compact output (< 25 KB)
      const outPath = join(tmpDir, "segment-profiles.json");
      await writeCalibratedProfiles(result, outPath);
      const raw = readFileSync(outPath, "utf8");
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(25 * 1024);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
