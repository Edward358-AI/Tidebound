/**
 * Two-pass offline calibrator CLI (docs/TRAIN-TRACKING.md §4.2):
 * - Pass A: streams local raw backend NDJSON logs (`*-etd.ndjson`, `*-tripUpdates.ndjson`),
 *   extracts clean stop-to-stop run times and station dwells across non-delayed trips, and
 *   merges them with Layer 1 ATO physics curves.
 * - Pass B (`--traces <dir-or-file>`): ingests `.gpx` / `.json` ride traces, filters noisy
 *   or off-track fixes and signal gaps, computes point-wise median monotonic 21-sample `d(t)`
 *   curves (`gps-calibrated`) for above-ground segments (`samples >= 3`) while preserving
 *   Pass A + Layer 1 physics on underground segments.
 * - Lag summary (`--align-logs`): cross-aligns `.gpx`/`.json` traces against paired NDJSON
 *   logs to measure physical dwell (`v < 0.5 m/s`), ETD `"Leaving"` onset lead, and
 *   first-clear lag (`departureClearOffsetSec`).
 *
 *   pnpm --filter @tidebound/bart-data calibrate-profiles
 *   pnpm --filter @tidebound/bart-data calibrate-profiles -- --logs-dir path/to/logs --traces path/to/traces --align-logs
 */
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";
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
const MIN_PHYSICAL_DWELL_SEC = 15;
const MAX_TICK_GAP_SEC = 45;
const MAX_DELAY_SEC = 120;
const OUTLIER_MAX_MULT = 1.35;
const OUTLIER_MIN_MULT = 0.4;
const MIN_CALIBRATED_SAMPLES = 3;
const STALLED_LEAVING_SEC = 120;

const MAX_TRACE_ACCURACY_M = 30;
const MAX_OFF_TRACK_M = 100;
const MAX_TRACE_GAP_MS = 15_000;
const STATION_PROXIMITY_M = 120;
const MOTIONLESS_SPEED_MPS = 0.5;
const METERS_PER_DEG_LAT = 111_320;
const DEG_TO_RAD = Math.PI / 180;

/** Underground / portal rail segments where surface GPS drops out (docs/TRAIN-TRACKING.md §4.2). */
const UNDERGROUND_SEGMENTS = new Set<string>([
  "EMBR->WOAK",
  "WOAK->EMBR",
  "EMBR->MONT",
  "MONT->EMBR",
  "MONT->POWL",
  "POWL->MONT",
  "POWL->CIVC",
  "CIVC->POWL",
  "CIVC->16TH",
  "16TH->CIVC",
  "16TH->24TH",
  "24TH->16TH",
  "24TH->GLEN",
  "GLEN->24TH",
  "ROCK->ORIN",
  "ORIN->ROCK",
  "COLM->SSAN",
  "SSAN->COLM",
  "SSAN->SBRN",
  "SBRN->SSAN",
  "12TH->19TH",
  "19TH->12TH",
  "19TH->MCAR",
  "MCAR->19TH",
  "ASHB->DBRK",
  "DBRK->ASHB",
  "DBRK->NBRK",
  "NBRK->DBRK",
]);

export function isUndergroundSegment(segmentKey: string): boolean {
  return UNDERGROUND_SEGMENTS.has(segmentKey);
}

export interface TracePoint {
  lat: number;
  lng: number;
  timestampMs: number;
  accuracyM?: number;
}

export interface AlignedStopSample {
  stationId: StationId;
  dwellSec: number;
  etdOnsetLeadSec?: number;
  etdClearLagSec?: number;
  gtfsRtDropLagSec?: number;
  firstClearLagSec?: number;
  tripId?: string;
}

export interface LagCalibrationSummary {
  stopsMeasured: number;
  etdAlignedCount: number;
  gtfsRtAlignedCount: number;
  medianDwellSec: number | null;
  medianEtdOnsetLeadSec: number | null;
  medianEtdClearLagSec: number | null;
  medianGtfsRtDropLagSec: number | null;
  recommendedDepartureClearOffsetSec: number | null;
  samples: AlignedStopSample[];
}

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
  lastRemainingCount?: number;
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
  polyline?: Array<[number, number]>;
  cumDistM?: number[];
  totalLenM?: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3(n: number): number {
  return Math.round(n * 1_000) / 1_000;
}

function localDistM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const cosLat = Math.cos(((lat1 + lat2) / 2) * DEG_TO_RAD);
  const dy = (lat2 - lat1) * METERS_PER_DEG_LAT;
  const dx = (lng2 - lng1) * METERS_PER_DEG_LAT * cosLat;
  return Math.hypot(dx, dy);
}

function buildCumDistM(poly: ReadonlyArray<readonly [number, number]>): number[] {
  const cum = new Array<number>(poly.length);
  cum[0] = 0;
  for (let i = 1; i < poly.length; i++) {
    cum[i] = cum[i - 1]! + localDistM(poly[i - 1]![0], poly[i - 1]![1], poly[i]![0], poly[i]![1]);
  }
  return cum;
}

function projectPointOntoPolyline(
  lat: number,
  lng: number,
  poly: ReadonlyArray<readonly [number, number]>,
  cumDistM: readonly number[],
): { alongM: number; perpErrM: number } {
  if (poly.length === 0) return { alongM: 0, perpErrM: Infinity };
  if (poly.length === 1) {
    return { alongM: 0, perpErrM: localDistM(lat, lng, poly[0]![0], poly[0]![1]) };
  }

  const cosLat = Math.cos(lat * DEG_TO_RAD);
  let bestErr2 = Infinity;
  let bestAlongM = 0;

  for (let i = 0; i < poly.length - 1; i++) {
    const aLat = poly[i]![0];
    const aLng = poly[i]![1];
    const bLat = poly[i + 1]![0];
    const bLng = poly[i + 1]![1];

    const ax = (aLng - lng) * METERS_PER_DEG_LAT * cosLat;
    const ay = (aLat - lat) * METERS_PER_DEG_LAT;
    const bx = (bLng - lng) * METERS_PER_DEG_LAT * cosLat;
    const by = (bLat - lat) * METERS_PER_DEG_LAT;

    const abx = bx - ax;
    const aby = by - ay;
    const len2 = abx * abx + aby * aby;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * abx + ay * aby) / len2)) : 0;
    const px = ax + t * abx;
    const py = ay + t * aby;
    const err2 = px * px + py * py;
    if (err2 < bestErr2) {
      bestErr2 = err2;
      const segStart = cumDistM[i] ?? 0;
      const segEnd = cumDistM[i + 1] ?? segStart;
      bestAlongM = segStart + t * (segEnd - segStart);
    }
  }

  return { alongM: bestAlongM, perpErrM: Math.sqrt(bestErr2) };
}

export function parseGpxTrace(xml: string): TracePoint[] {
  const points: TracePoint[] = [];
  const trkptRe = /<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/gi;
  let match: RegExpExecArray | null;
  while ((match = trkptRe.exec(xml)) !== null) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const latMatch = /\blat\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const lonMatch = /\blon\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const timeMatch = /<time>\s*([^<]+?)\s*<\/time>/i.exec(body);
    if (!latMatch || !lonMatch || !timeMatch) continue;

    const lat = Number(latMatch[1]);
    const lng = Number(lonMatch[1]);
    const timestampMs = Date.parse(timeMatch[1]!);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(timestampMs)) continue;

    const accMatch = /<(?:accuracy|acc)>\s*([^<]+?)\s*<\/(?:accuracy|acc)>/i.exec(body);
    const accuracyM = accMatch ? Number(accMatch[1]) : undefined;
    points.push({
      lat,
      lng,
      timestampMs,
      ...(accuracyM !== undefined && Number.isFinite(accuracyM) ? { accuracyM } : {}),
    });
  }
  points.sort((a, b) => a.timestampMs - b.timestampMs);
  return points;
}

export function parseJsonTrace(json: string): TracePoint[] {
  const raw = JSON.parse(json) as unknown;
  const rows = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { points?: unknown }).points)
      ? ((raw as { points: unknown[] }).points ?? [])
      : [];

  const points: TracePoint[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const lat = Number(row[0]);
    const lng = Number(row[1]);
    const timestampMs = Number(row[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(timestampMs)) continue;
    const rawAcc = row.length >= 4 && row[3] !== undefined && row[3] !== null ? Number(row[3]) : undefined;
    points.push({
      lat,
      lng,
      timestampMs,
      ...(rawAcc !== undefined && Number.isFinite(rawAcc) ? { accuracyM: rawAcc } : {}),
    });
  }
  points.sort((a, b) => a.timestampMs - b.timestampMs);
  return points;
}

function filterCleanTracePoints(points: readonly TracePoint[]): TracePoint[] {
  return points.filter((p) => p.accuracyM === undefined || p.accuracyM <= MAX_TRACE_ACCURACY_M);
}

async function loadTraceFiles(tracesPath: string): Promise<TracePoint[][]> {
  const st = await stat(tracesPath);
  const filePaths: string[] = [];
  if (st.isDirectory()) {
    const entries = (await readdir(tracesPath)).sort();
    for (const entry of entries) {
      const ext = extname(entry).toLowerCase();
      if (ext === ".gpx" || ext === ".json") {
        filePaths.push(join(tracesPath, entry));
      }
    }
  } else {
    filePaths.push(tracesPath);
  }

  const traces: TracePoint[][] = [];
  for (const filePath of filePaths) {
    const ext = extname(filePath).toLowerCase();
    const content = await readFile(filePath, "utf8");
    const parsed = ext === ".gpx" ? parseGpxTrace(content) : ext === ".json" ? parseJsonTrace(content) : [];
    const cleaned = filterCleanTracePoints(parsed);
    if (cleaned.length >= 2) {
      traces.push(cleaned);
    }
  }
  return traces;
}

interface StationVisit {
  stationId: StationId;
  arrIdx: number;
  depIdx: number;
  wheelStopMs: number;
  wheelStartMs: number;
  dwellSec: number;
}

function nearestStationWithin(
  lat: number,
  lng: number,
  index: TransitIndex,
): { stationId: StationId; distM: number } | undefined {
  let bestId: StationId | undefined;
  let bestDist = STATION_PROXIMITY_M;
  for (const stn of index.data.stations) {
    let d = localDistM(lat, lng, stn.lat, stn.lng);
    for (const plat of stn.platforms) {
      const pd = localDistM(lat, lng, plat.lat, plat.lng);
      if (pd < d) d = pd;
    }
    if (d <= bestDist) {
      bestDist = d;
      bestId = stn.id;
    }
  }
  return bestId !== undefined ? { stationId: bestId, distM: bestDist } : undefined;
}

function extractStationVisits(points: readonly TracePoint[], index: TransitIndex): StationVisit[] {
  const rawVisits: Array<{ stationId: StationId; indices: number[]; dists: number[] }> = [];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const hit = nearestStationWithin(pt.lat, pt.lng, index);
    if (!hit) continue;
    const prev = rawVisits[rawVisits.length - 1];
    if (prev && prev.stationId === hit.stationId) {
      prev.indices.push(i);
      prev.dists.push(hit.distM);
    } else {
      rawVisits.push({ stationId: hit.stationId, indices: [i], dists: [hit.distM] });
    }
  }

  return rawVisits.map((v) => {
    const idxs = v.indices;
    let bestRunStart = -1;
    let bestRunEnd = -1;
    let bestRunDurMs = 0;
    let curRunStart = -1;

    for (let j = 1; j < idxs.length; j++) {
      const iPrev = idxs[j - 1]!;
      const iCurr = idxs[j]!;
      const dtSec = (points[iCurr]!.timestampMs - points[iPrev]!.timestampMs) / 1000;
      const dist = localDistM(
        points[iPrev]!.lat,
        points[iPrev]!.lng,
        points[iCurr]!.lat,
        points[iCurr]!.lng,
      );
      const speed = dtSec > 0 ? dist / dtSec : 0;
      if (speed < MOTIONLESS_SPEED_MPS) {
        if (curRunStart === -1) curRunStart = iPrev;
        const durMs = points[iCurr]!.timestampMs - points[curRunStart]!.timestampMs;
        if (durMs > bestRunDurMs) {
          bestRunDurMs = durMs;
          bestRunStart = curRunStart;
          bestRunEnd = iCurr;
        }
      } else {
        curRunStart = -1;
      }
    }

    if (bestRunStart !== -1 && bestRunEnd > bestRunStart) {
      return {
        stationId: v.stationId,
        arrIdx: bestRunStart,
        depIdx: bestRunEnd,
        wheelStopMs: points[bestRunStart]!.timestampMs,
        wheelStartMs: points[bestRunEnd]!.timestampMs,
        dwellSec: round1(bestRunDurMs / 1000),
      };
    }

    let closestPos = 0;
    for (let j = 1; j < v.dists.length; j++) {
      if (v.dists[j]! < v.dists[closestPos]!) closestPos = j;
    }
    const closestIdx = idxs[closestPos]!;
    const ts = points[closestIdx]!.timestampMs;
    return {
      stationId: v.stationId,
      arrIdx: closestIdx,
      depIdx: closestIdx,
      wheelStopMs: ts,
      wheelStartMs: ts,
      dwellSec: 0,
    };
  });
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
            const shape = shapeId ? index.data.shapes[shapeId] : undefined;
            const poly: Array<[number, number]> =
              shape && idxA >= 0 && idxB > idxA && idxB < shape.length
                ? shape.slice(idxA, idxB + 1).map((p) => [p[0], p[1]])
                : [
                    [aPlat.lat, aPlat.lng],
                    [bPlat.lat, bPlat.lng],
                  ];
            entry.polyline = poly;
            const cum = buildCumDistM(poly);
            entry.cumDistM = cum;
            entry.totalLenM = cum[cum.length - 1] ?? 0;
          }
        }
      }
    }
  }

  return baselines;
}

interface EtdLeavingObs {
  stn: string;
  plat: string;
  color: string;
  delay: number;
  key: string;
}

function parseEtdLeavingPayload(payload: string): EtdLeavingObs[] {
  let etd: { root?: { station?: unknown } };
  try {
    etd = JSON.parse(payload) as { root?: { station?: unknown } };
  } catch {
    return [];
  }

  const out: EtdLeavingObs[] = [];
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
        out.push({ stn: abbr, plat, color, delay, key: `${abbr}:${plat}:${dest}:${color}` });
      }
    }
  }
  return out;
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

        const nowMs = rec.receivedAtMs;
        const seen = new Set<string>();
        for (const obs of parseEtdLeavingPayload(rec.payload)) {
          seen.add(obs.key);
          const cur = active.get(obs.key);
          if (!cur || nowMs - cur.lastMs > MAX_TICK_GAP_SEC * 1000) {
            active.set(obs.key, {
              stn: obs.stn,
              plat: obs.plat,
              color: obs.color,
              startMs: nowMs,
              lastMs: nowMs,
              maxDelay: obs.delay,
            });
          } else {
            cur.lastMs = nowMs;
            if (obs.delay > cur.maxDelay) cur.maxDelay = obs.delay;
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
    const nextDistinctStopIdx = (
      trip: (typeof fullStatic.timetable.trips)[number],
      fromIdx: number,
      fromStn: StationId,
    ) => {
      let k = fromIdx + 1;
      while (k < trip.stopTimes.length) {
        if (index.platformByIndex[trip.stopTimes[k]![0]]?.stationId !== fromStn) return k;
        k++;
      }
      return trip.stopTimes.length;
    };
    const recordDepartureStop = (
      tripId: string,
      prev: ActiveTripState,
      lineId: string,
      hdrSec: number,
      recSec: number,
      fetchLag: number,
    ) => {
      const tuDropSec = (prev.lastHdr + hdrSec) / 2;
      const tuDropRecSec = (prev.lastRec + recSec) / 2;
      let clearSec = tuDropSec;
      let held = false;

      const pCode = index.platformByStopId.get(prev.stopId)?.code ?? "";
      const ev = findMatchingEtdClear(
        etdClearsByStn.get(prev.stn),
        tuDropRecSec,
        pCode,
        lineId,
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
    };
    const finalizeTerminalStop = (tripId: string, prev: ActiveTripState) => {
      const trip = index.tripById.get(tripId);
      if (!trip || prev.stopIdx !== trip.stopTimes.length - 1 || prev.firstArrSec <= 0) return;
      let tripStops = stopHistory.get(tripId);
      if (!tripStops) {
        tripStops = new Map();
        stopHistory.set(tripId, tripStops);
      }
      if (tripStops.has(prev.stopIdx)) return;
      tripStops.set(prev.stopIdx, {
        stn: prev.stn,
        arrSec: prev.firstArrSec,
        depSec: prev.firstArrSec,
        maxDelay: prev.maxDelay,
        held: prev.lastHdr - prev.firstArrSec >= STALLED_LEAVING_SEC,
      });
    };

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
        const seenInTick = new Set<string>();

        for (const entity of feed.entity) {
          const tu = entity.tripUpdate;
          const tripId = tu?.trip?.tripId;
          if (!tripId || tu.trip?.scheduleRelationship === canceledEnum) continue;

          const trip = index.tripById.get(tripId);
          if (!trip) continue;
          const route = index.routeById.get(trip.routeId);
          if (!route || route.kind !== "rail") continue;

          seenInTick.add(tripId);

          const remainingStus = (tu.stopTimeUpdate ?? []).filter(
            (s) => s.scheduleRelationship !== skippedEnum && s.stopId,
          );
          const firstStu = remainingStus[0];
          if (!firstStu?.stopId) continue;
          const remainingCount = remainingStus.length;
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
              foundIdx === nextDistinctStopIdx(trip, prev.stopIdx, prev.stn)
            ) {
              recordDepartureStop(tripId, prev, route.lineId, hdrSec, recSec, fetchLag);
            }

            active.set(tripId, {
              stopIdx: foundIdx,
              stn: plat.stationId,
              stopId: firstStu.stopId,
              firstArrSec: arrT,
              lastHdr: hdrSec,
              lastRec: recSec,
              maxDelay: delay,
              lastRemainingCount: remainingCount,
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
              lastRemainingCount: remainingCount,
            });
          } else {
            prev.lastHdr = hdrSec;
            prev.lastRec = recSec;
            prev.lastRemainingCount = remainingCount;
            if (delay > prev.maxDelay) prev.maxDelay = delay;
            if (arrT > 0 && hdrSec < arrT - 15) {
              prev.firstArrSec = arrT;
            }
          }
        }

        for (const [tripId, prev] of active) {
          if (seenInTick.has(tripId)) continue;
          const trip = index.tripById.get(tripId);
          const route = trip ? index.routeById.get(trip.routeId) : undefined;
          const nextIdx = trip ? nextDistinctStopIdx(trip, prev.stopIdx, prev.stn) : -1;
          if (
            trip &&
            route &&
            (nextIdx === trip.stopTimes.length - 1 ||
              (prev.lastRemainingCount === 1 && nextIdx < trip.stopTimes.length)) &&
            hdrSec - prev.lastHdr <= MAX_TICK_GAP_SEC
          ) {
            // BART GTFS-RT stops emitting a trip right after its last tracked stop (terminal or pre-eBART PITT).
            recordDepartureStop(tripId, prev, route.lineId, hdrSec, recSec, fetchLag);
          } else if (
            trip &&
            nextIdx === trip.stopTimes.length &&
            (hdrSec - prev.lastHdr <= MAX_TICK_GAP_SEC || prev.lastHdr >= prev.firstArrSec)
          ) {
            finalizeTerminalStop(tripId, prev);
          }
          active.delete(tripId);
        }
      }
    } finally {
      rl.close();
    }

    for (const [tripId, prev] of active) {
      if (prev.lastHdr >= prev.firstArrSec) {
        finalizeTerminalStop(tripId, prev);
      }
    }

    for (const [tripId, stops] of stopHistory) {
      const trip = index.tripById.get(tripId);
      if (!trip) continue;

      for (const [idx, sA] of stops) {
        const nextIdx = nextDistinctStopIdx(trip, idx, sA.stn);
        const schedDwellA = trip.stopTimes[idx]![2] - trip.stopTimes[idx]![1];
        let dwellA: number | undefined;
        if (
          idx > 0 &&
          nextIdx < trip.stopTimes.length &&
          !sA.held &&
          sA.maxDelay <= MAX_DELAY_SEC &&
          sA.arrSec > 0 &&
          schedDwellA < 120
        ) {
          const d = sA.depSec - sA.arrSec;
          if (d >= MIN_PHYSICAL_DWELL_SEC && d <= 120) {
            dwellA = d;
            const list = stnDwells.get(sA.stn);
            if (list) list.push(d);
            else stnDwells.set(sA.stn, [d]);
          }
        }

        const sB = stops.get(nextIdx);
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

function resampleTraversalCurve(
  kept: ReadonlyArray<{ timestampMs: number; alongM: number }>,
  totalLenM: number,
): number[] {
  const tStart = kept[0]!.timestampMs;
  const tEnd = kept[kept.length - 1]!.timestampMs;
  const spanMs = tEnd - tStart;
  if (spanMs <= 0 || totalLenM <= 0) {
    return Array.from({ length: 21 }, (_, k) => k / 20);
  }

  const samples: Array<{ u: number; d: number }> = [{ u: 0, d: 0 }];
  let maxD = 0;
  for (const pt of kept) {
    const u = Math.min(1, Math.max(0, (pt.timestampMs - tStart) / spanMs));
    const d = Math.min(1, Math.max(maxD, pt.alongM / totalLenM));
    maxD = d;
    if (u > 0 && u < 1) {
      samples.push({ u, d });
    }
  }
  samples.push({ u: 1, d: 1 });

  const rawCurve = new Array<number>(21);
  let cursor = 0;
  for (let k = 0; k < 21; k++) {
    const targetU = k / 20;
    while (cursor + 1 < samples.length - 1 && samples[cursor + 1]!.u < targetU) {
      cursor++;
    }
    const a = samples[cursor]!;
    const b = samples[cursor + 1] ?? a;
    const spanU = b.u - a.u;
    const f = spanU > 0 ? (targetU - a.u) / spanU : 0;
    rawCurve[k] = a.d + f * (b.d - a.d);
  }
  return normalizeCurve(rawCurve);
}

/**
 * Pass B empirical GPX/JSON trace calibration (docs/TRAIN-TRACKING.md §4.2):
 * Filters noisy/off-track fixes, drops signal gaps and held runs, compiles point-wise
 * median monotonic 21-sample `d(t)` curves (`gps-calibrated`) for above-ground segments
 * with `samples >= 3`, and preserves Pass A + Layer 1 physics on underground segments.
 */
export async function calibrateProfilesFromTraces(options: {
  tracesPath: string;
  baseProfiles: SegmentProfiles;
  staticData: CalibrationStaticInput;
  now?: Date;
}): Promise<SegmentProfiles> {
  const index = createTransitIndex(buildFullStatic(options.staticData));
  const baselines = collectRailBaselines(index);
  const traces = await loadTraceFiles(options.tracesPath);

  const curvesByPair = new Map<string, number[][]>();
  const runsByPair = new Map<string, number[]>();

  for (const trace of traces) {
    const visits = extractStationVisits(trace, index);
    for (let i = 0; i < visits.length - 1; i++) {
      const visitA = visits[i]!;
      const visitB = visits[i + 1]!;
      if (visitA.stationId === visitB.stationId) continue;

      const key = `${visitA.stationId}->${visitB.stationId}`;
      if (isUndergroundSegment(key)) continue;

      const base = baselines.get(key);
      const baseSeg = options.baseProfiles.segments[key];
      if (!base?.polyline || !base.cumDistM || !base.totalLenM || base.totalLenM <= 0 || !baseSeg) {
        continue;
      }

      const sliceStart = Math.min(visitA.depIdx, visitB.arrIdx);
      const sliceEnd = Math.max(visitA.depIdx, visitB.arrIdx);
      const kept: Array<{ timestampMs: number; alongM: number }> = [];

      for (let idx = sliceStart; idx <= sliceEnd; idx++) {
        const pt = trace[idx]!;
        const proj = projectPointOntoPolyline(pt.lat, pt.lng, base.polyline, base.cumDistM);
        if (proj.perpErrM <= MAX_OFF_TRACK_M) {
          kept.push({ timestampMs: pt.timestampMs, alongM: proj.alongM });
        }
      }
      if (kept.length < 2) continue;

      let hasGap = false;
      for (let j = 1; j < kept.length; j++) {
        if (kept[j]!.timestampMs - kept[j - 1]!.timestampMs > MAX_TRACE_GAP_MS) {
          hasGap = true;
          break;
        }
      }
      if (hasGap) continue;

      const firstFrac = kept[0]!.alongM / base.totalLenM;
      const lastFrac = kept[kept.length - 1]!.alongM / base.totalLenM;
      if (firstFrac > 0.25 || lastFrac < 0.75) continue;

      const runSec = (kept[kept.length - 1]!.timestampMs - kept[0]!.timestampMs) / 1000;
      const refRun = baseSeg.medianRunSec;
      if (
        !Number.isFinite(runSec) ||
        runSec <= 10 ||
        runSec < OUTLIER_MIN_MULT * refRun ||
        runSec > OUTLIER_MAX_MULT * refRun
      ) {
        continue;
      }

      const curve = resampleTraversalCurve(kept, base.totalLenM);
      const cList = curvesByPair.get(key);
      if (cList) cList.push(curve);
      else curvesByPair.set(key, [curve]);

      const rList = runsByPair.get(key);
      if (rList) rList.push(runSec);
      else runsByPair.set(key, [runSec]);
    }
  }

  const segments: Record<string, SegmentProfile> = {};
  for (const [key, seg] of Object.entries(options.baseProfiles.segments)) {
    const curves = curvesByPair.get(key);
    if (isUndergroundSegment(key) || !curves || curves.length < MIN_CALIBRATED_SAMPLES) {
      segments[key] = seg;
      continue;
    }

    const medianRaw = new Array<number>(21);
    for (let k = 0; k < 21; k++) {
      medianRaw[k] = median(curves.map((c) => c[k]!));
    }
    const runs = runsByPair.get(key) ?? [];

    segments[key] = {
      medianRunSec:
        seg.source === "physics" && runs.length >= MIN_CALIBRATED_SAMPLES
          ? Math.max(1, round1(median(runs)))
          : seg.medianRunSec,
      scheduledRunSec: seg.scheduledRunSec,
      ...(seg.originDwellSec !== undefined ? { originDwellSec: seg.originDwellSec } : {}),
      curve: normalizeCurve(medianRaw),
      samples: curves.length,
      source: "gps-calibrated",
    };
  }

  return segmentProfilesSchema.parse({
    generatedAt: (options.now ?? new Date()).toISOString(),
    segments,
  });
}

interface EtdLeavingWindow {
  stn: string;
  plat: string;
  color: string;
  onMs: number;
  offMs: number;
}

interface TripStopDrop {
  tripId: string;
  lineId: string;
  stn: StationId;
  platCode: string;
  dropMs: number;
}

/**
 * Paired GPX/JSON trace vs NDJSON log lag cross-alignment (docs/TRAIN-TRACKING.md §4.2):
 * Measures physical dwell (`v < 0.5 m/s`), ETD `"Leaving"` onset lead before stop,
 * ETD clear lag, GTFS-RT stop-drop lag, and recommended `departureClearOffsetSec`.
 */
export async function alignTracesWithLogs(options: {
  tracesPath: string;
  logsDir: string;
  staticData: CalibrationStaticInput;
}): Promise<LagCalibrationSummary> {
  const index = createTransitIndex(buildFullStatic(options.staticData));
  const traces = await loadTraceFiles(options.tracesPath);

  const stops: StationVisit[] = [];
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const trace of traces) {
    if (trace.length === 0) continue;
    minMs = Math.min(minMs, trace[0]!.timestampMs);
    maxMs = Math.max(maxMs, trace[trace.length - 1]!.timestampMs);
    for (const v of extractStationVisits(trace, index)) {
      if (v.dwellSec > 0) stops.push(v);
    }
  }

  const windowStartMs = minMs - 120_000;
  const windowEndMs = maxMs + 120_000;

  const allFiles = existsSync(options.logsDir) ? (await readdir(options.logsDir)).sort() : [];
  const etdFiles = allFiles.filter((f) => f.endsWith("-etd.ndjson"));
  const tuFiles = allFiles.filter((f) => f.endsWith("-tripUpdates.ndjson"));

  const etdWindowsByStn = new Map<string, EtdLeavingWindow[]>();
  if (stops.length > 0) {
    for (const file of etdFiles) {
      const rl = readline.createInterface({
        input: createReadStream(join(options.logsDir, file), "utf8"),
        crlfDelay: Infinity,
      });
      const active = new Map<string, ActiveLeaving>();
      let prevTickMs: number | undefined;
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
          const nowMs = rec.receivedAtMs;
          if (nowMs < windowStartMs || nowMs > windowEndMs) continue;

          const seen = new Set<string>();
          for (const obs of parseEtdLeavingPayload(rec.payload)) {
            seen.add(obs.key);
            const cur = active.get(obs.key);
            if (!cur || nowMs - cur.lastMs > MAX_TICK_GAP_SEC * 1000) {
              const onMs =
                prevTickMs !== undefined && nowMs - prevTickMs <= MAX_TICK_GAP_SEC * 1000
                  ? (prevTickMs + nowMs) / 2
                  : nowMs;
              active.set(obs.key, {
                stn: obs.stn,
                plat: obs.plat,
                color: obs.color,
                startMs: onMs,
                lastMs: nowMs,
                maxDelay: obs.delay,
              });
            } else {
              cur.lastMs = nowMs;
            }
          }

          for (const [key, cur] of active) {
            if (!seen.has(key)) {
              if (nowMs - cur.lastMs <= MAX_TICK_GAP_SEC * 1000) {
                const win: EtdLeavingWindow = {
                  stn: cur.stn,
                  plat: cur.plat,
                  color: cur.color,
                  onMs: cur.startMs,
                  offMs: (cur.lastMs + nowMs) / 2,
                };
                const list = etdWindowsByStn.get(cur.stn);
                if (list) list.push(win);
                else etdWindowsByStn.set(cur.stn, [win]);
              }
              active.delete(key);
            }
          }
          prevTickMs = nowMs;
        }
      } finally {
        rl.close();
      }
    }
  }

  const tuDropsByStn = new Map<StationId, TripStopDrop[]>();
  const canceledEnum = transit_realtime.TripDescriptor.ScheduleRelationship.CANCELED;
  const skippedEnum = transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SKIPPED;

  if (stops.length > 0) {
    for (const file of tuFiles) {
      const rl = readline.createInterface({
        input: createReadStream(join(options.logsDir, file), "utf8"),
        crlfDelay: Infinity,
      });
      const active = new Map<string, ActiveTripState>();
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
          if (rec.receivedAtMs < windowStartMs || rec.receivedAtMs > windowEndMs) continue;

          let feed: TransitRealtimeNs.FeedMessage;
          try {
            feed = transit_realtime.FeedMessage.decode(Buffer.from(rec.payload, "base64"));
          } catch {
            continue;
          }
          const hdrSec =
            toFiniteNumber(feed.header?.timestamp) ?? Math.round(rec.receivedAtMs / 1000);
          const recSec = rec.receivedAtMs / 1000;

          for (const entity of feed.entity) {
            const tu = entity.tripUpdate;
            const tripId = tu?.trip?.tripId;
            if (!tripId || tu.trip?.scheduleRelationship === canceledEnum) continue;

            const trip = index.tripById.get(tripId);
            const route = trip ? index.routeById.get(trip.routeId) : undefined;
            if (!trip || !route || route.kind !== "rail") continue;

            const firstStu = tu.stopTimeUpdate?.find(
              (s) => s.scheduleRelationship !== skippedEnum && s.stopId,
            );
            if (!firstStu?.stopId) continue;
            const plat = index.platformByStopId.get(firstStu.stopId);
            if (!plat) continue;

            const prev = active.get(tripId);
            let foundIdx = -1;
            const startIdx = prev ? prev.stopIdx : 0;
            for (let k = startIdx; k < trip.stopTimes.length; k++) {
              if (index.platformByIndex[trip.stopTimes[k]![0]]?.stationId === plat.stationId) {
                foundIdx = k;
                break;
              }
            }
            if (foundIdx === -1) continue;

            if (!prev || foundIdx !== prev.stopIdx) {
              if (prev && hdrSec - prev.lastHdr <= MAX_TICK_GAP_SEC && foundIdx === prev.stopIdx + 1) {
                const dropMs = ((prev.lastHdr + hdrSec) / 2) * 1000;
                const platCode = index.platformByStopId.get(prev.stopId)?.code ?? "";
                const ev: TripStopDrop = {
                  tripId,
                  lineId: route.lineId,
                  stn: prev.stn,
                  platCode,
                  dropMs,
                };
                const list = tuDropsByStn.get(prev.stn);
                if (list) list.push(ev);
                else tuDropsByStn.set(prev.stn, [ev]);
              }
              active.set(tripId, {
                stopIdx: foundIdx,
                stn: plat.stationId,
                stopId: firstStu.stopId,
                firstArrSec: 0,
                lastHdr: hdrSec,
                lastRec: recSec,
                maxDelay: 0,
              });
            } else {
              prev.lastHdr = hdrSec;
              prev.lastRec = recSec;
            }
          }
        }
      } finally {
        rl.close();
      }
    }
  }

  const samples: AlignedStopSample[] = [];
  const dwells: number[] = [];
  const onsetLeads: number[] = [];
  const etdClears: number[] = [];
  const rtDrops: number[] = [];
  const firstClears: number[] = [];

  for (const s of stops) {
    const tuCandidates = (tuDropsByStn.get(s.stationId) ?? [])
      .filter((d) => Math.abs(d.dropMs - s.wheelStartMs) <= 60_000)
      .sort((a, b) => Math.abs(a.dropMs - s.wheelStartMs) - Math.abs(b.dropMs - s.wheelStartMs));
    const bestTu = tuCandidates[0];

    const etdCandidates = (etdWindowsByStn.get(s.stationId) ?? [])
      .filter((w) => {
        const overlaps = w.offMs >= s.wheelStopMs - 60_000 && w.onMs <= s.wheelStartMs + 60_000;
        if (!overlaps) return false;
        if (bestTu) {
          const platOk = !bestTu.platCode || !w.plat || w.plat === bestTu.platCode;
          const colorOk = !w.color || w.color === bestTu.lineId;
          return platOk && colorOk;
        }
        return true;
      })
      .sort((a, b) => Math.abs(a.offMs - s.wheelStartMs) - Math.abs(b.offMs - s.wheelStartMs));
    const bestEtd = etdCandidates[0];

    const etdOnsetLeadSec = bestEtd ? round1((s.wheelStopMs - bestEtd.onMs) / 1000) : undefined;
    const etdClearLagSec = bestEtd ? round1((bestEtd.offMs - s.wheelStartMs) / 1000) : undefined;
    const gtfsRtDropLagSec = bestTu ? round1((bestTu.dropMs - s.wheelStartMs) / 1000) : undefined;
    const clearCandidates = [etdClearLagSec, gtfsRtDropLagSec].filter(
      (v): v is number => v !== undefined,
    );
    const firstClearLagSec =
      clearCandidates.length > 0 ? round1(Math.min(...clearCandidates)) : undefined;

    dwells.push(s.dwellSec);
    if (etdOnsetLeadSec !== undefined) onsetLeads.push(etdOnsetLeadSec);
    if (etdClearLagSec !== undefined) etdClears.push(etdClearLagSec);
    if (gtfsRtDropLagSec !== undefined) rtDrops.push(gtfsRtDropLagSec);
    if (firstClearLagSec !== undefined) firstClears.push(firstClearLagSec);

    samples.push({
      stationId: s.stationId,
      dwellSec: s.dwellSec,
      ...(etdOnsetLeadSec !== undefined ? { etdOnsetLeadSec } : {}),
      ...(etdClearLagSec !== undefined ? { etdClearLagSec } : {}),
      ...(gtfsRtDropLagSec !== undefined ? { gtfsRtDropLagSec } : {}),
      ...(firstClearLagSec !== undefined ? { firstClearLagSec } : {}),
      ...(bestTu ? { tripId: bestTu.tripId } : {}),
    });
  }

  return {
    stopsMeasured: samples.length,
    etdAlignedCount: etdClears.length,
    gtfsRtAlignedCount: rtDrops.length,
    medianDwellSec: dwells.length > 0 ? round1(median(dwells)) : null,
    medianEtdOnsetLeadSec: onsetLeads.length > 0 ? round1(median(onsetLeads)) : null,
    medianEtdClearLagSec: etdClears.length > 0 ? round1(median(etdClears)) : null,
    medianGtfsRtDropLagSec: rtDrops.length > 0 ? round1(median(rtDrops)) : null,
    recommendedDepartureClearOffsetSec: firstClears.length > 0 ? round1(median(firstClears)) : null,
    samples,
  };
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
  const tracesArg = argValue(args, "--traces");
  const tracesPath = tracesArg ? resolve(tracesArg) : undefined;
  if (tracesPath && !existsSync(tracesPath)) {
    throw new Error(`--traces not found: ${tracesPath}`);
  }
  const alignLogs = args.includes("--align-logs");
  if (alignLogs && !tracesPath) {
    throw new Error("--align-logs requires --traces <dir-or-file>");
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
  const staticData = { stations, lines, timetable, shapes };

  const startedAt = Date.now();
  let profiles = await calibrateProfilesFromLogs({ logsDir, staticData });
  if (tracesPath) {
    profiles = await calibrateProfilesFromTraces({
      tracesPath,
      baseProfiles: profiles,
      staticData,
    });
  }
  const bytes = await writeCalibratedProfiles(profiles, outPath);

  const entries = Object.values(profiles.segments);
  const logCount = entries.filter((s) => s.source === "log-calibrated").length;
  const gpsCount = entries.filter((s) => s.source === "gps-calibrated").length;
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `Calibrated ${logCount + gpsCount}/${entries.length} rail segments (${logCount} log, ${gpsCount} gps) in ${elapsedSec}s -> ${outPath} (${(bytes / 1024).toFixed(1)} KB)`,
  );

  if (alignLogs && tracesPath) {
    const summary = await alignTracesWithLogs({ tracesPath, logsDir, staticData });
    console.log(
      `Lag alignment (${summary.stopsMeasured} stops): dwell=${summary.medianDwellSec ?? "n/a"}s, etdLead=${summary.medianEtdOnsetLeadSec ?? "n/a"}s, etdClear=${summary.medianEtdClearLagSec ?? "n/a"}s, rtDrop=${summary.medianGtfsRtDropLagSec ?? "n/a"}s, recommendedDepartureClearOffsetSec=${summary.recommendedDepartureClearOffsetSec ?? "n/a"}s`,
    );
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
