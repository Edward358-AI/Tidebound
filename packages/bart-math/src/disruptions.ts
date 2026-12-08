import type { StationId, Trip } from "@tidebound/bart-data";

import { matchDisruptionAlerts } from "./disruption-alerts";
import { getTransitIndex, resolveTripSchedule, type ResolvedTrip, type TransitIndex } from "./index-data";
import { getLineStationOrder } from "./line-order";
import type { TrainPosition } from "./positions";
import { isServiceActiveOnDate, toServiceClock } from "./time";
import type { BartStaticData, RealtimeOverlay, ServiceClock } from "./types";
import { resolveUnscheduledTrips } from "./unscheduled";

/** A stretch of one line that is closed or running late (docs/DISRUPTIONS.md §4.2). */
export interface Disruption {
  /** Stable while the disruption lasts, even as a delay moves along the line. */
  id: string;
  kind: "no-service" | "delayed";
  cause: "schedule" | "canceled" | "late-trains" | "held-train";
  lineId: string;
  /** null when both directions are affected. */
  directionId: 0 | 1 | null;
  /** In travel order (for both directions, in direction 0's order). At least 2. */
  stationIds: StationId[];
  /** "delayed": the median delay of the late trains in the stretch. */
  delaySec?: number;
  /** "no-service" from the schedule: when trains return today, in service-day seconds. */
  untilSec?: number;
  /** A bus line serves these stations today. */
  busBridge?: boolean;
  /** Matched alerts (§4.6). May be empty. */
  alertIds: string[];
  /** When it was first seen. Carried over from `previous` while it lasts. */
  sinceMs: number;
}

export interface DisruptionAlertText {
  id: string;
  header: string;
  description: string;
  /** Elevator alerts never attach to stretches. */
  source?: string;
}

export interface TrainDelaySample {
  atMs: number;
  delaySec: number;
  previousStationId: StationId;
  nextStationId: StationId;
  /** Predicted arrival at `nextStationId` in Unix epoch ms (set when `IN_TRANSIT`). */
  predictedArrivalMs?: number;
}

export interface HeldTrainInfo {
  nextStationId: StationId;
  heldSec: number;
  heldSinceMs: number;
}

export interface DeriveDisruptionsParams {
  now: Date;
  /** The trains the watcher derived for this update (`deriveTrainPositions`). */
  trains: readonly TrainPosition[];
  /** False when the trip-updates feed is stale. Live rules then don't run. */
  liveFresh: boolean;
  alerts?: readonly DisruptionAlertText[];
  /** The last result, for steadiness and `sinceMs`. */
  previous?: readonly Disruption[];
  /** Recent samples per trip, oldest first, for held trains. */
  delayHistory?: ReadonlyMap<string, readonly TrainDelaySample[]>;
}

export const DISRUPTION_THRESHOLDS = {
  /** Every train in a run must be this late to start a delayed mark… */
  startDelaySec: 300,
  /** …and this late to keep one that already exists. */
  keepDelaySec: 180,
  minLateTrains: 2,
  /** Held: ETA at `nextStationId` slipped this many seconds without advancing. */
  heldSlipSec: 240,
  /** Held: minimum elapsed time at the same `nextStationId` to reject 1-poll feed spikes. */
  heldMinElapsedMs: 180_000,
  /** Held: sliding window over which ETA creep is evaluated (15 min). */
  heldWindowMs: 900_000,
  /** Trains at least this late get a "+N" badge on the map. */
  badgeDelaySec: 180,
  /** Delays outside [min, max] are feed noise. */
  minDelaySec: -600,
  maxDelaySec: 10_800,
  scheduleLookbackSec: 1800,
  scheduleLookaheadSec: 3600,
  /** Canceled closures look at trips due within ± this window. */
  liveWindowSec: 1800,
  minCanceledTrips: 2,
  /** Missing-corridor-flow: require >=40% of active realtime rail trips present before treating absences as outages. */
  minNetworkCoverageRatio: 0.4,
  /** Missing-corridor-flow: include scheduled trips whose origin departure is within this many seconds ahead. */
  missingFlowOriginGraceSec: 300,
  /** Missing-corridor-flow: ignore scheduled trips within this many seconds of terminating (RT often drops last hop). */
  missingFlowTerminalBufferSec: 120,
  /** Watcher: the trip-updates feed counts as fresh up to this age. */
  feedFreshMs: 30_000,
  /** Watcher: live marks outlast a stale feed by this long. */
  liveGraceMs: 120_000,
  /** Watcher: delay history kept per trip (15 min sliding window). */
  historyMs: 900_000,
  /** Watcher: a live mark is dropped after missing from this many updates in a row. */
  missingUpdatesToDrop: 2,
} as const;

const T = DISRUPTION_THRESHOLDS;

/** A disruption before it has an id, start time, and alerts. */
interface Mark {
  kind: Disruption["kind"];
  cause: Disruption["cause"];
  lineId: string;
  directionId: 0 | 1 | null;
  stationIds: StationId[];
  untilSec?: number;
  busBridge?: boolean;
  /** Delayed only: each late train's delay, by trip. */
  delays?: Map<string, number>;
}

/** Whether a delay is believable; anything else is feed noise. */
export function isPlausibleDelay(delaySec: number): boolean {
  return delaySec >= T.minDelaySec && delaySec <= T.maxDelaySec;
}

/**
 * Snapshot one train's current stop/ETA state for the held-train sliding window.
 * `predictedArrivalMs` is only recorded while `IN_TRANSIT`; `AT_STATION` uses `etaNextSec === 0`
 * and would otherwise treat normal 4–9 min scheduled station layovers as ETA creep.
 */
export function toTrainDelaySample(train: TrainPosition, atMs: number): TrainDelaySample {
  return {
    atMs,
    delaySec: train.delaySec,
    previousStationId: train.previousStationId,
    nextStationId: train.nextStationId,
    ...(train.status === "IN_TRANSIT"
      ? {
          predictedArrivalMs:
            Math.floor(atMs / 1000) * 1000 + Math.round(train.etaNextSec) * 1000,
        }
      : {}),
  };
}

/**
 * Detect live-tracked trains whose predicted arrival at `nextStationId` slipped by at least
 * `heldSlipSec` (4 min) across at least `heldMinElapsedMs` (3 min) inside the 15-min sliding
 * window without advancing to the next station.
 */
export function deriveHeldTrains(
  trains: readonly TrainPosition[],
  delayHistory: ReadonlyMap<string, readonly TrainDelaySample[]> | undefined,
  nowMs: number,
): Map<string, HeldTrainInfo> {
  const out = new Map<string, HeldTrainInfo>();
  if (!delayHistory || delayHistory.size === 0) return out;

  for (const train of trains) {
    if (!train.realtime || !isPlausibleDelay(train.delaySec) || train.delaySec < T.keepDelaySec) {
      continue;
    }
    const raw = delayHistory.get(train.tripId);
    if (!raw || raw.length === 0) continue;

    const windowStart = nowMs - T.heldWindowMs;
    const windowSamples = raw.filter(
      (s) => s.atMs >= windowStart && s.atMs <= nowMs && isPlausibleDelay(s.delaySec),
    );
    if (windowSamples.length === 0) continue;

    const suffix: TrainDelaySample[] = [];
    let crossedStationFlip = false;
    for (let i = windowSamples.length - 1; i >= 0; i--) {
      const s = windowSamples[i]!;
      if (!crossedStationFlip && s.nextStationId === train.nextStationId) {
        if (train.status === "AT_STATION" && s.predictedArrivalMs !== undefined) break;
        suffix.push(s);
        continue;
      }
      if (
        train.status === "IN_TRANSIT" &&
        s.predictedArrivalMs === undefined &&
        s.previousStationId === train.previousStationId &&
        s.nextStationId === train.previousStationId
      ) {
        crossedStationFlip = true;
        suffix.push(s);
        continue;
      }
      break;
    }
    if (suffix.length === 0) continue;
    suffix.reverse();

    const stay =
      suffix.at(-1)!.atMs < nowMs ? [...suffix, toTrainDelaySample(train, nowMs)] : suffix;
    if (stay.length < 2) continue;

    const latest = stay.at(-1)!;
    const etaSamples = stay.filter((s) => s.predictedArrivalMs !== undefined);
    const hasAtStation = stay.some((s) => s.predictedArrivalMs === undefined);
    const useEta = !hasAtStation && latest.predictedArrivalMs !== undefined && etaSamples.length >= 2;
    const candidates = useEta ? etaSamples : stay;

    let base = candidates[0]!;
    for (let i = 1; i < candidates.length; i++) {
      const s = candidates[i]!;
      const sVal = useEta ? s.predictedArrivalMs! : s.delaySec;
      const baseVal = useEta ? base.predictedArrivalMs! : base.delaySec;
      if (sVal <= baseVal) {
        base = s;
      }
    }

    const slipSec = useEta
      ? Math.round((latest.predictedArrivalMs! - base.predictedArrivalMs!) / 1000)
      : Math.round(latest.delaySec - base.delaySec);
    const elapsedMs = latest.atMs - base.atMs;

    if (elapsedMs >= T.heldMinElapsedMs && slipSec >= T.heldSlipSec && slipSec <= T.maxDelaySec) {
      out.set(train.tripId, {
        nextStationId: train.nextStationId,
        heldSec: slipSec,
        heldSinceMs: base.atMs,
      });
    }
  }

  return out;
}

/** Attach `heldSec` / `heldSinceMs` to one train if it is currently held at `nextStationId`. */
export function annotateHeldTrain(
  train: TrainPosition,
  heldByTrip: ReadonlyMap<string, HeldTrainInfo> | undefined,
): TrainPosition {
  if (!heldByTrip || !train.realtime) return train;
  const info = heldByTrip.get(train.tripId);
  if (!info || info.nextStationId !== train.nextStationId) return train;
  return {
    ...train,
    ...(info.heldSec >= T.heldSlipSec ? { speedMps: 0 } : {}),
    heldSec: info.heldSec,
    heldSinceMs: info.heldSinceMs,
  };
}

/** Attach `heldSec` / `heldSinceMs` to all trains currently held at their `nextStationId`. */
export function annotateHeldTrains(
  trains: readonly TrainPosition[],
  heldByTrip: ReadonlyMap<string, HeldTrainInfo> | undefined,
): TrainPosition[] {
  if (!heldByTrip || heldByTrip.size === 0) return [...trains];
  return trains.map((train) => annotateHeldTrain(train, heldByTrip));
}

export function deriveDisruptions(
  staticData: BartStaticData,
  overlay: RealtimeOverlay,
  params: DeriveDisruptionsParams,
): Disruption[] {
  const index = getTransitIndex(staticData);
  const clock = toServiceClock(params.now);
  const lines = new LineGeometry(staticData);

  const marks = scheduleClosures(index, lines, clock);
  if (params.liveFresh) {
    marks.push(...canceledClosures(index, lines, overlay, clock, marks));
    const closures = [...marks];
    for (const delayed of delayedStretches(index, lines, params)) {
      // A closure wins over a delay on the same stations.
      if (!closures.some((c) => overlaps(c, delayed))) marks.push(delayed);
    }
  }

  const disruptions = assignIds(marks, params.previous ?? [], params.now.getTime());
  return matchDisruptionAlerts(staticData, disruptions, params.alerts ?? []).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}

/** Station order and positions per line and direction, for one call. */
class LineGeometry {
  private readonly positions = new Map<string, Map<StationId, number>>();
  constructor(private readonly data: BartStaticData) {}

  order(lineId: string, directionId: 0 | 1): StationId[] {
    return getLineStationOrder(this.data, lineId, directionId);
  }

  pos(lineId: string, directionId: 0 | 1, stationId: StationId): number | undefined {
    const key = `${lineId}:${directionId}`;
    let map = this.positions.get(key);
    if (!map) {
      map = new Map(this.order(lineId, directionId).map((s, i) => [s, i]));
      this.positions.set(key, map);
    }
    return map.get(stationId);
  }

  /** Segment indexes (segment i joins station i and i+1) that a hop a → b covers. */
  segments(lineId: string, directionId: 0 | 1, a: StationId, b: StationId): number[] {
    const ia = this.pos(lineId, directionId, a);
    const ib = this.pos(lineId, directionId, b);
    if (ia === undefined || ib === undefined || ia >= ib) return [];
    return Array.from({ length: ib - ia }, (_, k) => ia + k);
  }

  /** Both directions' stretch, in direction 0's order. */
  bothWays(lineId: string, stations: readonly StationId[]): StationId[] {
    const order = this.order(lineId, 0);
    const idx = stations
      .map((s) => this.pos(lineId, 0, s))
      .filter((i): i is number => i !== undefined);
    if (idx.length < 2) return [...stations];
    return order.slice(Math.min(...idx), Math.max(...idx) + 1);
  }
}

// ---------------------------------------------------------------- closures from the schedule

function scheduleClosures(index: TransitIndex, lines: LineGeometry, clock: ServiceClock): Mark[] {
  const { serviceDate, timeSec } = clock;
  const services = Object.entries(index.data.timetable.services);
  // Holiday check: a weekly service added to this date means another day's timetable runs.
  if (services.some(([, s]) => s.added.includes(serviceDate) && s.days.includes(1))) return [];
  const removed = new Set(
    services.filter(([, s]) => s.removed.includes(serviceDate)).map(([id]) => id),
  );
  if (removed.size === 0) return [];
  const running = new Set(
    services.filter(([, s]) => isServiceActiveOnDate(s, serviceDate)).map(([id]) => id),
  );

  const byLine = new Map<string, { removed: Trip[]; running: Trip[] }>();
  const busTrips: Trip[] = [];
  for (const trip of index.data.timetable.trips) {
    const route = index.routeById.get(trip.routeId);
    if (!route) continue;
    if (route.kind === "bus") {
      if (running.has(trip.serviceId)) busTrips.push(trip);
      continue;
    }
    const isRemoved = removed.has(trip.serviceId);
    if (!isRemoved && !running.has(trip.serviceId)) continue;
    let bucket = byLine.get(route.lineId);
    if (!bucket) byLine.set(route.lineId, (bucket = { removed: [], running: [] }));
    (isRemoved ? bucket.removed : bucket.running).push(trip);
  }
  const busStops = busTrips.map((trip) => new Set(tripStations(index, trip)));
  const busBridge = (stations: readonly StationId[]) =>
    busStops.some((stops) => stations.filter((s) => stops.has(s)).length >= 2);

  const marks: Mark[] = [];
  for (const [lineId, { removed: off, running: on }] of byLine) {
    if (off.length === 0) continue;

    if (on.length === 0) {
      // Whole line off: from 30 minutes before the usual first trip until the usual last one ends.
      const first = Math.min(...off.map((t) => t.stopTimes[0]?.[2] ?? Infinity));
      const last = Math.max(...off.map((t) => t.stopTimes.at(-1)?.[1] ?? -Infinity));
      if (timeSec < first - T.scheduleLookbackSec || timeSec > last) continue;
      const stationIds = lines.order(lineId, 0).length
        ? lines.order(lineId, 0)
        : [...lines.order(lineId, 1)].reverse();
      if (stationIds.length < 2) continue;
      marks.push({
        kind: "no-service",
        cause: "schedule",
        lineId,
        directionId: null,
        stationIds: [...stationIds],
        ...(busBridge(stationIds) ? { busBridge: true } : {}),
      });
      continue;
    }

    // Part of a line off: hops the usual timetable runs in the window and today's doesn't.
    const from = timeSec - T.scheduleLookbackSec;
    const to = timeSec + T.scheduleLookaheadSec;
    const directional: Mark[] = [];
    for (const dir of [0, 1] as const) {
      const usual = hopSegments(index, lines, lineId, dir, off, from, to);
      const today = hopSegments(index, lines, lineId, dir, on, from, to);
      const closed = [...usual.keys()].filter((seg) => !today.has(seg));
      for (const [lo, hi] of runsOf(closed)) {
        const stationIds = lines.order(lineId, dir).slice(lo, hi + 2);
        // When trains return: the first crossing of the stretch after now.
        let untilSec = Infinity;
        for (const [seg, times] of hopSegments(
          index,
          lines,
          lineId,
          dir,
          on,
          timeSec + 1,
          Infinity,
        )) {
          if (seg >= lo && seg <= hi) untilSec = Math.min(untilSec, ...times);
        }
        directional.push({
          kind: "no-service",
          cause: "schedule",
          lineId,
          directionId: dir,
          stationIds,
          ...(Number.isFinite(untilSec) ? { untilSec } : {}),
          ...(busBridge(stationIds) ? { busBridge: true } : {}),
        });
      }
    }
    marks.push(...mergeIdenticalDirections(lines, directional));
  }
  return marks;
}

/** Segment → departure times of the hops `trips` run over it within [from, to]. */
function hopSegments(
  index: TransitIndex,
  lines: LineGeometry,
  lineId: string,
  directionId: 0 | 1,
  trips: readonly Trip[],
  from: number,
  to: number,
): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const trip of trips) {
    if ((index.routeById.get(trip.routeId)?.directionId ?? trip.directionId) !== directionId)
      continue;
    const stations = tripStations(index, trip);
    for (let k = 0; k + 1 < trip.stopTimes.length; k++) {
      const dep = trip.stopTimes[k]![2];
      if (dep < from || dep > to) continue;
      for (const seg of lines.segments(lineId, directionId, stations[k]!, stations[k + 1]!)) {
        const times = out.get(seg);
        if (times) times.push(dep);
        else out.set(seg, [dep]);
      }
    }
  }
  return out;
}

function tripStations(index: TransitIndex, trip: Trip): StationId[] {
  return trip.stopTimes.map(([p]) => index.platformByIndex[p]?.stationId ?? "");
}

/** Maximal runs of consecutive segment indexes, as [first, last]. */
function runsOf(segments: readonly number[]): [number, number][] {
  const sorted = [...new Set(segments)].sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const seg of sorted) {
    const last = runs.at(-1);
    if (last && seg === last[1] + 1) last[1] = seg;
    else runs.push([seg, seg]);
  }
  return runs;
}

/** Closures in both directions over exactly the same stations become one. */
function mergeIdenticalDirections(lines: LineGeometry, marks: Mark[]): Mark[] {
  const out: Mark[] = [];
  const used = new Set<Mark>();
  for (const a of marks) {
    if (used.has(a) || a.directionId !== 1) continue;
    const key = [...a.stationIds].sort().join();
    const b = marks.find(
      (m) => !used.has(m) && m.directionId === 0 && [...m.stationIds].sort().join() === key,
    );
    if (!b) continue;
    used.add(a).add(b);
    const both: Mark = {
      kind: b.kind,
      cause: b.cause,
      lineId: b.lineId,
      directionId: null,
      stationIds: lines.bothWays(b.lineId, b.stationIds),
    };
    // Trains are back once both directions are; unknown if either isn't.
    if (a.untilSec !== undefined && b.untilSec !== undefined) {
      both.untilSec = Math.max(a.untilSec, b.untilSec);
    }
    if (a.busBridge || b.busBridge) both.busBridge = true;
    out.push(both);
  }
  for (const m of marks) if (!used.has(m)) out.push(m);
  return out;
}

// ---------------------------------------------------------------- closures from the live feed

function isMatchingOverlayTrip(
  overlay: RealtimeOverlay,
  tripId: string,
  serviceDate: string,
): boolean {
  const tu = overlay.trips[tripId];
  return Boolean(tu && (tu.serviceDate === undefined || tu.serviceDate === serviceDate));
}

function canceledClosures(
  index: TransitIndex,
  lines: LineGeometry,
  overlay: RealtimeOverlay,
  clock: ServiceClock,
  scheduled: readonly Mark[],
): Mark[] {
  const updates = Object.values(overlay.trips);
  const hasExplicitCancellations = updates.some(
    (u) => u.canceled || u.stopTimeUpdates?.some((s) => s.skipped),
  );

  const { serviceDate, timeSec } = clock;
  const from = timeSec - T.liveWindowSec;
  const to = timeSec + T.liveWindowSec;
  const unmatched = new Set(overlay.unmatchedStopIds);
  const running = new Set(
    Object.entries(index.data.timetable.services)
      .filter(([, s]) => isServiceActiveOnDate(s, serviceDate))
      .map(([id]) => id),
  );

  // Measure network-wide live coverage across currently active scheduled rail trips so sparse
  // overlays never misinterpret missing feed entries as outages while genuine silent drops trigger.
  let activeSched = 0;
  let activeLive = 0;
  const railTrips: Array<{ trip: Trip; lineId: string; dir: 0 | 1; alreadyActive: boolean }> = [];
  for (const trip of index.data.timetable.trips) {
    if (!running.has(trip.serviceId)) continue;
    const route = index.routeById.get(trip.routeId);
    if (!route || route.kind !== "rail" || !route.realtime || trip.stopTimes.length < 2) continue;

    const firstDep = trip.stopTimes[0]![2];
    const lastArr = trip.stopTimes[trip.stopTimes.length - 1]![1];
    const alreadyActive =
      firstDep <= timeSec + T.missingFlowOriginGraceSec &&
      lastArr > timeSec + T.missingFlowTerminalBufferSec;

    if (alreadyActive) {
      const allUnmatched = trip.stopTimes.every(([pi]) => {
        const stopId = index.platformByIndex[pi]?.stopId;
        return stopId !== undefined && unmatched.has(stopId);
      });
      if (!allUnmatched) {
        activeSched += 1;
        if (isMatchingOverlayTrip(overlay, trip.id, serviceDate)) {
          activeLive += 1;
        }
      }
    }

    railTrips.push({ trip, lineId: route.lineId, dir: route.directionId, alreadyActive });
  }

  const broadLiveCoverage =
    activeSched >= T.minCanceledTrips &&
    activeLive >= T.minCanceledTrips &&
    activeLive / activeSched >= T.minNetworkCoverageRatio;

  if (!hasExplicitCancellations && !broadLiveCoverage) return [];

  // `${lineId}:${dir}` → segment → [trips due, trips that ran it]
  const counts = new Map<string, Map<number, [number, number]>>();
  const recordHop = (
    key: string,
    lineId: string,
    dir: 0 | 1,
    fromStn: StationId,
    toStn: StationId,
    ran: boolean,
    creditOnlyIfDue = false,
  ) => {
    let segs = counts.get(key);
    for (const seg of lines.segments(lineId, dir, fromStn, toStn)) {
      if (creditOnlyIfDue) {
        const c = segs?.get(seg);
        if (c && ran) c[1] += 1;
        continue;
      }
      if (!segs) counts.set(key, (segs = new Map()));
      const c = segs.get(seg) ?? [0, 0];
      c[0] += 1;
      if (ran) c[1] += 1;
      segs.set(seg, c);
    }
  };

  const liveResolved: ResolvedTrip[] = [];
  for (const { trip, lineId, dir, alreadyActive } of railTrips) {
    const stations = tripStations(index, trip);
    const key = `${lineId}:${dir}`;
    const hasUpdate = isMatchingOverlayTrip(overlay, trip.id, serviceDate);
    if (broadLiveCoverage && !hasUpdate && !alreadyActive) continue;
    let resolved: ResolvedTrip | undefined;
    if (hasUpdate) {
      resolved = resolveTripSchedule(trip, index, overlay, serviceDate);
      if (!resolved.canceled) liveResolved.push(resolved);
    }
    for (let k = 0; k + 1 < trip.stopTimes.length; k++) {
      const dep = trip.stopTimes[k]![2];
      if (dep < from || dep > to) continue;
      const platA = index.platformByIndex[trip.stopTimes[k]![0]]?.stopId;
      const platB = index.platformByIndex[trip.stopTimes[k + 1]![0]]?.stopId;
      if ((platA && unmatched.has(platA)) || (platB && unmatched.has(platB))) continue;
      const ran = resolved
        ? !resolved.canceled && !resolved.stops[k]?.skipped && !resolved.stops[k + 1]?.skipped
        : !broadLiveCoverage;
      recordHop(key, lineId, dir, stations[k]!, stations[k + 1]!, ran);
    }
  }

  // Credit live hops of heavily delayed static trips and unscheduled ADDED shuttles whose live
  // departure enters the window, so reroutes/delays covering a corridor never trigger false closures.
  if (broadLiveCoverage) {
    for (const rt of liveResolved) {
      const key = `${rt.route.lineId}:${rt.route.directionId}`;
      for (let k = 0; k + 1 < rt.stops.length; k++) {
        const sA = rt.stops[k]!;
        const sB = rt.stops[k + 1]!;
        if (sA.skipped || sB.skipped || sA.departureSec < from || sA.departureSec > to) continue;
        if (unmatched.has(sA.platformStopId) || unmatched.has(sB.platformStopId)) continue;
        recordHop(key, rt.route.lineId, rt.route.directionId, sA.stationId, sB.stationId, true, true);
      }
    }

    // ADDED shuttles omit routeId and may serve shared corridors (e.g. EMBR->DALY across lines);
    // credit their forward hops on every realtime rail line/direction matching that station order.
    const railRoutes = index.data.lines.filter((l) => l.kind === "rail" && l.realtime);
    for (const rt of resolveUnscheduledTrips(index, overlay, clock)) {
      const nonSkipped = rt.stops.filter((s) => !s.skipped);
      for (const line of railRoutes) {
        for (const dir of [0, 1] as const) {
          let prevIdx: number | undefined;
          let backward = false;
          for (const s of nonSkipped) {
            const p = lines.pos(line.id, dir, s.stationId);
            if (p === undefined) continue;
            if (prevIdx !== undefined && p < prevIdx) {
              backward = true;
              break;
            }
            prevIdx = p;
          }
          if (backward) continue;
          const key = `${line.id}:${dir}`;
          for (let k = 0; k + 1 < rt.stops.length; k++) {
            const sA = rt.stops[k]!;
            const sB = rt.stops[k + 1]!;
            if (sA.skipped || sB.skipped || sA.departureSec < from || sA.departureSec > to) continue;
            if (unmatched.has(sA.platformStopId) || unmatched.has(sB.platformStopId)) continue;
            recordHop(key, line.id, dir, sA.stationId, sB.stationId, true, true);
          }
        }
      }
    }
  }

  const byLine = new Map<string, Mark[]>();
  for (const [key, segs] of counts) {
    const [lineId, dirText] = key.split(":") as [string, string];
    const dir = Number(dirText) as 0 | 1;
    const order = lines.order(lineId, dir);
    const closed = [...segs]
      .filter(([seg, [due, ran]]) => {
        if (due < T.minCanceledTrips || ran > 0) return false;
        // Already marked from the schedule.
        const hop = [order[seg]!, order[seg + 1]!];
        return !scheduled.some(
          (m) =>
            m.lineId === lineId &&
            (m.directionId === null || m.directionId === dir) &&
            hop.every((s) => m.stationIds.includes(s)),
        );
      })
      .map(([seg]) => seg);
    for (const [lo, hi] of runsOf(closed)) {
      const list = byLine.get(lineId) ?? [];
      list.push({
        kind: "no-service",
        cause: "canceled",
        lineId,
        directionId: dir,
        stationIds: order.slice(lo, hi + 2),
      });
      byLine.set(lineId, list);
    }
  }
  return [...byLine.values()].flatMap((marks) => mergeIdenticalDirections(lines, marks));
}

// ---------------------------------------------------------------- delayed stretches

interface Placed {
  train: TrainPosition;
  lo: number;
  hi: number;
  at: number;
}

function delayedStretches(
  index: TransitIndex,
  lines: LineGeometry,
  params: DeriveDisruptionsParams,
): Mark[] {
  const nowMs = params.now.getTime();
  const previous = (params.previous ?? []).filter((d) => d.kind === "delayed");
  const groups = new Map<string, Placed[]>();
  for (const train of params.trains) {
    const line = index.lineById.get(train.lineId);
    if (!train.realtime || !line || line.kind !== "rail" || !line.realtime) continue;
    if (!isPlausibleDelay(train.delaySec)) continue;
    const dir = train.directionId;
    const prev = lines.pos(train.lineId, dir, train.previousStationId);
    const next = lines.pos(train.lineId, dir, train.nextStationId);
    if (prev === undefined && next === undefined) continue;
    const a = prev ?? next!;
    const b = next ?? prev!;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = `${train.lineId}:${dir}`;
    const list = groups.get(key) ?? [];
    list.push({ train, lo, hi, at: lo + (hi - lo) * train.progress });
    groups.set(key, list);
  }

  const marks: Mark[] = [];
  // Each mark's first and last station index in its direction's order.
  const range = new Map<Mark, [number, number]>();
  const add = (m: Mark, lo: number, hi: number) => {
    marks.push(m);
    range.set(m, [lo, hi]);
  };
  for (const [key, placed] of groups) {
    const [lineId, dirText] = key.split(":") as [string, string];
    const dir = Number(dirText) as 0 | 1;
    const order = lines.order(lineId, dir);
    placed.sort((a, b) => a.at - b.at);

    // An existing mark is kept at the lower threshold for trains inside it or one station beyond.
    const kept = previous
      .filter((d) => d.lineId === lineId && (d.directionId === null || d.directionId === dir))
      .map((d) => {
        const idx = d.stationIds
          .map((s) => lines.pos(lineId, dir, s))
          .filter((i): i is number => i !== undefined);
        return idx.length ? [Math.min(...idx) - 1, Math.max(...idx) + 1] : null;
      })
      .filter((r): r is number[] => r !== null);
    const isLate = (p: Placed) => {
      const keep = kept.some(([lo, hi]) => p.lo >= lo! && p.hi <= hi!);
      return p.train.delaySec >= (keep ? T.keepDelaySec : T.startDelaySec);
    };

    let run: Placed[] = [];
    const flush = () => {
      if (run.length >= T.minLateTrains) {
        const lo = Math.min(...run.map((p) => p.lo));
        const hi = Math.max(...run.map((p) => p.hi));
        add(...delayedMark(lineId, dir, order, lo, hi, "late-trains", run));
      }
      run = [];
    };
    for (const p of placed) {
      if (isLate(p)) run.push(p);
      else flush();
    }
    flush();

    const heldMap = deriveHeldTrains(
      placed.map((p) => p.train),
      params.delayHistory,
      nowMs,
    );

    // Held trains: ETA slipped 4+ minutes while staying at the same next station.
    for (const p of placed) {
      const heldInfo = heldMap.get(p.train.tripId);
      const preHeldSec =
        typeof p.train.heldSec === "number" &&
        p.train.heldSec >= T.heldSlipSec &&
        isPlausibleDelay(p.train.heldSec)
          ? p.train.heldSec
          : undefined;
      const effectiveHeldSec = heldInfo?.heldSec ?? preHeldSec;
      if (effectiveHeldSec === undefined) continue;

      const reportedDelaySec = Math.max(p.train.delaySec, effectiveHeldSec);
      const inside = marks.find((m) => {
        const [lo, hi] = range.get(m)!;
        return m.lineId === lineId && m.directionId === dir && lo <= p.lo && p.hi <= hi;
      });
      if (inside) {
        inside.cause = "held-train";
        inside.delays!.set(p.train.tripId, reportedDelaySec);
      } else {
        const [mark, lo, hi] = delayedMark(lineId, dir, order, p.lo, p.hi, "held-train", [p]);
        mark.delays!.set(p.train.tripId, reportedDelaySec);
        add(mark, lo, hi);
      }
    }
  }
  return mergeDirections(lines, marks);
}

function delayedMark(
  lineId: string,
  dir: 0 | 1,
  order: readonly StationId[],
  lo: number,
  hi: number,
  cause: Mark["cause"],
  trains: readonly Placed[],
): [Mark, number, number] {
  // At least two stations: a train stopped at a station marks the stretch ahead of it.
  if (hi <= lo) {
    if (lo + 1 < order.length) hi = lo + 1;
    else lo = hi - 1;
  }
  const mark: Mark = {
    kind: "delayed",
    cause,
    lineId,
    directionId: dir,
    stationIds: order.slice(lo, hi + 1),
    delays: new Map(trains.map((p) => [p.train.tripId, p.train.delaySec])),
  };
  return [mark, lo, hi];
}

/** Delays in both directions of a line that share stations become one mark. */
function mergeDirections(lines: LineGeometry, input: readonly Mark[]): Mark[] {
  const marks = [...input];
  for (let merged = true; merged;) {
    merged = false;
    outer: for (let i = 0; i < marks.length; i++) {
      for (let j = i + 1; j < marks.length; j++) {
        const a = marks[i]!;
        const b = marks[j]!;
        const differ =
          a.directionId === null || b.directionId === null || a.directionId !== b.directionId;
        if (a.lineId !== b.lineId || !differ || shared(a, b) < 2) continue;
        marks[i] = {
          ...a,
          cause: a.cause === "held-train" || b.cause === "held-train" ? "held-train" : a.cause,
          directionId: null,
          stationIds: lines.bothWays(a.lineId, [...a.stationIds, ...b.stationIds]),
          delays: new Map([...a.delays!, ...b.delays!]),
        };
        marks.splice(j, 1);
        merged = true;
        break outer;
      }
    }
  }
  return marks;
}

// ---------------------------------------------------------------- ids and start times

function shared(
  a: { stationIds: readonly StationId[] },
  b: { stationIds: readonly StationId[] },
): number {
  return a.stationIds.filter((s) => b.stationIds.includes(s)).length;
}

function sameDirection(a: 0 | 1 | null, b: 0 | 1 | null): boolean {
  return a === null || b === null || a === b;
}

function overlaps(a: Mark, b: Mark): boolean {
  return a.lineId === b.lineId && sameDirection(a.directionId, b.directionId) && shared(a, b) >= 2;
}

function baseId(m: Mark): string {
  const kind = m.kind === "no-service" ? "closed" : "delayed";
  return `${kind}:${m.lineId}:${m.directionId ?? "both"}:${m.stationIds[0]}-${m.stationIds.at(-1)}`;
}

/**
 * A mark that continues one from `previous` (same kind and line, overlapping stations) keeps its
 * id and start time, so a delay moving down the line stays one disruption.
 */
function assignIds(
  marks: readonly Mark[],
  previous: readonly Disruption[],
  nowMs: number,
): Disruption[] {
  const fresh = marks.map(baseId);
  const matched: (Disruption | undefined)[] = marks.map(() => undefined);
  const claimed = new Set<Disruption>();
  const continues = (m: Mark, p: Disruption) =>
    !claimed.has(p) &&
    p.kind === m.kind &&
    p.lineId === m.lineId &&
    sameDirection(p.directionId, m.directionId);

  marks.forEach((m, i) => {
    const p = previous.find((d) => d.id === fresh[i] && continues(m, d));
    if (p) claimed.add((matched[i] = p));
  });
  marks.forEach((m, i) => {
    if (matched[i]) return;
    const p = previous
      .filter((d) => continues(m, d) && shared(d, m) >= 2)
      .sort((a, b) => a.sinceMs - b.sinceMs)[0];
    if (p) claimed.add((matched[i] = p));
  });

  const used = new Set(matched.flatMap((p) => (p ? [p.id] : [])));
  return marks.map((m, i) => {
    let id = matched[i]?.id;
    if (!id) {
      id = fresh[i]!;
      for (let n = 2; used.has(id); n++) id = `${fresh[i]}#${n}`;
      used.add(id);
    }
    const { delays, ...rest } = m;
    const out: Disruption = { ...rest, id, alertIds: [], sinceMs: matched[i]?.sinceMs ?? nowMs };
    if (delays) out.delaySec = Math.round(median([...delays.values()]));
    return out;
  });
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
