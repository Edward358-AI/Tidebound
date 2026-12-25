import { describe, expect, it } from "vitest";

import { fares as faresSub } from "./fares";
import {
  DATA_VERSION,
  fares,
  fareTableSchema,
  lines,
  lineSchema,
  meta,
  metaSchema,
  segmentProfiles,
  segmentProfilesSchema,
  shapes,
  shapesSchema,
  stations,
  stationSchema,
  timetable,
  timetableSchema,
  transferRuleSchema,
  transfers,
} from "./index";
import { segmentProfiles as segmentProfilesSub } from "./segment-profiles";
import { shapes as shapesSub } from "./shapes";
import {
  DATA_VERSION as dataVersionSub,
  lines as linesSub,
  meta as metaSub,
  stations as stationsSub,
} from "./stations";
import { timetable as timetableSub } from "./timetable";
import { transfers as transfersSub } from "./transfers";

/**
 * Invariant tests over the real checked-in dataset. These run in CI on every
 * push and after every `pnpm refresh-data`, so a bad BART feed (or a pipeline
 * regression) can't land silently.
 */
describe("generated dataset", () => {
  it("validates against the schemas", () => {
    stationSchema.array().parse(stations);
    lineSchema.array().parse(lines);
    timetableSchema.parse(timetable);
    fareTableSchema.parse(fares);
    shapesSchema.parse(shapes);
    transferRuleSchema.array().parse(transfers);
    metaSchema.parse(meta);
    segmentProfilesSchema.parse(segmentProfiles);
    expect(Buffer.byteLength(JSON.stringify(segmentProfiles), "utf8")).toBeLessThan(25 * 1024);
  });

  it("matches the counts recorded in meta", () => {
    expect(stations.length).toBe(meta.counts.stations);
    expect(timetable.platforms.length).toBe(meta.counts.platforms);
    expect(lines.length).toBe(meta.counts.lines);
    expect(timetable.trips.length).toBe(meta.counts.trips);
    expect(Object.keys(timetable.services).length).toBe(meta.counts.services);
    expect(transfers.length).toBe(meta.counts.transfers);
  });

  it("covers the whole BART system", () => {
    expect(stations.length).toBeGreaterThanOrEqual(50);
    expect(lines.filter((l) => l.kind === "rail").length).toBeGreaterThanOrEqual(6);
    // Non-holiday BART schedules (e.g. Jan–Aug 2027) run ~2,689 trips across 9 services.
    expect(timetable.trips.length).toBeGreaterThanOrEqual(2000);
  });

  it("keeps every trip's references resolvable", () => {
    // Plain checks and one expect: an expect per stop time is ~10^5 calls, which ran past
    // Vitest's 5s timeout on GitHub's runners.
    const platformCount = timetable.platforms.length;
    const problems: string[] = [];
    for (const trip of timetable.trips) {
      if (!timetable.services[trip.serviceId]) problems.push(`${trip.id}: no service`);
      if (trip.shapeId && !shapes[trip.shapeId]) problems.push(`${trip.id}: no shape`);
      for (const [platform, arrival, departure] of trip.stopTimes) {
        if (!(platform < platformCount)) problems.push(`${trip.id}: platform ${platform}`);
        if (!(departure >= arrival)) problems.push(`${trip.id}: departs before arriving`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("maps every platform to exactly one station", () => {
    const fromStations = stations.flatMap((s) => s.platforms.map((p) => p.stopId));
    expect(new Set(fromStations).size).toBe(fromStations.length);
    expect(new Set(fromStations)).toEqual(new Set(timetable.platforms));
  });

  it("has a complete origin-destination fare matrix", () => {
    const ids = stations.map((s) => s.id);
    for (const origin of ids) {
      const row = fares.od[origin];
      expect(row, `fares for origin ${origin}`).toBeDefined();
      for (const destination of ids) {
        const fareId = row?.[destination];
        expect(fareId, `fare ${origin}→${destination}`).toBeDefined();
        expect(fares.fares[fareId as string]).toBeDefined();
      }
    }
  });

  it("prices every fare for every rider category", () => {
    const keys = fares.categories.map((c) => c.key).sort();
    for (const fare of Object.values(fares.fares)) {
      expect(Object.keys(fare).sort()).toEqual(keys);
    }
  });

  it("ships the line palette from route_color", () => {
    const byId = new Map(lines.map((l) => [l.id, l.color]));
    expect(byId.get("yellow")).toBe("#FFFF33");
    expect(byId.get("orange")).toBe("#FF9933");
    expect(byId.get("green")).toBe("#339933");
    expect(byId.get("red")).toBe("#FF0000");
    expect(byId.get("blue")).toBe("#0099CC");
    expect(byId.get("grey")).toBe("#B0BEC7");
  });

  it("marks the major transfer stations", () => {
    for (const id of ["MCAR", "BAYF", "BALB", "COLS"]) {
      const station = stations.find((s) => s.id === id);
      expect(station?.isTransfer, `${id} should be a transfer station`).toBe(true);
    }
  });

  it("references known platforms from transfer rules", () => {
    const known = new Set(timetable.platforms);
    for (const rule of transfers) {
      expect(known.has(rule.fromStopId), rule.fromStopId).toBe(true);
      expect(known.has(rule.toStopId), rule.toStopId).toBe(true);
    }
  });

  it("exposes matching data through granular subpath modules", () => {
    expect(dataVersionSub).toBe(DATA_VERSION);
    expect(stationsSub).toBe(stations);
    expect(linesSub).toBe(lines);
    expect(metaSub).toBe(meta);
    expect(faresSub).toBe(fares);
    expect(timetableSub).toBe(timetable);
    expect(shapesSub).toBe(shapes);
    expect(segmentProfilesSub).toBe(segmentProfiles);
    expect(transfersSub).toBe(transfers);
  });
});
