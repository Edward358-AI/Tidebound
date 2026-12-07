import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import type {
  FareTable,
  Line,
  Shapes,
  Station,
  StationId,
  Timetable,
  TransferRule,
  Trip,
} from "@tidebound/bart-data";
import {
  getTransitIndex,
  isServiceActiveOnDate,
  toServiceClock,
  type BartStaticData,
} from "@tidebound/bart-math";
import type { transit_realtime as TransitRealtimeNs } from "gtfs-realtime-bindings";

const require = createRequire(import.meta.url);
const { transit_realtime } = require("gtfs-realtime-bindings") as {
  transit_realtime: typeof TransitRealtimeNs;
};

interface NdjsonRecord {
  receivedAtMs: number;
  feed: string;
  encoding: "utf8" | "base64";
  payload: string;
}

export interface FeedFixtureTick {
  receivedAtMs: number;
  tripUpdatesBase64: string;
  etd: { receivedAtMs: number; payload: unknown };
  alerts: { receivedAtMs: number; base64: string };
  elevators: { receivedAtMs: number; payload: unknown };
}

export interface FeedFixtureTicksFile {
  scenario: string;
  extractedFrom: {
    date: string;
    startIndex: number;
  };
  ticks: FeedFixtureTick[];
}

interface ExtractScenarioArgs {
  scenario: string;
  date: string;
  startIndex: number;
  tickCount: number;
  stride?: number;
  logDir: string;
  outDir: string;
  etdStations: Set<string>;
}

const DEFAULT_ETD_STATIONS = ["ANTC", "PCTR", "ROCK", "19TH"] as const;

const PRESETS: Array<{ scenario: string; date: string; startIndex: number }> = [
  { scenario: "peak-disrupted", date: "2026-12-05", startIndex: 1823 },
  { scenario: "steady-baseline", date: "2026-12-04", startIndex: 2100 },
  { scenario: "post-midnight", date: "2026-12-05", startIndex: 2869 },
];

function repoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../..");
}

async function loadFullStaticData(root: string): Promise<BartStaticData> {
  const genDir = path.join(root, "packages/bart-data/generated");
  const readJson = async <T>(name: string): Promise<T> =>
    JSON.parse(await readFile(path.join(genDir, name), "utf8")) as T;

  const [stations, lines, timetable, fares, shapes, transfers] = await Promise.all([
    readJson<Station[]>("stations.json"),
    readJson<Line[]>("lines.json"),
    readJson<Timetable>("timetable.json"),
    readJson<FareTable>("fares.json"),
    readJson<Shapes>("shapes.json"),
    readJson<TransferRule[]>("transfers.json"),
  ]);
  return { stations, lines, timetable, fares, shapes, transfers };
}

async function readNdjsonRange(
  filePath: string,
  startIndex: number,
  count: number,
  stride = 1,
): Promise<NdjsonRecord[]> {
  const rl = readline.createInterface({
    input: createReadStream(filePath, "utf8"),
    crlfDelay: Infinity,
  });
  const out: NdjsonRecord[] = [];
  let idx = -1;
  for await (const line of rl) {
    if (!line.trim()) continue;
    idx++;
    if (idx >= startIndex && (idx - startIndex) % stride === 0) {
      out.push(JSON.parse(line) as NdjsonRecord);
      if (out.length === count) {
        rl.close();
        break;
      }
    }
  }
  if (out.length < count) {
    throw new Error(
      `Expected ${count} records from ${filePath} starting at ${startIndex}, found ${out.length}`,
    );
  }
  return out;
}

async function readAllSmallNdjson(filePath: string): Promise<NdjsonRecord[]> {
  const text = await readFile(filePath, "utf8");
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as NdjsonRecord);
}

async function findNearestRecords(filePath: string, targetsMs: number[]): Promise<NdjsonRecord[]> {
  const rl = readline.createInterface({
    input: createReadStream(filePath, "utf8"),
    crlfDelay: Infinity,
  });
  const best: Array<{ diff: number; rec: NdjsonRecord } | null> = targetsMs.map(() => null);
  for await (const line of rl) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as NdjsonRecord;
    for (let i = 0; i < targetsMs.length; i++) {
      const diff = Math.abs(rec.receivedAtMs - targetsMs[i]!);
      if (!best[i] || diff < best[i]!.diff) {
        best[i] = { diff, rec };
      }
    }
  }
  return best.map((item, idx) => {
    if (!item) {
      throw new Error(`No records found in ${filePath} for target ${targetsMs[idx]}`);
    }
    return item.rec;
  });
}

function findLatestBeforeOrNearest(records: NdjsonRecord[], targetMs: number): NdjsonRecord {
  let latestBefore: NdjsonRecord | null = null;
  let nearest: NdjsonRecord | null = null;
  let bestDiff = Infinity;
  for (const rec of records) {
    if (rec.receivedAtMs <= targetMs) {
      if (!latestBefore || rec.receivedAtMs > latestBefore.receivedAtMs) {
        latestBefore = rec;
      }
    }
    const diff = Math.abs(rec.receivedAtMs - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      nearest = rec;
    }
  }
  const chosen = latestBefore ?? nearest;
  if (!chosen) {
    throw new Error(`Empty NDJSON record list for target ${targetMs}`);
  }
  return chosen;
}

function trimEtdPayload(rawPayload: unknown, keepStations: Set<string>): unknown {
  if (rawPayload === null || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return rawPayload;
  }
  const top = rawPayload as Record<string, unknown>;
  const rootRaw = top["root"];
  if (rootRaw === null || typeof rootRaw !== "object" || Array.isArray(rootRaw)) {
    return rawPayload;
  }
  const root = rootRaw as Record<string, unknown>;
  const stationsRaw = root["station"];
  const stationList = Array.isArray(stationsRaw) ? stationsRaw : stationsRaw ? [stationsRaw] : [];
  const kept = stationList.filter((s) => {
    if (s === null || typeof s !== "object") return false;
    const abbr = String((s as Record<string, unknown>)["abbr"] ?? "")
      .trim()
      .toUpperCase();
    return keepStations.has(abbr);
  });

  // Drop bulky non-transit root metadata if absent from parser needs while preserving root shape
  const trimmedRoot: Record<string, unknown> = {
    ...(root["date"] !== undefined ? { date: root["date"] } : {}),
    ...(root["time"] !== undefined ? { time: root["time"] } : {}),
    station: kept,
  };
  return { root: trimmedRoot };
}

function haversineMetersSq(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * 111_320;
  const dLng = (lng2 - lng1) * 111_320 * Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  return dLat * dLat + dLng * dLng;
}

function decimateShape(
  pts: Array<[number, number, number]>,
  stationCoords: Array<[number, number]>,
): Array<[number, number, number]> {
  if (pts.length <= 30) return pts;
  const keepIndices = new Set<number>([0, pts.length - 1]);
  for (let i = 0; i < pts.length; i += 300) {
    keepIndices.add(i);
  }
  // Ensure every station served by this shape keeps its closest snap point within MAX_SHAPE_SNAP_ERROR_M
  for (const [sLat, sLng] of stationCoords) {
    let bestIdx = 0;
    let bestD2 = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d2 = haversineMetersSq(sLat, sLng, pts[i]![0], pts[i]![1]);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }
    keepIndices.add(bestIdx);
  }
  return [...keepIndices].sort((a, b) => a - b).map((idx) => pts[idx]!);
}

function buildFrozenStaticData(full: BartStaticData, ticks: FeedFixtureTick[]): BartStaticData {
  const index = getTransitIndex(full);
  const firstClock = toServiceClock(new Date(ticks[0]!.receivedAtMs));
  const lastClock = toServiceClock(new Date(ticks[ticks.length - 1]!.receivedAtMs));
  const serviceDate = firstClock.serviceDate;

  const windowStartSec = firstClock.timeSec - 60;
  const windowEndSec = Math.max(firstClock.timeSec, lastClock.timeSec) + 900;

  // Collect all tripIds present in any of the ticks' GTFS-RT TripUpdates payloads
  const feedTripIds = new Set<string>();
  for (const tick of ticks) {
    const feed = transit_realtime.FeedMessage.decode(Buffer.from(tick.tripUpdatesBase64, "base64"));
    for (const entity of feed.entity) {
      const id = entity.tripUpdate?.trip?.tripId;
      if (id) feedTripIds.add(id);
    }
  }

  // Active service IDs on serviceDate
  const activeServices = new Set(
    Object.entries(full.timetable.services)
      .filter(([, cal]) => isServiceActiveOnDate(cal, serviceDate))
      .map(([id]) => id),
  );

  // Longest trip per (lineId, directionId) so getLineStationOrder retains full corridor coverage
  const longestByLineDir = new Map<string, Trip>();
  for (const trip of full.timetable.trips) {
    const route = index.routeById.get(trip.routeId);
    if (!route) continue;
    const key = `${route.lineId}:${trip.directionId}`;
    const existing = longestByLineDir.get(key);
    const isTripActive = activeServices.has(trip.serviceId);
    const isExistingActive = existing ? activeServices.has(existing.serviceId) : false;
    if (
      !existing ||
      (isTripActive && !isExistingActive) ||
      (isTripActive === isExistingActive && trip.stopTimes.length > existing.stopTimes.length)
    ) {
      longestByLineDir.set(key, trip);
    }
  }
  const longestTripIds = new Set([...longestByLineDir.values()].map((t) => t.id));

  const keptTripsRaw: Trip[] = [];
  for (const trip of full.timetable.trips) {
    const inFeed = feedTripIds.has(trip.id);
    const isLongest = longestTripIds.has(trip.id);
    const firstSec = trip.stopTimes[0]?.[2] ?? trip.stopTimes[0]?.[1] ?? 0;
    const lastSec = trip.stopTimes.at(-1)?.[1] ?? trip.stopTimes.at(-1)?.[2] ?? 0;
    const activeInWindow =
      activeServices.has(trip.serviceId) && lastSec >= windowStartSec && firstSec <= windowEndSec;

    if (inFeed || isLongest || activeInWindow) {
      keptTripsRaw.push(trip);
    }
  }

  // Re-index timetable.platforms to only platforms used by kept trips
  const oldToNewPlatIdx = new Map<number, number>();
  const keptPlatforms: string[] = [];
  const remapPlat = (oldIdx: number): number => {
    const existing = oldToNewPlatIdx.get(oldIdx);
    if (existing !== undefined) return existing;
    const stopId = full.timetable.platforms[oldIdx];
    if (!stopId) {
      throw new Error(`Missing platform index ${oldIdx}`);
    }
    const nextIdx = keptPlatforms.length;
    keptPlatforms.push(stopId);
    oldToNewPlatIdx.set(oldIdx, nextIdx);
    return nextIdx;
  };

  const keptTrips: Trip[] = keptTripsRaw.map((trip) => ({
    ...trip,
    stopTimes: trip.stopTimes.map(([pIdx, arr, dep]) => [remapPlat(pIdx), arr, dep]),
  }));

  const keptServiceIds = new Set<string>(activeServices);
  for (const trip of keptTrips) {
    keptServiceIds.add(trip.serviceId);
  }
  const keptServices: Timetable["services"] = {};
  for (const [id, cal] of Object.entries(full.timetable.services)) {
    if (keptServiceIds.has(id)) {
      keptServices[id] = cal;
    }
  }

  // Trim station entrances (not used by bart-math or backend) while keeping all 50 stations
  const stations: Station[] = full.stations.map((stn) => ({
    ...stn,
    entrances: [],
  }));

  const keptStopIdSet = new Set<string>(keptPlatforms);
  for (const stn of stations) {
    keptStopIdSet.add(stn.id);
  }

  const transfers = full.transfers.filter(
    (tr) => keptStopIdSet.has(tr.fromStopId) && keptStopIdSet.has(tr.toStopId),
  );

  // Deduplicate fares to clipper category across all 50 stations so any planSync route resolves
  const clipperCategory = full.fares.categories.find((c) => c.key === "clipper") ?? {
    key: "clipper",
    description: "Adult Clipper",
  };
  const priceToFareId = new Map<number, string>();
  const compactFares: Record<string, Record<string, number>> = {};
  const compactOd: Record<StationId, Record<StationId, string>> = {};

  for (const orig of Object.keys(full.fares.od)) {
    const row = full.fares.od[orig]!;
    const outRow: Record<string, string> = {};
    for (const dest of Object.keys(row)) {
      const origFareId = row[dest]!;
      const price = full.fares.fares[origFareId]?.[clipperCategory.key];
      if (price === undefined) continue;
      let compactId = priceToFareId.get(price);
      if (!compactId) {
        compactId = `f${price}`;
        priceToFareId.set(price, compactId);
        compactFares[compactId] = { [clipperCategory.key]: price };
      }
      outRow[dest] = compactId;
    }
    if (Object.keys(outRow).length > 0) {
      compactOd[orig] = outRow;
    }
  }

  const fares: FareTable = {
    currency: full.fares.currency,
    categories: [clipperCategory],
    fares: compactFares,
    od: compactOd,
  };

  // Keep and decimate one fallback shape per route (from longest trips / routeFallbackShapeId)
  const keptShapeIds = new Set<string>();
  const shapeStations = new Map<string, Set<StationId>>();
  const addShapeStation = (shapeId: string, stationId: StationId) => {
    let set = shapeStations.get(shapeId);
    if (!set) {
      set = new Set();
      shapeStations.set(shapeId, set);
    }
    set.add(stationId);
  };
  for (const routeId of index.routeById.keys()) {
    const sid = index.routeFallbackShapeId.get(routeId);
    if (sid && full.shapes[sid]) {
      keptShapeIds.add(sid);
    }
  }
  for (const trip of keptTripsRaw) {
    const sid = index.routeFallbackShapeId.get(trip.routeId) ?? trip.shapeId;
    if (sid && full.shapes[sid] && keptShapeIds.has(sid)) {
      for (const [pIdx] of trip.stopTimes) {
        const stnId = index.platformByIndex[pIdx]?.stationId;
        if (stnId) addShapeStation(sid, stnId);
      }
    }
  }

  const shapes: Shapes = {};
  for (const sid of keptShapeIds) {
    const pts = full.shapes[sid];
    if (!pts) continue;
    const coords = [...(shapeStations.get(sid) ?? [])]
      .map((id) => index.stationById.get(id))
      .filter((s): s is Station => Boolean(s))
      .map((s): [number, number] => [s.lat, s.lng]);
    shapes[sid] = decimateShape(pts, coords);
  }

  return {
    stations,
    lines: full.lines,
    timetable: {
      platforms: keptPlatforms,
      services: keptServices,
      trips: keptTrips,
    },
    fares,
    shapes,
    transfers,
  };
}

export async function extractScenario(
  fullStatic: BartStaticData,
  args: ExtractScenarioArgs,
): Promise<{ ticksBytes: number; staticBytes: number; totalBytes: number }> {
  const tuRecords = await readNdjsonRange(
    path.join(args.logDir, `${args.date}-tripUpdates.ndjson`),
    args.startIndex,
    args.tickCount,
    args.stride ?? 1,
  );
  const targetsMs = tuRecords.map((r) => r.receivedAtMs);
  const etdRecords = await findNearestRecords(
    path.join(args.logDir, `${args.date}-etd.ndjson`),
    targetsMs,
  );
  const alertRecords = await readAllSmallNdjson(
    path.join(args.logDir, `${args.date}-alerts.ndjson`),
  );
  const elevRecords = await readAllSmallNdjson(
    path.join(args.logDir, `${args.date}-elevators.ndjson`),
  );

  const ticks: FeedFixtureTick[] = tuRecords.map((tu, idx) => {
    const etdRec = etdRecords[idx]!;
    const alertRec = findLatestBeforeOrNearest(alertRecords, tu.receivedAtMs);
    const elevRec = findLatestBeforeOrNearest(elevRecords, tu.receivedAtMs);

    return {
      receivedAtMs: tu.receivedAtMs,
      tripUpdatesBase64: tu.payload,
      etd: {
        receivedAtMs: etdRec.receivedAtMs,
        payload: trimEtdPayload(JSON.parse(etdRec.payload) as unknown, args.etdStations),
      },
      alerts: {
        receivedAtMs: alertRec.receivedAtMs,
        base64: alertRec.payload,
      },
      elevators: {
        receivedAtMs: elevRec.receivedAtMs,
        payload: JSON.parse(elevRec.payload) as unknown,
      },
    };
  });

  const ticksFile: FeedFixtureTicksFile = {
    scenario: args.scenario,
    extractedFrom: {
      date: args.date,
      startIndex: args.startIndex,
    },
    ticks,
  };
  const staticSubset = buildFrozenStaticData(fullStatic, ticks);

  const scenarioDir = path.join(args.outDir, args.scenario);
  await mkdir(scenarioDir, { recursive: true });
  const ticksJson = JSON.stringify(ticksFile);
  const staticJson = JSON.stringify(staticSubset);
  await writeFile(path.join(scenarioDir, "ticks.json"), `${ticksJson}\n`, "utf8");
  await writeFile(path.join(scenarioDir, "static.json"), `${staticJson}\n`, "utf8");

  return {
    ticksBytes: Buffer.byteLength(ticksJson, "utf8"),
    staticBytes: Buffer.byteLength(staticJson, "utf8"),
    totalBytes: Buffer.byteLength(ticksJson, "utf8") + Buffer.byteLength(staticJson, "utf8"),
  };
}

function parseCliArgs(argv: string[]): {
  presetAll: boolean;
  scenario?: string;
  date?: string;
  startIndex?: number;
  tickCount: number;
  stride: number;
  logDir?: string;
  outDir?: string;
  etdStations: Set<string>;
} {
  let presetAll = false;
  let scenario: string | undefined;
  let date: string | undefined;
  let startIndex: number | undefined;
  let tickCount = 3;
  let stride = 1;
  let logDir: string | undefined;
  let outDir: string | undefined;
  const etdStations = new Set<string>(DEFAULT_ETD_STATIONS);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case "--all":
        presetAll = true;
        break;
      case "--scenario":
        scenario = next;
        i++;
        break;
      case "--date":
        date = next;
        i++;
        break;
      case "--start-index":
        startIndex = Number.parseInt(next ?? "", 10);
        i++;
        break;
      case "--ticks":
        tickCount = Number.parseInt(next ?? "3", 10);
        i++;
        break;
      case "--stride":
        stride = Math.max(1, Number.parseInt(next ?? "1", 10) || 1);
        i++;
        break;
      case "--log-dir":
        logDir = next;
        i++;
        break;
      case "--out-dir":
        outDir = next;
        i++;
        break;
      case "--etd-stations":
        etdStations.clear();
        for (const s of (next ?? "").split(",")) {
          const clean = s.trim().toUpperCase();
          if (clean) etdStations.add(clean);
        }
        i++;
        break;
      default:
        break;
    }
  }
  return { presetAll, scenario, date, startIndex, tickCount, stride, logDir, outDir, etdStations };
}

async function main(): Promise<void> {
  const root = repoRoot();
  const parsed = parseCliArgs(process.argv.slice(2));
  const logDir = parsed.logDir ?? path.join(root, "apps/backend/logs");
  const outDir = parsed.outDir ?? path.join(root, "apps/backend/src/poller/__fixtures__");
  const fullStatic = await loadFullStaticData(root);

  if (parsed.presetAll) {
    for (const preset of PRESETS) {
      const stats = await extractScenario(fullStatic, {
        ...preset,
        tickCount: parsed.tickCount,
        logDir,
        outDir,
        etdStations: parsed.etdStations,
      });
      console.log(
        `Extracted ${preset.scenario}: ticks=${stats.ticksBytes}B static=${stats.staticBytes}B total=${stats.totalBytes}B`,
      );
    }
    return;
  }

  if (!parsed.scenario || !parsed.date || !Number.isFinite(parsed.startIndex)) {
    throw new Error(
      "Usage: tsx scripts/extract-feed-fixture.ts --all | --scenario <name> --date <YYYY-MM-DD> --start-index <n> [--ticks 3]",
    );
  }

  const stats = await extractScenario(fullStatic, {
    scenario: parsed.scenario,
    date: parsed.date,
    startIndex: parsed.startIndex!,
    tickCount: parsed.tickCount,
    stride: parsed.stride,
    logDir,
    outDir,
    etdStations: parsed.etdStations,
  });
  console.log(
    `Extracted ${parsed.scenario}: ticks=${stats.ticksBytes}B static=${stats.staticBytes}B total=${stats.totalBytes}B`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
