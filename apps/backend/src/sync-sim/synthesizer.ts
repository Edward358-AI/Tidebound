import type { StationId } from "@tidebound/bart-data";
import {
  getActiveResolvedTrips,
  getTransitIndex,
  toServiceClock,
  type BartStaticData,
  type RealtimeOverlay,
  type StopTimeUpdate,
  type TransitIndex,
  type TripUpdateOverlay,
} from "@tidebound/bart-math";

import type {
  PlannedAdvisory,
  RawEtdEstimate,
  RealtimeSnapshot,
  ServiceAlert,
} from "../stores/types";

export interface PlatformSwapSpec {
  stationId?: StationId;
  platformCode: string;
}

export interface SynthesizeBaselineOptions {
  index?: TransitIndex;
  version?: number;
  tripUpdatesUpdatedAtMs?: number;
  etdUpdatedAtMs?: number;
  alertsUpdatedAtMs?: number;
  tripDelays?: Record<string, number>;
  canceledTripIds?: Iterable<string>;
  excludedTripIds?: Iterable<string>;
  dropOriginStopTripIds?: Record<string, number> | Iterable<string>;
  stuckLeavingTripIds?: Iterable<string>;
  platformSwaps?: Record<string, PlatformSwapSpec>;
  alerts?: ServiceAlert[];
  plannedAdvisories?: PlannedAdvisory[];
  endOfService?: boolean;
  limitPerStation?: number;
  etdStations?: Iterable<StationId>;
}

export interface SynthesizeResult {
  snapshot: RealtimeSnapshot;
  activeTrainCount: number;
}

function deterministicCarLength(tripId: string): 6 | 8 | 10 {
  let hash = 0;
  for (let i = 0; i < tripId.length; i++) {
    hash = (hash * 31 + tripId.charCodeAt(i)) | 0;
  }
  const mod = Math.abs(hash) % 3;
  return mod === 0 ? 6 : mod === 1 ? 8 : 10;
}

function normalizeDropCounts(
  input: SynthesizeBaselineOptions["dropOriginStopTripIds"],
): Map<string, number> {
  const out = new Map<string, number>();
  if (!input) return out;
  if (Symbol.iterator in Object(input)) {
    for (const id of input as Iterable<string>) {
      out.set(id, 1);
    }
    return out;
  }
  for (const [id, count] of Object.entries(input as Record<string, number>)) {
    if (Number.isFinite(count) && count > 0) {
      out.set(id, Math.floor(count));
    }
  }
  return out;
}

/**
 * Single-pass 50-station baseline synthesizer for E2E time-travel and the local Day Simulator.
 * Builds `overlay.trips` and `etdByStation` across all stations in one loop over active trips.
 */
export function synthesizeBaselineSnapshot(
  staticData: BartStaticData,
  nowMs: number,
  opts: SynthesizeBaselineOptions = {},
): SynthesizeResult {
  const index = opts.index ?? getTransitIndex(staticData);
  const clock = toServiceClock(new Date(nowMs));
  const version = opts.version ?? 1;
  const tuMs = opts.tripUpdatesUpdatedAtMs ?? nowMs;
  const etdMs = opts.etdUpdatedAtMs ?? nowMs;
  const alertsMs = opts.alertsUpdatedAtMs ?? nowMs;
  const limitPerStation = opts.limitPerStation ?? 12;

  const allowedEtdStations = opts.etdStations ? new Set<StationId>(opts.etdStations) : null;
  const etdBuckets = new Map<StationId, Array<{ sortSec: number; est: RawEtdEstimate }>>();
  for (const station of staticData.stations) {
    if (!allowedEtdStations || allowedEtdStations.has(station.id)) {
      etdBuckets.set(station.id, []);
    }
  }

  if (opts.endOfService) {
    const emptyEtds: Record<string, RawEtdEstimate[]> = {};
    for (const sid of etdBuckets.keys()) emptyEtds[sid] = [];
    return {
      activeTrainCount: 0,
      snapshot: {
        version,
        updatedAtMs: nowMs,
        tripUpdatesUpdatedAtMs: tuMs,
        etdUpdatedAtMs: etdMs,
        alertsUpdatedAtMs: alertsMs,
        overlay: { updatedAtMs: tuMs, trips: {} },
        etdByStation: emptyEtds,
        alerts: opts.alerts ?? [],
        plannedAdvisories: opts.plannedAdvisories ?? [],
        lastErrors: {},
      },
    };
  }

  const tripDelays = opts.tripDelays ?? {};
  const canceledSet = new Set(opts.canceledTripIds ?? []);
  const excludedSet = new Set(opts.excludedTripIds ?? []);
  const stuckLeavingSet = new Set(opts.stuckLeavingTripIds ?? []);
  const dropCounts = normalizeDropCounts(opts.dropOriginStopTripIds);
  const platformSwaps = opts.platformSwaps ?? {};

  // First construct the mutation input overlay so getActiveResolvedTrips propagates delays cleanly.
  const seedTrips: Record<string, TripUpdateOverlay> = {};
  for (const tripId of canceledSet) {
    if (excludedSet.has(tripId)) continue;
    seedTrips[tripId] = { tripId, serviceDate: clock.serviceDate, canceled: true };
  }
  for (const [tripId, delaySec] of Object.entries(tripDelays)) {
    if (excludedSet.has(tripId) || canceledSet.has(tripId)) continue;
    seedTrips[tripId] = { tripId, serviceDate: clock.serviceDate, delaySec };
  }
  const seedOverlay: RealtimeOverlay = { updatedAtMs: tuMs, trips: seedTrips };

  const resolvedTrips = getActiveResolvedTrips(index, seedOverlay, clock.serviceDate, {
    includeBus: false,
  });

  const finalTrips: Record<string, TripUpdateOverlay> = {};
  for (const tripId of canceledSet) {
    if (excludedSet.has(tripId)) continue;
    finalTrips[tripId] = { tripId, serviceDate: clock.serviceDate, canceled: true };
  }
  let activeTrainCount = 0;

  for (const rt of resolvedTrips) {
    const tripId = rt.trip.id;
    if (excludedSet.has(tripId) || canceledSet.has(tripId)) continue;
    if (rt.stops.length === 0) continue;

    const firstStop = rt.stops[0]!;
    const lastStop = rt.stops[rt.stops.length - 1]!;
    const hasDelay = tripId in tripDelays;
    const dropCount = dropCounts.get(tripId) ?? 0;
    const hasMutation = hasDelay || dropCount > 0;
    const inHorizon =
      lastStop.arrivalSec >= clock.timeSec - 120 &&
      firstStop.departureSec <= clock.timeSec + 14_400;

    if (!hasMutation && !inHorizon) continue;

    if (firstStop.departureSec - 60 <= clock.timeSec && lastStop.arrivalSec + 60 >= clock.timeSec) {
      activeTrainCount += 1;
    }

    const delaySec = tripDelays[tripId] ?? 0;
    let stopTimeUpdates: StopTimeUpdate[] | undefined;
    if (dropCount > 0) {
      // Simulate BART GTFS-RT dropping passed stops (only emits stops ahead of or after dropCount).
      const remainingStops = rt.stops.slice(Math.min(dropCount, Math.max(0, rt.stops.length - 1)));
      stopTimeUpdates = remainingStops.map((s) => ({
        stopIndex: s.stopIndex,
        stopId: s.platformStopId,
        departureDelaySec: s.departureDelaySec,
      }));
    }

    finalTrips[tripId] = {
      tripId,
      serviceDate: clock.serviceDate,
      delaySec,
      ...(stopTimeUpdates ? { stopTimeUpdates } : {}),
    };

    if (!inHorizon) continue;

    const swap = platformSwaps[tripId];
    const trainLength = deterministicCarLength(tripId);
    const terminusStationId = lastStop.stationId;
    const destinationName = rt.destinationName;
    const direction = rt.route.direction || String(rt.route.directionId);
    const isStuckLeaving = stuckLeavingSet.has(tripId);

    for (let i = 0; i < rt.stops.length - 1; i++) {
      const stop = rt.stops[i]!;
      if (stop.skipped) continue;
      if (stop.departureSec < clock.timeSec - 30) continue;
      if (stop.departureSec > clock.timeSec + 14_400) continue;

      const bucket = etdBuckets.get(stop.stationId);
      if (!bucket) continue;

      const deltaSec = stop.departureSec - clock.timeSec;
      const isLeaving = isStuckLeaving ? deltaSec <= 300 : deltaSec <= 30;
      const platformCode =
        swap && (!swap.stationId || swap.stationId === stop.stationId)
          ? swap.platformCode
          : stop.platformCode;

      bucket.push({
        sortSec: stop.departureSec,
        est: {
          destinationStationId: terminusStationId,
          destinationName,
          minutes: isLeaving ? 0 : Math.max(0, Math.round(deltaSec / 60)),
          isLeaving,
          platformCode,
          direction,
          lineId: rt.route.lineId,
          length: trainLength,
          delaySec: stop.departureDelaySec,
        },
      });
    }
  }

  const etdByStation: Record<string, RawEtdEstimate[]> = {};
  for (const [stationId, list] of etdBuckets) {
    list.sort((a, b) => a.sortSec - b.sortSec);
    etdByStation[stationId] = list.slice(0, limitPerStation).map((item) => item.est);
  }

  return {
    activeTrainCount,
    snapshot: {
      version,
      updatedAtMs: nowMs,
      tripUpdatesUpdatedAtMs: tuMs,
      etdUpdatedAtMs: etdMs,
      alertsUpdatedAtMs: alertsMs,
      overlay: { updatedAtMs: tuMs, trips: finalTrips },
      etdByStation,
      alerts: opts.alerts ?? [],
      plannedAdvisories: opts.plannedAdvisories ?? [],
      lastErrors: {},
    },
  };
}
