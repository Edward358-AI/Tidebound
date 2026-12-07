import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import {
  alignTracesWithLogs,
  calibrateProfilesFromLogs,
  calibrateProfilesFromTraces,
  isUndergroundSegment,
  parseGpxTrace,
  parseJsonTrace,
  writeCalibratedProfiles,
} from "./calibrate-profiles";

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

  it("calibrates penultimate-to-final terminal segments and enforces >= 15s minimum dwell floor", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tidebound-cal-term-"));
    try {
      const railRouteIds = new Set(
        lines.filter((l) => l.kind === "rail").flatMap((l) => l.routes.map((r) => r.routeId)),
      );
      const platToStn = new Map<string, string>();
      for (const s of stations) {
        for (const p of s.platforms) platToStn.set(p.stopId, s.id);
      }

      const candidates = timetable.trips.filter(
        (t) => railRouteIds.has(t.routeId) && t.stopTimes.length >= 4,
      );
      const baseTrip = candidates[0]!;
      const stopSeq = (t: typeof baseTrip) =>
        t.stopTimes.map((st) => platToStn.get(timetable.platforms[st[0]]!)!).join(",");
      const targetSeq = stopSeq(baseTrip);
      const fourTrips = candidates
        .filter((t) => t.routeId === baseTrip.routeId && stopSeq(t) === targetSeq)
        .slice(0, 4);
      expect(fourTrips).toHaveLength(4);

      const n = baseTrip.stopTimes.length;
      const metaAt = (idx: number) => {
        const stopId = timetable.platforms[baseTrip.stopTimes[idx]![0]]!;
        return { stopId, stn: platToStn.get(stopId)! };
      };
      const sPrev2 = metaAt(n - 3);
      const sPen = metaAt(n - 2);
      const sLast = metaAt(n - 1);
      const penSegKey = `${sPrev2.stn}->${sPen.stn}`;
      const termSegKey = `${sPen.stn}->${sLast.stn}`;
      const schedTermRun =
        baseTrip.stopTimes[n - 1]![1] - baseTrip.stopTimes[n - 2]![2];
      const cleanTermRun = Math.max(40, schedTermRun - 10);

      const baseEpoch = 1_796_510_000;
      const tuLines: string[] = [];

      // Trips 0..2: noisy 7s dwell at sPrev2 (rejected by >=15s floor), clean terminal arrival then drop.
      // Trip 3: delayed (200s) approaching terminal -> rejected from terminal sample count.
      for (let t = 0; t <= 700; t += 10) {
        const epochSec = baseEpoch + t;
        const entities: Parameters<typeof encodeTripUpdatesTick>[1] = [];

        for (let idx = 0; idx < fourTrips.length; idx++) {
          const trip = fourTrips[idx]!;
          const start = 40 + idx * 10;
          const arrPrev2 = start;
          const depPrev2 = arrPrev2 + 7; // noisy 7s dwell (physically impossible, < 15s)
          const dropPrev2 = depPrev2 + 11;
          const arrPen = depPrev2 + 100;
          const depPen = arrPen + 25; // valid 25s dwell
          const dropPen = depPen + 11;
          const arrLast = depPen + cleanTermRun;
          const dropLast = arrLast + 10;
          const delayLast = idx === 3 ? 200 : 0;

          if (t >= dropLast) continue; // trip completes and vanishes from feed at terminal

          const stops = [
            {
              stopId: sPrev2.stopId,
              arrivalTimeSec: baseEpoch + arrPrev2,
              departureTimeSec: baseEpoch + depPrev2,
            },
            {
              stopId: sPen.stopId,
              arrivalTimeSec: baseEpoch + arrPen,
              departureTimeSec: baseEpoch + depPen,
            },
            {
              stopId: sLast.stopId,
              arrivalTimeSec: baseEpoch + arrLast,
              departureTimeSec: baseEpoch + arrLast,
              delaySec: t >= dropPen ? delayLast : 0,
            },
          ];
          const remaining = t < dropPrev2 ? stops : t < dropPen ? stops.slice(1) : stops.slice(2);
          entities.push({ tripId: trip.id, stops: remaining });
        }

        tuLines.push(
          JSON.stringify({
            receivedAtMs: epochSec * 1000 + 400,
            feed: "tripUpdates",
            encoding: "base64",
            payload: encodeTripUpdatesTick(epochSec, entities),
          }),
        );
      }

      writeFileSync(
        join(tmpDir, "2026-12-06-tripUpdates.ndjson"),
        tuLines.join("\n") + "\n",
        "utf8",
      );

      const result = await calibrateProfilesFromLogs({
        logsDir: tmpDir,
        staticData: { stations, lines, timetable, shapes },
      });
      segmentProfilesSchema.parse(result);

      const termSeg = result.segments[termSegKey]!;
      expect(termSeg).toBeDefined();
      expect(termSeg.source).toBe("log-calibrated");
      expect(termSeg.samples).toBe(3); // delayed trip 3 excluded
      expect(Math.abs(termSeg.medianRunSec - cleanTermRun)).toBeLessThanOrEqual(4);
      expect(termSeg.originDwellSec).toBeGreaterThanOrEqual(20);
      expect(termSeg.originDwellSec).toBeLessThanOrEqual(30);

      // Single-digit noisy dwell (7s) at sPrev2 must not be emitted
      const penSeg = result.segments[penSegKey]!;
      if (penSeg?.originDwellSec !== undefined) {
        expect(penSeg.originDwellSec).toBeGreaterThanOrEqual(15);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("calibrates penultimate-inbound segments when GTFS-RT omits the final terminal stop", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tidebound-cal-pen-"));
    try {
      const railRouteIds = new Set(
        lines.filter((l) => l.kind === "rail").flatMap((l) => l.routes.map((r) => r.routeId)),
      );
      const platToStn = new Map<string, string>();
      for (const s of stations) {
        for (const p of s.platforms) platToStn.set(p.stopId, s.id);
      }

      const candidates = timetable.trips.filter(
        (t) => railRouteIds.has(t.routeId) && t.stopTimes.length >= 4,
      );
      const baseTrip = candidates[0]!;
      const stopSeq = (t: typeof baseTrip) =>
        t.stopTimes.map((st) => platToStn.get(timetable.platforms[st[0]]!)!).join(",");
      const targetSeq = stopSeq(baseTrip);
      const trips = candidates
        .filter((t) => t.routeId === baseTrip.routeId && stopSeq(t) === targetSeq)
        .slice(0, 3);
      expect(trips).toHaveLength(3);

      const n = baseTrip.stopTimes.length;
      const metaAt = (idx: number) => {
        const stopId = timetable.platforms[baseTrip.stopTimes[idx]![0]]!;
        return { stopId, stn: platToStn.get(stopId)! };
      };
      const sPrev2 = metaAt(n - 3);
      const sPen = metaAt(n - 2);
      const penSegKey = `${sPrev2.stn}->${sPen.stn}`;
      const schedPenRun =
        baseTrip.stopTimes[n - 2]![1] - baseTrip.stopTimes[n - 3]![2];
      const cleanPenRun = Math.max(40, schedPenRun - 8);

      const baseEpoch = 1_796_520_000;
      const tuLines: string[] = [];

      // Mimic real BART GTFS-RT: stopTimeUpdate list ends at penultimate sPen (n - 2)
      // and the trip drops out of feed.entity when departing sPen toward sLast.
      for (let t = 0; t <= 400; t += 10) {
        const epochSec = baseEpoch + t;
        const entities: Parameters<typeof encodeTripUpdatesTick>[1] = [];

        for (let idx = 0; idx < trips.length; idx++) {
          const trip = trips[idx]!;
          const start = 30 + idx * 10;
          const depPrev2 = start + 25;
          const dropPrev2 = depPrev2 + 11;
          const arrPen = depPrev2 + cleanPenRun;
          const depPen = arrPen + 25;
          const dropPen = depPen + 11;

          if (t >= dropPen) continue; // dropped right after departing penultimate station

          const stops = [
            {
              stopId: sPrev2.stopId,
              arrivalTimeSec: baseEpoch + start,
              departureTimeSec: baseEpoch + depPrev2,
            },
            {
              stopId: sPen.stopId,
              arrivalTimeSec: baseEpoch + arrPen,
              departureTimeSec: baseEpoch + depPen,
            },
          ];
          entities.push({ tripId: trip.id, stops: t < dropPrev2 ? stops : stops.slice(1) });
        }

        tuLines.push(
          JSON.stringify({
            receivedAtMs: epochSec * 1000 + 400,
            feed: "tripUpdates",
            encoding: "base64",
            payload: encodeTripUpdatesTick(epochSec, entities),
          }),
        );
      }

      writeFileSync(
        join(tmpDir, "2026-12-06-tripUpdates.ndjson"),
        tuLines.join("\n") + "\n",
        "utf8",
      );

      const result = await calibrateProfilesFromLogs({
        logsDir: tmpDir,
        staticData: { stations, lines, timetable, shapes },
      });
      segmentProfilesSchema.parse(result);

      const penSeg = result.segments[penSegKey]!;
      expect(penSeg).toBeDefined();
      expect(penSeg.source).toBe("log-calibrated");
      expect(penSeg.samples).toBe(3);
      expect(Math.abs(penSeg.medianRunSec - cleanPenRun)).toBeLessThanOrEqual(4);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function buildSegmentPolyline(fromStn: string, toStn: string): Array<[number, number]> {
  const platToStn = new Map<string, string>();
  const platCoords = new Map<string, [number, number]>();
  for (const s of stations) {
    for (const p of s.platforms) {
      platToStn.set(p.stopId, s.id);
      platCoords.set(p.stopId, [p.lat, p.lng]);
    }
  }
  const cosLat = Math.cos((37.75 * Math.PI) / 180);
  for (const trip of timetable.trips) {
    if (!trip.shapeId || !shapes[trip.shapeId]) continue;
    const shape = shapes[trip.shapeId]!;
    for (let i = 0; i < trip.stopTimes.length - 1; i++) {
      const stopA = timetable.platforms[trip.stopTimes[i]![0]]!;
      const stopB = timetable.platforms[trip.stopTimes[i + 1]![0]]!;
      if (platToStn.get(stopA) !== fromStn || platToStn.get(stopB) !== toStn) continue;
      const [latA, lngA] = platCoords.get(stopA)!;
      const [latB, lngB] = platCoords.get(stopB)!;
      let idxA = 0;
      let bestA = Infinity;
      for (let k = 0; k < shape.length; k++) {
        const dy = shape[k]![0] - latA;
        const dx = (shape[k]![1] - lngA) * cosLat;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestA) {
          bestA = d2;
          idxA = k;
        }
      }
      let idxB = idxA;
      let bestB = Infinity;
      for (let k = idxA; k < shape.length; k++) {
        const dy = shape[k]![0] - latB;
        const dx = (shape[k]![1] - lngB) * cosLat;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestB) {
          bestB = d2;
          idxB = k;
        }
      }
      if (idxB > idxA) {
        return shape.slice(idxA, idxB + 1).map((p) => [p[0], p[1]]);
      }
    }
  }
  throw new Error(`No shape found for ${fromStn}->${toStn}`);
}

function sampleAlongPolyline(
  poly: ReadonlyArray<readonly [number, number]>,
  frac: number,
): [number, number] {
  const cosLat = Math.cos((37.75 * Math.PI) / 180);
  const cum = [0];
  for (let i = 1; i < poly.length; i++) {
    const dy = (poly[i]![0] - poly[i - 1]![0]) * 111_320;
    const dx = (poly[i]![1] - poly[i - 1]![1]) * 111_320 * cosLat;
    cum.push(cum[i - 1]! + Math.hypot(dx, dy));
  }
  const total = cum[cum.length - 1]!;
  const target = Math.max(0, Math.min(1, frac)) * total;
  for (let i = 0; i < cum.length - 1; i++) {
    if (target <= cum[i + 1]! || i === cum.length - 2) {
      const span = cum[i + 1]! - cum[i]!;
      const f = span > 0 ? (target - cum[i]!) / span : 0;
      return [
        poly[i]![0] + f * (poly[i + 1]![0] - poly[i]![0]),
        poly[i]![1] + f * (poly[i + 1]![1] - poly[i]![1]),
      ];
    }
  }
  return [poly[0]![0], poly[0]![1]];
}

function buildTracePoints(options: {
  poly: ReadonlyArray<readonly [number, number]>;
  startMs: number;
  runSec: number;
  dwellStartSec?: number;
  dwellEndSec?: number;
  curveFn?: (u: number) => number;
  gapAtSec?: { start: number; duration: number };
  offTrackAtSec?: number;
  badAccuracyAtSec?: number;
}): Array<[number, number, number, number?]> {
  const pts: Array<[number, number, number, number?]> = [];
  const curveFn = options.curveFn ?? ((u) => u);
  const dwellStart = options.dwellStartSec ?? 0;
  const dwellEnd = options.dwellEndSec ?? 0;

  for (let s = 0; s < dwellStart; s++) {
    const [lat, lng] = sampleAlongPolyline(options.poly, 0);
    pts.push([lat, lng, options.startMs + s * 1000, 5]);
  }

  const moveStartMs = options.startMs + dwellStart * 1000;
  for (let s = 0; s <= options.runSec; s++) {
    if (
      options.gapAtSec &&
      s > options.gapAtSec.start &&
      s < options.gapAtSec.start + options.gapAtSec.duration
    ) {
      continue;
    }
    const u = s / options.runSec;
    const d = curveFn(u);
    const [rawLat, lng] = sampleAlongPolyline(options.poly, d);
    const lat =
      options.offTrackAtSec !== undefined && s === options.offTrackAtSec
        ? rawLat + 0.003 // ~330 m north, > 100 m off-track
        : rawLat;
    const acc =
      options.badAccuracyAtSec !== undefined && s === options.badAccuracyAtSec ? 45 : 6;
    pts.push([lat, lng, moveStartMs + s * 1000, acc]);
  }

  const endStartMs = moveStartMs + (options.runSec + 1) * 1000;
  for (let s = 0; s < dwellEnd; s++) {
    const [lat, lng] = sampleAlongPolyline(options.poly, 1);
    pts.push([lat, lng, endStartMs + s * 1000, 5]);
  }
  return pts;
}

function toGpxXml(points: ReadonlyArray<readonly [number, number, number, number?]>): string {
  const trkpts = points
    .map(
      ([lat, lng, tsMs, acc]) =>
        `      <trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}"><time>${new Date(tsMs).toISOString()}</time>${acc !== undefined ? `<accuracy>${acc}</accuracy>` : ""}</trkpt>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1">\n  <trk>\n    <trkseg>\n${trkpts}\n    </trkseg>\n  </trk>\n</gpx>\n`;
}

describe("Pass B GPX/JSON trace calibration & lag alignment", () => {
  it("parses GPX and JSON traces and identifies underground segments", () => {
    const xml = toGpxXml([
      [37.774, -122.224, 1_796_500_000_000, 8],
      [37.775, -122.225, 1_796_500_001_000, 42],
    ]);
    const gpxPts = parseGpxTrace(xml);
    expect(gpxPts).toHaveLength(2);
    expect(gpxPts[0]!.accuracyM).toBe(8);
    expect(gpxPts[1]!.accuracyM).toBe(42);

    const jsonPts = parseJsonTrace(
      JSON.stringify([
        [37.774, -122.224, 1_796_500_000_000],
        [37.775, -122.225, 1_796_500_001_000, 12],
      ]),
    );
    expect(jsonPts).toHaveLength(2);
    expect(jsonPts[0]!.accuracyM).toBeUndefined();
    expect(jsonPts[1]!.accuracyM).toBe(12);

    expect(isUndergroundSegment("EMBR->WOAK")).toBe(true);
    expect(isUndergroundSegment("WOAK->EMBR")).toBe(true);
    expect(isUndergroundSegment("EMBR->MONT")).toBe(true);
    expect(isUndergroundSegment("24TH->GLEN")).toBe(true);
    expect(isUndergroundSegment("ROCK->ORIN")).toBe(true);
    expect(isUndergroundSegment("COLM->SSAN")).toBe(true);
    expect(isUndergroundSegment("SSAN->SBRN")).toBe(true);
    expect(isUndergroundSegment("FTVL->COLS")).toBe(false);
    expect(isUndergroundSegment("COLM->DALY")).toBe(false);
  });

  it("calibrates above-ground curves at samples >= 3, rejects bad fixes/gaps/holds, and preserves underground segments", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tidebound-gpx-"));
    try {
      const staticInput = { stations, lines, timetable, shapes };
      // Empty logs dir -> pure physics baselines for all segments
      const emptyLogs = join(tmpDir, "empty-logs");
      const baseProfiles = await calibrateProfilesFromLogs({
        logsDir: emptyLogs,
        staticData: staticInput,
      });

      const tracesDir = join(tmpDir, "traces");
      mkdirSync(tracesDir, { recursive: true });

      const ftvlColsPoly = buildSegmentPolyline("FTVL", "COLS");
      const baseRun = Math.round(baseProfiles.segments["FTVL->COLS"]!.medianRunSec);
      // Distinct S-curve shapes so we can verify point-wise median monotonic curve != linear
      const curveA = (u: number) => Math.pow(u, 1.35);
      const curveB = (u: number) => Math.pow(u, 1.25);
      const curveC = (u: number) => Math.pow(u, 1.15);

      const baseStart = 1_796_500_000_000;
      // Clean trace 1 (.gpx) with 1 bad accuracy point (> 30m) & 1 off-track point (> 100m) that are filtered out
      const clean1 = buildTracePoints({
        poly: ftvlColsPoly,
        startMs: baseStart,
        runSec: baseRun,
        dwellStartSec: 15,
        dwellEndSec: 15,
        curveFn: curveA,
        badAccuracyAtSec: 30,
        offTrackAtSec: 60,
      });
      writeFileSync(join(tracesDir, "ride1.gpx"), toGpxXml(clean1), "utf8");

      // Clean trace 2 (.json)
      const clean2 = buildTracePoints({
        poly: ftvlColsPoly,
        startMs: baseStart + 1_000_000,
        runSec: baseRun,
        dwellStartSec: 15,
        dwellEndSec: 15,
        curveFn: curveB,
      });
      writeFileSync(join(tracesDir, "ride2.json"), JSON.stringify(clean2), "utf8");

      // Clean trace 3 (.gpx)
      const clean3 = buildTracePoints({
        poly: ftvlColsPoly,
        startMs: baseStart + 2_000_000,
        runSec: baseRun,
        dwellStartSec: 15,
        dwellEndSec: 15,
        curveFn: curveC,
      });
      writeFileSync(join(tracesDir, "ride3.gpx"), toGpxXml(clean3), "utf8");

      // Rejected trace 4: signal blackout gap > 15s (25s gap)
      const gapTrace = buildTracePoints({
        poly: ftvlColsPoly,
        startMs: baseStart + 3_000_000,
        runSec: baseRun,
        dwellStartSec: 10,
        dwellEndSec: 10,
        curveFn: (u) => u,
        gapAtSec: { start: 40, duration: 25 },
      });
      writeFileSync(join(tracesDir, "ride4-gap.json"), JSON.stringify(gapTrace), "utf8");

      // Rejected trace 5: held traversal (> 1.35 * medianRunSec)
      const heldTrace = buildTracePoints({
        poly: ftvlColsPoly,
        startMs: baseStart + 4_000_000,
        runSec: Math.round(baseRun * 1.6),
        dwellStartSec: 10,
        dwellEndSec: 10,
        curveFn: (u) => u,
      });
      writeFileSync(join(tracesDir, "ride5-held.gpx"), toGpxXml(heldTrace), "utf8");

      // Rejected trace 6: mid-segment off-track detour (> 100 m away)
      const offTrackRun = buildTracePoints({
        poly: ftvlColsPoly,
        startMs: baseStart + 4_500_000,
        runSec: baseRun,
        dwellStartSec: 10,
        dwellEndSec: 10,
        curveFn: (u) => u,
      }).map((pt, idx, arr) =>
        idx >= 15 && idx <= arr.length - 15
          ? ([pt[0] + 0.004, pt[1], pt[2], pt[3]] as [number, number, number, number?])
          : pt,
      );
      writeFileSync(join(tracesDir, "ride6-offtrack.json"), JSON.stringify(offTrackRun), "utf8");

      // Underground segment EMBR->WOAK with 3 clean traces -> MUST remain Pass A / physics untouched!
      const embrWoakPoly = buildSegmentPolyline("EMBR", "WOAK");
      const embrWoakRun = Math.round(baseProfiles.segments["EMBR->WOAK"]!.medianRunSec);
      for (let i = 0; i < 3; i++) {
        const ug = buildTracePoints({
          poly: embrWoakPoly,
          startMs: baseStart + (5 + i) * 1_000_000,
          runSec: embrWoakRun,
          dwellStartSec: 10,
          dwellEndSec: 10,
          curveFn: (u) => u,
        });
        writeFileSync(join(tracesDir, `ug-${i}.json`), JSON.stringify(ug), "utf8");
      }

      // Only 2 clean traces for COLM->DALY (< 3 samples) -> stays physics!
      const colmDalyPoly = buildSegmentPolyline("COLM", "DALY");
      const colmDalyRun = Math.round(baseProfiles.segments["COLM->DALY"]!.medianRunSec);
      for (let i = 0; i < 2; i++) {
        const few = buildTracePoints({
          poly: colmDalyPoly,
          startMs: baseStart + (10 + i) * 1_000_000,
          runSec: colmDalyRun,
          dwellStartSec: 10,
          dwellEndSec: 10,
          curveFn: (u) => u,
        });
        writeFileSync(join(tracesDir, `colm-${i}.json`), JSON.stringify(few), "utf8");
      }

      const out = await calibrateProfilesFromTraces({
        tracesPath: tracesDir,
        baseProfiles,
        staticData: staticInput,
      });
      segmentProfilesSchema.parse(out);

      // FTVL->COLS should have exactly 3 clean samples (gap + held rejected) and median curve ~ u^1.25
      const ftvlCols = out.segments["FTVL->COLS"]!;
      expect(ftvlCols.source).toBe("gps-calibrated");
      expect(ftvlCols.samples).toBe(3);
      expect(ftvlCols.curve[0]).toBe(0);
      expect(ftvlCols.curve[20]).toBe(1);
      // At u = 0.5 (index 10), 0.5^1.25 ~= 0.420 (vs physics/linear)
      expect(ftvlCols.curve[10]!).toBeCloseTo(Math.pow(0.5, 1.25), 1);
      for (let i = 1; i < 21; i++) {
        expect(ftvlCols.curve[i]!).toBeGreaterThanOrEqual(ftvlCols.curve[i - 1]!);
      }

      // EMBR->WOAK underground segment MUST preserve Pass A / Layer 1 physics
      const embrWoak = out.segments["EMBR->WOAK"]!;
      expect(embrWoak.source).toBe(baseProfiles.segments["EMBR->WOAK"]!.source);
      expect(embrWoak.curve).toEqual(baseProfiles.segments["EMBR->WOAK"]!.curve);

      // COLM->DALY with only 2 samples (< 3) MUST preserve physics
      const colmDaly = out.segments["COLM->DALY"]!;
      expect(colmDaly.source).toBe("physics");
      expect(colmDaly.samples).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("computes paired cross-alignment lag summary (--align-logs) measuring dwell, Leaving onset lead, and first-clear lag", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tidebound-align-"));
    try {
      const railRouteIds = new Set(
        lines.filter((l) => l.kind === "rail").flatMap((l) => l.routes.map((r) => r.routeId)),
      );
      const platToStn = new Map<string, string>();
      for (const s of stations) {
        for (const p of s.platforms) platToStn.set(p.stopId, s.id);
      }
      const trip = timetable.trips.find(
        (t) => railRouteIds.has(t.routeId) && t.stopTimes.length >= 4,
      )!;
      const getStopMeta = (idx: number) => {
        const stopId = timetable.platforms[trip.stopTimes[idx]![0]]!;
        const stn = platToStn.get(stopId)!;
        const code = stations
          .find((s) => s.id === stn)!
          .platforms.find((p) => p.stopId === stopId)!.code;
        return { stopId, stn, code };
      };
      const s0 = getStopMeta(0);
      const s1 = getStopMeta(1);
      const s2 = getStopMeta(2);
      const lineId = lines.find((l) => l.routes.some((r) => r.routeId === trip.routeId))!.id;

      const poly01 = buildSegmentPolyline(s0.stn, s1.stn);
      const poly12 = buildSegmentPolyline(s1.stn, s2.stn);

      // Build 1 Hz trace: run 120s (s0->s1), motionless dwell 36s at s1 (t=120..156s), run 120s (s1->s2)
      const baseEpoch = 1_796_500_000;
      const run01Pts = buildTracePoints({
        poly: poly01,
        startMs: baseEpoch * 1000,
        runSec: 120,
      });
      const s1DwellAndRun = buildTracePoints({
        poly: poly12,
        startMs: (baseEpoch + 121) * 1000,
        dwellStartSec: 36,
        runSec: 120,
      });
      const tracePts = [...run01Pts, ...s1DwellAndRun];
      const tracePath = join(tmpDir, "ride.gpx");
      writeFileSync(tracePath, toGpxXml(tracePts), "utf8");

      // Physical stop at s1: wheelStop = baseEpoch + 120s, wheelStart = baseEpoch + 157s (dwell ~36s)
      // ETD "Leaving" turns ON at ~100s (onset lead ~20s before wheelStop) and clears at ~166s (+9s after wheelStart)
      // GTFS-RT drops s1 at ~170s (+13s after wheelStart) -> first-clear lag ~9s
      const tuLines: string[] = [];
      const etdLines: string[] = [];
      for (let t = 0; t <= 300; t += 10) {
        const epochSec = baseEpoch + t;
        const recMs = epochSec * 1000 + 500;
        const stops = [
          {
            stopId: s0.stopId,
            arrivalTimeSec: baseEpoch - 20,
            departureTimeSec: baseEpoch,
          },
          {
            stopId: s1.stopId,
            arrivalTimeSec: baseEpoch + 120,
            departureTimeSec: baseEpoch + 157,
          },
          {
            stopId: s2.stopId,
            arrivalTimeSec: baseEpoch + 277,
            departureTimeSec: baseEpoch + 300,
          },
        ];
        const remaining = t < 15 ? stops : t < 170 ? stops.slice(1) : stops.slice(2);
        tuLines.push(
          JSON.stringify({
            receivedAtMs: recMs,
            feed: "tripUpdates",
            encoding: "base64",
            payload: encodeTripUpdatesTick(epochSec, [{ tripId: trip.id, stops: remaining }]),
          }),
        );

        const etdEntries: Parameters<typeof makeEtdPayload>[0] = [];
        if (t >= 100 && t <= 160) {
          etdEntries.push({
            station: s1.stn,
            platform: s1.code,
            lineColor: lineId.toUpperCase(),
            minutes: "Leaving",
            delay: "0",
          });
        }
        etdLines.push(
          JSON.stringify({
            receivedAtMs: recMs,
            feed: "etd",
            encoding: "utf8",
            payload: makeEtdPayload(etdEntries),
          }),
        );
      }

      const logsDir = join(tmpDir, "logs");
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, "2026-12-06-tripUpdates.ndjson"),
        tuLines.join("\n") + "\n",
        "utf8",
      );
      writeFileSync(join(logsDir, "2026-12-06-etd.ndjson"), etdLines.join("\n") + "\n", "utf8");

      const summary = await alignTracesWithLogs({
        tracesPath: tracePath,
        logsDir,
        staticData: { stations, lines, timetable, shapes },
      });

      expect(summary.stopsMeasured).toBeGreaterThanOrEqual(1);
      expect(summary.etdAlignedCount).toBeGreaterThanOrEqual(1);
      expect(summary.gtfsRtAlignedCount).toBeGreaterThanOrEqual(1);
      expect(summary.medianDwellSec).not.toBeNull();
      expect(summary.medianDwellSec!).toBeGreaterThanOrEqual(33);
      expect(summary.medianDwellSec!).toBeLessThanOrEqual(39);
      expect(summary.medianEtdOnsetLeadSec!).toBeGreaterThanOrEqual(15);
      expect(summary.medianEtdOnsetLeadSec!).toBeLessThanOrEqual(30);
      expect(summary.medianEtdClearLagSec!).toBeGreaterThanOrEqual(3);
      expect(summary.medianEtdClearLagSec!).toBeLessThanOrEqual(16);
      expect(summary.medianGtfsRtDropLagSec!).toBeGreaterThanOrEqual(6);
      expect(summary.medianGtfsRtDropLagSec!).toBeLessThanOrEqual(20);
      expect(summary.recommendedDepartureClearOffsetSec!).toBeGreaterThanOrEqual(3);
      expect(summary.recommendedDepartureClearOffsetSec!).toBeLessThanOrEqual(16);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("isUndergroundSegment", () => {
  it("marks Oakland and Berkeley subway segments as underground so surface GPS never overrides subway physics", () => {
    const oaklandBerkeleySubways = [
      "12TH->19TH",
      "19TH->12TH",
      "19TH->MCAR",
      "MCAR->19TH",
      "ASHB->DBRK",
      "DBRK->ASHB",
      "DBRK->NBRK",
      "NBRK->DBRK",
    ];
    for (const seg of oaklandBerkeleySubways) {
      expect(isUndergroundSegment(seg), seg).toBe(true);
    }
  });
});

