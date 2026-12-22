import type { StationId } from "@tidebound/bart-data";

import { computeDepartureCorridorCueWithIndex, type DepartureCorridorCue } from "./departures";
import {
  getActiveResolvedTrips,
  getTransitIndex,
  type ResolvedStop,
  type ResolvedTrip,
  type TransitIndex,
} from "./index-data";
import { toServiceClock } from "./time";
import type { BartStaticData, RealtimeOverlay, ServiceClock } from "./types";

export const DEFAULT_MAX_RESOLVE_TIME_DIFF_SEC = 420;

const IMPOSSIBLE_COST = 1e9;

export interface EtdEstimate {
  /** Minutes until departure (`"Leaving"` -> `0`). */
  minutes: number;
  /** Rider-facing platform number (e.g. `"1"`, `"2"`), if known. */
  platformCode?: string;
  /** Terminus 4-letter station abbreviation (e.g. `"ANTC"`, `"DALY"`). */
  destinationStationId?: StationId;
  /** Human destination string from ETD (e.g. `"Berryessa"`, `"Daly City"`). */
  destinationName?: string;
  /** Line slug (e.g. `"yellow"`, `"red"`). */
  lineId?: string;
  /** Direction label (e.g. `"North"`, `"South"`). */
  direction?: string;
  /** Optional reported delay in seconds. */
  delaySec?: number;
}

export interface ResolveDepartureParams {
  stationId: StationId;
  estimate: EtdEstimate;
  now: Date | ServiceClock;
  /** Maximum allowed deviation (seconds) from `now + minutes*60` (default: 420 = 7 min). */
  maxTimeDiffSec?: number;
  /** Trip IDs already claimed by other estimates. */
  excludeTripIds?: ReadonlySet<string>;
}

export interface ResolveDeparturesParams {
  stationId: StationId;
  estimates: EtdEstimate[];
  now: Date | ServiceClock;
  maxTimeDiffSec?: number;
}

export interface ResolvedDeparture {
  tripId: string;
  routeId: string;
  lineId: string;
  directionId: 0 | 1;
  headsign: string;
  destinationStationId: StationId;
  departureSec: number;
  scheduledDepartureSec: number;
  /** `departureSec - (nowSec + estimate.minutes * 60)`. */
  timeDiffSec: number;
  platformStopId: string;
  platformCode: string;
  platformMatched: boolean;
  realtime: boolean;
  /** Confidence score in `(0, 1]`. */
  confidence: number;
  isLastTrain: boolean;
  nextAfterSec: number | null;
  scheduledHeadwaySec: number | null;
}

interface CandidateMatch {
  trip: ResolvedTrip;
  stop: ResolvedStop;
  terminusStationId: StationId;
  timeDiffSec: number;
  platformMatched: boolean;
  destPenalty: number;
  cost: number;
}

export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[/\-_.,'()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function textMatches(queryNorm: string, targetRaw: string): boolean {
  if (!queryNorm) return false;
  const targetNorm = normalizeText(targetRaw);
  if (!targetNorm) return false;
  if (targetNorm.includes(queryNorm) || queryNorm.includes(targetNorm)) {
    return true;
  }
  const queryTokens = queryNorm.split(" ").filter((t) => t.length >= 2);
  const targetTokens = targetNorm.split(" ");
  if (queryTokens.length === 0) return false;
  return queryTokens.every((qt) =>
    targetTokens.some((tt) => tt.startsWith(qt) || qt.startsWith(tt)),
  );
}

function matchDestination(
  estimate: EtdEstimate,
  trip: ResolvedTrip,
  activeStops: ResolvedStop[],
  boardIdx: number,
  index: TransitIndex,
): number | null {
  const terminusId = activeStops[activeStops.length - 1]!.stationId;

  if (estimate.destinationStationId) {
    if (terminusId === estimate.destinationStationId) {
      return 0;
    }
    for (let k = boardIdx + 1; k < activeStops.length; k++) {
      if (activeStops[k]!.stationId === estimate.destinationStationId) {
        return 45;
      }
    }
    // Split dual-terminus routes (e.g. Yellow "SFO/Millbrae" ETD when main GTFS trip ends at SFIA)
    const routeDest = normalizeText(trip.route.longName.split(" to ")[1] ?? "");
    const estDestName = normalizeText(
      index.stationById.get(estimate.destinationStationId)?.name ?? "",
    );
    const termName = normalizeText(index.stationById.get(terminusId)?.name ?? "");
    if (
      routeDest &&
      estDestName &&
      textMatches(estDestName, routeDest) &&
      termName.split(" ").some((t) => t.length >= 4 && routeDest.includes(t))
    ) {
      return 30;
    }
    return null;
  }

  if (estimate.destinationName) {
    const queryNorm = normalizeText(estimate.destinationName);
    const terminusName = index.stationById.get(terminusId)?.name ?? "";
    if (textMatches(queryNorm, terminusName) || textMatches(queryNorm, trip.trip.headsign)) {
      return 0;
    }
    for (let k = boardIdx + 1; k < activeStops.length; k++) {
      const stnName = index.stationById.get(activeStops[k]!.stationId)?.name ?? "";
      if (textMatches(queryNorm, stnName)) {
        return 45;
      }
    }
    return null;
  }

  return 0;
}

function scoreTripForEstimate(
  estimate: EtdEstimate,
  trip: ResolvedTrip,
  stationId: StationId,
  etdTargetSec: number,
  maxTimeDiffSec: number,
  index: TransitIndex,
): CandidateMatch | null {
  // Only enforce lineId when it identifies a scheduled BART line; placeholder ETD colors (e.g. "white") resolve by destination + time.
  const estimateLineId = estimate.lineId?.toLowerCase();
  if (
    estimateLineId &&
    index.lineById.has(estimateLineId) &&
    trip.route.lineId !== estimateLineId
  ) {
    return null;
  }
  // BART legacy ETD reports local compass direction (flips North<->South through LAKE-BAYF),
  // so only filter by route direction when no destination is given to disambiguate travel order.
  if (
    !estimate.destinationStationId &&
    !estimate.destinationName &&
    estimate.direction &&
    trip.route.direction &&
    trip.route.direction.toLowerCase() !== estimate.direction.toLowerCase()
  ) {
    return null;
  }

  const activeStops = trip.stops.filter((s) => !s.skipped);
  if (activeStops.length < 2) {
    return null;
  }

  const terminusId = activeStops[activeStops.length - 1]!.stationId;
  let bestAtStation: CandidateMatch | null = null;

  // Must leave from a non-terminal stop (i < activeStops.length - 1)
  for (let i = 0; i < activeStops.length - 1; i++) {
    const stop = activeStops[i]!;
    if (stop.stationId !== stationId) continue;

    const timeDiffSec = stop.departureSec - etdTargetSec;
    if (Math.abs(timeDiffSec) > maxTimeDiffSec) continue;

    const destPenalty = matchDestination(estimate, trip, activeStops, i, index);
    if (destPenalty === null) continue;

    const platformMatched = !estimate.platformCode || stop.platformCode === estimate.platformCode;
    const platformPenalty = platformMatched ? 0 : 120;
    const delayPenalty =
      estimate.delaySec !== undefined
        ? Math.min(60, Math.abs(stop.departureDelaySec - estimate.delaySec) * 0.15)
        : 0;
    const rtBonus = trip.realtime ? 15 : 0;

    const cost = Math.max(
      0,
      Math.abs(timeDiffSec) + platformPenalty + destPenalty + delayPenalty - rtBonus,
    );

    if (!bestAtStation || cost < bestAtStation.cost) {
      bestAtStation = {
        trip,
        stop,
        terminusStationId: terminusId,
        timeDiffSec,
        platformMatched,
        destPenalty,
        cost,
      };
    }
  }

  return bestAtStation;
}

function computeConfidence(
  match: CandidateMatch,
  runnerUpCost: number,
  maxTimeDiffSec: number,
): number {
  let conf = 1 - Math.min(0.6, Math.abs(match.timeDiffSec) / (maxTimeDiffSec * 1.25));
  if (!match.platformMatched) {
    conf *= 0.75;
  }
  if (match.destPenalty > 0) {
    conf *= 0.85;
  }
  if (Number.isFinite(runnerUpCost)) {
    const delta = runnerUpCost - match.cost;
    if (delta < 30) {
      conf *= 0.8 + 0.2 * (Math.max(0, delta) / 30);
    }
  }
  return Math.max(0.05, Math.min(1, Math.round(conf * 1000) / 1000));
}

function toResolvedDeparture(
  match: CandidateMatch,
  runnerUpCost: number,
  maxTimeDiffSec: number,
  cue: DepartureCorridorCue,
): ResolvedDeparture {
  return {
    tripId: match.trip.trip.id,
    routeId: match.trip.route.routeId,
    lineId: match.trip.route.lineId,
    directionId: match.trip.route.directionId,
    headsign: match.trip.destinationName,
    destinationStationId: match.terminusStationId,
    departureSec: match.stop.departureSec,
    scheduledDepartureSec: match.stop.scheduledDepartureSec,
    timeDiffSec: match.timeDiffSec,
    platformStopId: match.stop.platformStopId,
    platformCode: match.stop.platformCode,
    platformMatched: match.platformMatched,
    realtime: match.trip.realtime,
    confidence: computeConfidence(match, runnerUpCost, maxTimeDiffSec),
    isLastTrain: cue.isLastTrain,
    nextAfterSec: cue.nextAfterSec,
    scheduledHeadwaySec: cue.scheduledHeadwaySec,
  };
}

/**
 * Exact O(N * M^2) Hungarian (Kuhn-Munkres) minimum-cost assignment for
 * `n` rows and `m >= n` columns with finite costs.
 */
function hungarianMinAssign(costs: number[][]): number[] {
  const n = costs.length;
  if (n === 0) return [];
  const m = costs[0]!.length;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1).fill(Infinity);
    const used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      const row = costs[i0 - 1]!;
      for (let j = 1; j <= m; j++) {
        if (!used[j]) {
          const cur = row[j - 1]! - u[i0]! - v[j]!;
          if (cur < minv[j]!) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j]! < delta) {
            delta = minv[j]!;
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    const rowIdx = p[j]!;
    if (rowIdx > 0) {
      assignment[rowIdx - 1] = j - 1;
    }
  }
  return assignment;
}

/**
 * Match a single live ETD estimate at `stationId` to its most likely
 * scheduled/realtime `tripId`, returning `null` if nothing fits within `maxTimeDiffSec`.
 */
export function resolveDeparture(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: ResolveDepartureParams,
): ResolvedDeparture | null {
  const index = getTransitIndex(data);
  if (!index.stationById.has(params.stationId)) {
    throw new Error(`Unknown station "${params.stationId}"`);
  }

  const clock = toServiceClock(params.now);
  const maxTimeDiffSec = params.maxTimeDiffSec ?? DEFAULT_MAX_RESOLVE_TIME_DIFF_SEC;
  const etdTargetSec = clock.timeSec + params.estimate.minutes * 60;

  const activeTrips = getActiveResolvedTrips(index, overlay, clock.serviceDate, {
    includeBus: true,
  });

  const candidates: CandidateMatch[] = [];
  for (const rt of activeTrips) {
    if (params.excludeTripIds?.has(rt.trip.id)) continue;
    const match = scoreTripForEstimate(
      params.estimate,
      rt,
      params.stationId,
      etdTargetSec,
      maxTimeDiffSec,
      index,
    );
    if (match) {
      candidates.push(match);
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    if (a.cost !== b.cost) return a.cost - b.cost;
    if (a.stop.departureSec !== b.stop.departureSec) {
      return a.stop.departureSec - b.stop.departureSec;
    }
    return a.trip.trip.id < b.trip.trip.id ? -1 : 1;
  });

  const best = candidates[0]!;
  const runnerUpCost = candidates[1]?.cost ?? Infinity;
  const cue = computeDepartureCorridorCueWithIndex(index, overlay, {
    stationId: params.stationId,
    serviceDate: clock.serviceDate,
    lineId: best.trip.route.lineId,
    directionId: best.trip.route.directionId,
    departureSec: best.stop.departureSec,
    tripId: best.trip.trip.id,
  });
  return toResolvedDeparture(best, runnerUpCost, maxTimeDiffSec, cue);
}

/**
 * Globally resolve a batch of live ETD estimates at `stationId` via 1-to-1
 * minimum-cost bipartite matching so bunched same-line trains never collide on
 * the same `tripId`.
 */
export function resolveDepartures(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: ResolveDeparturesParams,
): Array<ResolvedDeparture | null> {
  const index = getTransitIndex(data);
  if (!index.stationById.has(params.stationId)) {
    throw new Error(`Unknown station "${params.stationId}"`);
  }
  if (params.estimates.length === 0) {
    return [];
  }

  const clock = toServiceClock(params.now);
  const maxTimeDiffSec = params.maxTimeDiffSec ?? DEFAULT_MAX_RESOLVE_TIME_DIFF_SEC;
  const activeTrips = getActiveResolvedTrips(index, overlay, clock.serviceDate, {
    includeBus: true,
  });

  // Pre-filter active trips that actually depart from stationId (not terminal)
  const stationTrips = activeTrips
    .filter((rt) => {
      const stops = rt.stops.filter((s) => !s.skipped);
      for (let i = 0; i < stops.length - 1; i++) {
        if (stops[i]!.stationId === params.stationId) return true;
      }
      return false;
    })
    .sort((a, b) => (a.trip.id < b.trip.id ? -1 : a.trip.id > b.trip.id ? 1 : 0));

  const m = params.estimates.length;
  const k = stationTrips.length;
  const unmatchedCost = maxTimeDiffSec + 500;

  const matchesByCell: Array<Array<CandidateMatch | null>> = new Array(m);
  const costMatrix: number[][] = new Array(m);

  for (let r = 0; r < m; r++) {
    const estimate = params.estimates[r]!;
    const etdTargetSec = clock.timeSec + estimate.minutes * 60;
    const matchRow: Array<CandidateMatch | null> = new Array(k).fill(null);
    const costRow: number[] = new Array(k + m).fill(IMPOSSIBLE_COST);

    for (let c = 0; c < k; c++) {
      const match = scoreTripForEstimate(
        estimate,
        stationTrips[c]!,
        params.stationId,
        etdTargetSec,
        maxTimeDiffSec,
        index,
      );
      if (match) {
        matchRow[c] = match;
        costRow[c] = match.cost;
      }
    }
    costRow[k + r] = unmatchedCost;
    matchesByCell[r] = matchRow;
    costMatrix[r] = costRow;
  }

  const assignment = hungarianMinAssign(costMatrix);
  return assignment.map((colIdx, rowIdx) => {
    if (colIdx < 0 || colIdx >= k) {
      return null;
    }
    const chosen = matchesByCell[rowIdx]![colIdx];
    if (!chosen) {
      return null;
    }

    // Runner-up cost among other candidates for this estimate
    let runnerUpCost = Infinity;
    const rowMatches = matchesByCell[rowIdx]!;
    for (let c = 0; c < k; c++) {
      if (c === colIdx) continue;
      const alt = rowMatches[c];
      if (alt && alt.cost < runnerUpCost) {
        runnerUpCost = alt.cost;
      }
    }
    const cue = computeDepartureCorridorCueWithIndex(index, overlay, {
      stationId: params.stationId,
      serviceDate: clock.serviceDate,
      lineId: chosen.trip.route.lineId,
      directionId: chosen.trip.route.directionId,
      departureSec: chosen.stop.departureSec,
      tripId: chosen.trip.trip.id,
    });
    return toResolvedDeparture(chosen, runnerUpCost, maxTimeDiffSec, cue);
  });
}
