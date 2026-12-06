/**
 * Pass A offline log calibrator CLI (docs/TRAIN-TRACKING.md §4.2):
 * Streams local raw backend NDJSON logs (`*-etd.ndjson`, `*-tripUpdates.ndjson`)
 * line-by-line, extracts clean stop-to-stop run times and station dwells across
 * non-delayed trips, merges them with Layer 1 ATO physics curves, validates against
 * `segmentProfilesSchema`, and writes `generated/segment-profiles.json`.
 *
 *   pnpm --filter @tidebound/bart-data calibrate-profiles
 *   pnpm --filter @tidebound/bart-data calibrate-profiles -- --logs-dir path/to/logs
 */
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { transit_realtime as TransitRealtimeNs } from "gtfs-realtime-bindings";

import {
  createTransitIndex,
  getProjectedStopDistances,
  resolveTripShapeId,
  type TransitIndex,
} from "../../../bart-math/src/index-data";
import { getSegmentMotionCurve, type SegmentMotionCurve } from "../../../bart-math/src/kinematics";
import type { BartStaticData } from "../../../bart-math/src/types";
import type { StationId } from "../index";
import {
  segmentProfilesSchema,
  type Line,
  type SegmentProfile,
  type SegmentProfiles,
  type Shapes,
  type Station,
  type Timetable,
} from "../schemas";

const require = createRequire(import.meta.url);
const { transit_realtime } = require("gtfs-realtime-bindings") as {
  transit_realtime: typeof TransitRealtimeNs;
};

const DEPARTURE_CLEAR_OFFSET_SEC = 11;
const MAX_TICK_GAP_SEC = 45;
const MAX_DELAY_SEC = 120;
const OUTLIER_MAX_MULT = 1.35;
const OUTLIER_MIN_MULT = 0.4;
const MIN_CALIBRATED_SAMPLES = 3;
const STALLED_LEAVING_SEC = 120;

export type CalibrationStaticInput = Pick<
  BartStaticData,
  "stations" | "lines" | "timetable" | "shapes"
> &
  Partial<Pick<BartStaticData, "fares" | "transfers">>;

interface EtdClearEvent {
  clearSec: number;
  plat: string;
  color: string;
  durSec: number;
  maxDelay: number;
}

interface ActiveLeaving {
  stn: string;
  plat: string;
  color: string;
  startMs: number;
  lastMs: number;
  maxDelay: number;
}

interface ActiveTripState {
  stopIdx: number;
  stn: StationId;
  stopId: string;
  firstArrSec: number;
  lastHdr: number;
  lastRec: number;
  maxDelay: number;
}

interface RecordedStop {
  stn: StationId;
  arrSec: number;
  depSec: number;
  maxDelay: number;
  held: boolean;
}

interface PairBaseline {
  schedRuns: number[];
  bestMotion?: SegmentMotionCurve;
  bestLenM: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3(n: number): number {
  return Math.round(n * 1_000) / 1_000;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "toNumber" in value &&
    typeof (value as { toNumber?: unknown }).toNumber === "function"
  ) {
    const num = (value as { toNumber(): number }).toNumber();
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function normalizeCurve(rawCurve: readonly number[]): number[] {
  const out = new Array<number>(21);
  for (let i = 0; i < 21; i++) {
    const clamped = Math.min(1, Math.max(0, round3(rawCurve[i] ?? i / 20)));
    out[i] = i === 0 ? 0 : i === 20 ? 1 : Math.max(out[i - 1]!, clamped);
  }
  return out;
}

function buildFullStatic(input: CalibrationStaticInput): BartStaticData {
  return {
    stations: input.stations,
    lines: input.lines,
    timetable: input.timetable,
    shapes: input.shapes,
    fares: input.fares ?? {
      currency: "USD",
      categories: [{ key: "clipper", description: "Clipper" }],
      fares: {},
      od: {},
    },
    transfers: input.transfers ?? [],
  };
}

function collectRailBaselines(index: TransitIndex): Map<string, PairBaseline> {
  const baselines = new Map<string, PairBaseline>();

  for (const trip of index.data.timetable.trips) {
    const route = index.routeById.get(trip.routeId);
    if (!route || route.kind !== "rail") continue;

    const shapeId = resolveTripShapeId(trip, index);
    const projection = getProjectedStopDistances(trip, index);

    for (let i = 0; i < trip.stopTimes.length - 1; i++) {
      const aPlat = index.platformByIndex[trip.stopTimes[i]![0]];
      const bPlat = index.platformByIndex[trip.stopTimes[i + 1]![0]];
      if (!aPlat || !bPlat || aPlat.stationId === bPlat.stationId) continue;

      const span = trip.stopTimes[i + 1]![1] - trip.stopTimes[i]![2];
      const key = `${aPlat.stationId}->${bPlat.stationId}`;
      let entry = baselines.get(key);
      if (!entry) {
        entry = { schedRuns: [], bestLenM: -1 };
        baselines.set(key, entry);
      }
      if (span > 0) {
        entry.schedRuns.push(span);
      }

      if (!entry.bestMotion || (projection && shapeId && entry.bestLenM <= 0)) {
        let idxA = -1;
        let idxB = -1;
        if (projection && shapeId) {
          const errA = projection.errorsM[i] ?? Infinity;
          const errB = projection.errorsM[i + 1] ?? Infinity;
          const distA = projection.dists[i] ?? 0;
          const distB = projection.dists[i + 1] ?? 0;
          if (errA <= 500 && errB <= 500 && distA < distB) {
            idxA = projection.indices[i] ?? -1;
            idxB = projection.indices[i + 1] ?? -1;
          }
        }
        if (!entry.bestMotion || idxA >= 0) {
          const motion = getSegmentMotionCurve(
            index,
            shapeId,
            aPlat.stationId,
            bPlat.stationId,
            idxA,
            idxB,
            aPlat.lat,
            aPlat.lng,
            bPlat.lat,
            bPlat.lng,
          );
          if (!entry.bestMotion || (idxA >= 0 && motion.lengthM > entry.bestLenM)) {
            entry.bestMotion = motion;
            entry.bestLenM = idxA >= 0 ? motion.lengthM : 0;
          }
        }
      }
    }
  }

  return baselines;
}

async function streamEtdClears(
  logsDir: string,
  etdFiles: string[],
): Promise<Map<string, EtdClearEvent[]>> {
  const etdClearsByStn = new Map<string, EtdClearEvent[]>();

  for (const file of etdFiles) {
    const rl = readline.createInterface({
      input: createReadStream(join(logsDir, file), "utf8"),
      crlfDelay: Infinity,
    });
    const active = new Map<string, ActiveLeaving>();

    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let rec: { receivedAtMs?: unknown; payload?: unknown };
        try {
          rec = JSON.parse(line) as { receivedAtMs?: unknown; payload?: unknown };
        } catch {
          continue;
        }
        if (typeof rec.payload !== "string" || typeof rec.receivedAtMs !== "number") continue;

        let etd: { root?: { station?: unknown } };
        try {
          etd = JSON.parse(rec.payload) as { root?: { station?: unknown } };
        } catch {
          continue;
        }

        const nowMs = rec.receivedAtMs;
        const seen = new Set<string>();
        const rawStations = etd.root?.station;
        const stns = Array.isArray(rawStations) ? rawStations : rawStations ? [rawStations] : [];

        for (const stnRaw of stns) {
          if (!stnRaw || typeof stnRaw !== "object") continue;
          const stn = stnRaw as { abbr?: unknown; etd?: unknown };
          const abbr = typeof stn.abbr === "string" ? stn.abbr.trim().toUpperCase() : "";
          if (!abbr) continue;

          const etds = Array.isArray(stn.etd) ? stn.etd : stn.etd ? [stn.etd] : [];
          for (const eRaw of etds) {
            if (!eRaw || typeof eRaw !== "object") continue;
            const e = eRaw as { abbreviation?: unknown; destination?: unknown; estimate?: unknown };
            const dest = String(e.abbreviation ?? e.destination ?? "")
              .trim()
              .toUpperCase();
            const ests = Array.isArray(e.estimate) ? e.estimate : e.estimate ? [e.estimate] : [];
            for (const estRaw of ests) {
              if (!estRaw || typeof estRaw !== "object") continue;
              const est = estRaw as {
                minutes?: unknown;
                platform?: unknown;
                color?: unknown;
                delay?: unknown;
              };
              const minStr = String(est.minutes ?? "")
                .trim()
                .toLowerCase();
              if (minStr !== "leaving" && minStr !== "0") continue;

              const plat = String(est.platform ?? "").trim();
              const colorRaw = String(est.color ?? "")
                .trim()
                .toLowerCase();
              const color = colorRaw === "beige" ? "grey" : colorRaw;
              const delay = Number.parseInt(String(est.delay ?? "0"), 10) || 0;
              const key = `${abbr}:${plat}:${dest}:${color}`;
              seen.add(key);

              const cur = active.get(key);
              if (!cur || nowMs - cur.lastMs > MAX_TICK_GAP_SEC * 1000) {
                active.set(key, {
                  stn: abbr,
                  plat,
                  color,
                  startMs: nowMs,
                  lastMs: nowMs,
                  maxDelay: delay,
                });
              } else {
                cur.lastMs = nowMs;
                if (delay > cur.maxDelay) cur.maxDelay = delay;
              }
            }
          }
        }

        for (const [key, cur] of active) {
          if (!seen.has(key)) {
            if (nowMs - cur.lastMs <= MAX_TICK_GAP_SEC * 1000) {
              const durSec = (nowMs - cur.startMs) / 1000;
              const list = etdClearsByStn.get(cur.stn);
              const ev: EtdClearEvent = {
                clearSec: (cur.lastMs + nowMs) / 2000,
                plat: cur.plat,
                color: cur.color,
                durSec,
                maxDelay: cur.maxDelay,
              };
              if (list) list.push(ev);
              else etdClearsByStn.set(cur.stn, [ev]);
            }
            active.delete(key);
          }
        }
      }
    } finally {
      rl.close();
    }
  }

  for (const list of etdClearsByStn.values()) {
    list.sort((a, b) => a.clearSec - b.clearSec);
  }
  return etdClearsByStn;
}

function findMatchingEtdClear(
  events: readonly EtdClearEvent[] | undefined,
  targetRecSec: number,
  platCode: string,
  lineId: string,
): EtdClearEvent | undefined {
  if (!events || events.length === 0) return undefined;
  const minSec = targetRecSec - 25;
  const maxSec = targetRecSec + 25;

  let lo = 0;
  let hi = events.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid]!.clearSec < minSec) lo = mid + 1;
    else hi = mid;
  }

  for (let i = lo; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.clearSec > maxSec) break;
    if ((!platCode || !ev.plat || ev.plat === platCode) && (!ev.color || ev.color === lineId)) {
      return ev;
    }
  }
  return undefined;
}

export async function calibrateProfilesFromLogs(options: {
  logsDir: string;
  staticData: CalibrationStaticInput;
  now?: Date;
}): Promise<SegmentProfiles> {
  const fullStatic = buildFullStatic(options.staticData);
  const index = createTransitIndex(fullStatic);
  const baselines = collectRailBaselines(index);

  const schedByPair = new Map<string, number>();
  for (const [key, base] of baselines) {
    schedByPair.set(key, base.schedRuns.length > 0 ? median(base.schedRuns) : 60);
  }

  const allFiles = existsSync(options.logsDir) ? (await readdir(options.logsDir)).sort() : [];
  const etdFiles = allFiles.filter((f) => f.endsWith("-etd.ndjson"));
  const tuFiles = allFiles.filter((f) => f.endsWith("-tripUpdates.ndjson"));

  const etdClearsByStn = await streamEtdClears(options.logsDir, etdFiles);

  const segRuns = new Map<string, number[]>();
  const stnDwells = new Map<StationId, number[]>();
  const pairOriginDwells = new Map<string, number[]>();

  const canceledEnum = transit_realtime.TripDescriptor.ScheduleRelationship.CANCELED;
  const skippedEnum = transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SKIPPED;

  for (const file of tuFiles) {
    const rl = readline.createInterface({
      input: createReadStream(join(options.logsDir, file), "utf8"),
      crlfDelay: Infinity,
    });
    const active = new Map<string, ActiveTripState>();
    const stopHistory = new Map<string, Map<number, RecordedStop>>();

    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let rec: { receivedAtMs?: unknown; payload?: unknown };
        try {
          rec = JSON.parse(line) as { receivedAtMs?: unknown; payload?: unknown };
        } catch {
          continue;
        }
        if (typeof rec.payload !== "string" || typeof rec.receivedAtMs !== "number") continue;

        let feed: TransitRealtimeNs.FeedMessage;
        try {
          feed = transit_realtime.FeedMessage.decode(Buffer.from(rec.payload, "base64"));
        } catch {
          continue;
        }

        const hdrSec =
          toFiniteNumber(feed.header?.timestamp) ?? Math.round(rec.receivedAtMs / 1000);
        const recSec = rec.receivedAtMs / 1000;
        const fetchLag = recSec - hdrSec;

        for (const entity of feed.entity) {
          const tu = entity.tripUpdate;
          const tripId = tu?.trip?.tripId;
          if (!tripId || tu.trip?.scheduleRelationship === canceledEnum) continue;

          const trip = index.tripById.get(tripId);
          if (!trip) continue;
          const route = index.routeById.get(trip.routeId);
          if (!route || route.kind !== "rail") continue;

          const firstStu = tu.stopTimeUpdate?.find(
            (s) => s.scheduleRelationship !== skippedEnum && s.stopId,
          );
          if (!firstStu?.stopId) continue;
          const plat = index.platformByStopId.get(firstStu.stopId);
          if (!plat) continue;

          const prev = active.get(tripId);
          const startIdx = prev ? prev.stopIdx : 0;
          let foundIdx = -1;
          for (let k = startIdx; k < trip.stopTimes.length; k++) {
            const stopPlat = index.platformByIndex[trip.stopTimes[k]![0]];
            if (stopPlat?.stationId === plat.stationId) {
              foundIdx = k;
              break;
            }
          }
          if (foundIdx === -1) continue;

          const arrT = toFiniteNumber(firstStu.arrival?.time) ?? 0;
          const delay =
            toFiniteNumber(firstStu.arrival?.delay) ??
            toFiniteNumber(firstStu.departure?.delay) ??
            toFiniteNumber(tu.delay) ??
            0;

          if (!prev || foundIdx !== prev.stopIdx) {
            if (
              prev &&
              hdrSec - prev.lastHdr <= MAX_TICK_GAP_SEC &&
              foundIdx === prev.stopIdx + 1
            ) {
              const tuDropSec = (prev.lastHdr + hdrSec) / 2;
              const tuDropRecSec = (prev.lastRec + recSec) / 2;
              let clearSec = tuDropSec;
              let held = false;

              const pCode = index.platformByStopId.get(prev.stopId)?.code ?? "";
              const ev = findMatchingEtdClear(
                etdClearsByStn.get(prev.stn),
                tuDropRecSec,
                pCode,
                route.lineId,
              );
              if (ev) {
                if (ev.durSec >= STALLED_LEAVING_SEC || ev.maxDelay >= MAX_DELAY_SEC) {
                  held = true;
                }
                const etdFeedSec = ev.clearSec - fetchLag;
                if (etdFeedSec < clearSec && clearSec - etdFeedSec <= 20) {
                  clearSec = etdFeedSec;
                }
              }

              let tripStops = stopHistory.get(tripId);
              if (!tripStops) {
                tripStops = new Map();
                stopHistory.set(tripId, tripStops);
              }
              tripStops.set(prev.stopIdx, {
                stn: prev.stn,
                arrSec: prev.firstArrSec,
                depSec: clearSec - DEPARTURE_CLEAR_OFFSET_SEC,
                maxDelay: prev.maxDelay,
                held,
              });
            }

            active.set(tripId, {
              stopIdx: foundIdx,
              stn: plat.stationId,
              stopId: firstStu.stopId,
              firstArrSec: arrT,
              lastHdr: hdrSec,
              lastRec: recSec,
              maxDelay: delay,
            });
          } else if (hdrSec - prev.lastHdr > MAX_TICK_GAP_SEC) {
            active.set(tripId, {
              stopIdx: foundIdx,
              stn: plat.stationId,
              stopId: firstStu.stopId,
              firstArrSec: arrT,
              lastHdr: hdrSec,
              lastRec: recSec,
              maxDelay: delay,
            });
          } else {
            prev.lastHdr = hdrSec;
            prev.lastRec = recSec;
            if (delay > prev.maxDelay) prev.maxDelay = delay;
            if (arrT > 0 && hdrSec < arrT - 15) {
              prev.firstArrSec = arrT;
            }
          }
        }
      }
    } finally {
      rl.close();
    }

    for (const [tripId, stops] of stopHistory) {
      const trip = index.tripById.get(tripId);
      if (!trip) continue;

      for (const [idx, sA] of stops) {
        const schedDwellA = trip.stopTimes[idx]![2] - trip.stopTimes[idx]![1];
        let dwellA: number | undefined;
        if (
          idx > 0 &&
          !sA.held &&
          sA.maxDelay <= MAX_DELAY_SEC &&
          sA.arrSec > 0 &&
          schedDwellA < 120
        ) {
          const d = sA.depSec - sA.arrSec;
          if (d >= 5 && d <= 120) {
            dwellA = d;
            const list = stnDwells.get(sA.stn);
            if (list) list.push(d);
            else stnDwells.set(sA.stn, [d]);
          }
        }

        const sB = stops.get(idx + 1);
        if (!sB || sA.stn === sB.stn) continue;
        if (sA.held || sB.held || sA.maxDelay > MAX_DELAY_SEC || sB.maxDelay > MAX_DELAY_SEC) {
          continue;
        }
        if (sB.arrSec <= 0) continue;

        const key = `${sA.stn}->${sB.stn}`;
        const schedRun = schedByPair.get(key);
        if (!schedRun) continue;

        const runSec = sB.arrSec - sA.depSec;
        if (
          Number.isFinite(runSec) &&
          runSec > 10 &&
          runSec >= OUTLIER_MIN_MULT * schedRun &&
          runSec <= OUTLIER_MAX_MULT * schedRun
        ) {
          const runs = segRuns.get(key);
          if (runs) runs.push(runSec);
          else segRuns.set(key, [runSec]);

          if (dwellA !== undefined) {
            const pDwells = pairOriginDwells.get(key);
            if (pDwells) pDwells.push(dwellA);
            else pairOriginDwells.set(key, [dwellA]);
          }
        }
      }
    }
  }

  const segments: Record<string, SegmentProfile> = {};
  const sortedKeys = [...baselines.keys()].sort();

  for (const key of sortedKeys) {
    const base = baselines.get(key)!;
    const scheduledRunSec = round1(schedByPair.get(key) ?? 60);
    const curve = normalizeCurve(base.bestMotion?.curve ?? []);
    const runs = segRuns.get(key) ?? [];

    if (runs.length >= MIN_CALIBRATED_SAMPLES) {
      const fromStn = key.slice(0, 4);
      const pairDwells = pairOriginDwells.get(key) ?? [];
      const fallbackDwells = stnDwells.get(fromStn) ?? [];
      const dwellSource =
        pairDwells.length >= MIN_CALIBRATED_SAMPLES
          ? pairDwells
          : fallbackDwells.length >= MIN_CALIBRATED_SAMPLES
            ? fallbackDwells
            : undefined;

      segments[key] = {
        medianRunSec: Math.max(1, round1(median(runs))),
        scheduledRunSec,
        ...(dwellSource ? { originDwellSec: round1(median(dwellSource)) } : {}),
        curve,
        samples: runs.length,
        source: "log-calibrated",
      };
    } else {
      const priorSec =
        base.bestMotion && base.bestMotion.totalTimeSec > 0
          ? base.bestMotion.totalTimeSec
          : scheduledRunSec;
      segments[key] = {
        medianRunSec: Math.max(1, round1(priorSec)),
        scheduledRunSec,
        curve,
        samples: 0,
        source: "physics",
      };
    }
  }

  return segmentProfilesSchema.parse({
    generatedAt: (options.now ?? new Date()).toISOString(),
    segments,
  });
}

export async function writeCalibratedProfiles(
  profiles: SegmentProfiles,
  outPath: string,
): Promise<number> {
  segmentProfilesSchema.parse(profiles);
  await mkdir(dirname(outPath), { recursive: true });
  const json = `${JSON.stringify(profiles)}\n`;
  await writeFile(outPath, json, "utf8");
  return Buffer.byteLength(json, "utf8");
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const defaultLogsDir = resolve(packageRoot, "..", "..", "apps", "backend", "logs");
  const logsDirArg = argValue(args, "--logs-dir");
  const logsDir = logsDirArg ? resolve(logsDirArg) : defaultLogsDir;
  if (logsDirArg && !existsSync(logsDir)) {
    throw new Error(`--logs-dir not found: ${logsDir}`);
  }
  const outPath = resolve(
    argValue(args, "--out") ?? join(packageRoot, "generated", "segment-profiles.json"),
  );
  const genDir = join(packageRoot, "generated");

  const readJson = async <T>(name: string): Promise<T> =>
    JSON.parse(await readFile(join(genDir, name), "utf8")) as T;

  const [stations, lines, timetable, shapes] = await Promise.all([
    readJson<Station[]>("stations.json"),
    readJson<Line[]>("lines.json"),
    readJson<Timetable>("timetable.json"),
    readJson<Shapes>("shapes.json"),
  ]);

  const startedAt = Date.now();
  const profiles = await calibrateProfilesFromLogs({
    logsDir,
    staticData: { stations, lines, timetable, shapes },
  });
  const bytes = await writeCalibratedProfiles(profiles, outPath);

  const entries = Object.values(profiles.segments);
  const calibratedCount = entries.filter((s) => s.source === "log-calibrated").length;
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `Calibrated ${calibratedCount}/${entries.length} rail segments in ${elapsedSec}s -> ${outPath} (${(bytes / 1024).toFixed(1)} KB)`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
