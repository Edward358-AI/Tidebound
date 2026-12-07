import type { StationId } from "@tidebound/bart-data";
import {
  annotateHeldTrains,
  deriveDisruptions,
  deriveHeldTrains,
  deriveTrainPositions,
  DISRUPTION_THRESHOLDS as T,
  findEarliestLiveStopIndex,
  getActiveResolvedTrips,
  getTransitIndex,
  isPlausibleDelay,
  resolveDepartures,
  resolveTripSchedule,
  toServiceClock,
  toTrainDelaySample,
  type BartStaticData,
  type Disruption,
  type EtdEstimate,
  type HeldTrainInfo,
  type ObservedDeparture,
  type TrainDelaySample,
  type TransitIndex,
} from "@tidebound/bart-math";

import type { RealtimeSnapshot, SnapshotStore } from "../stores/types";

export interface DisruptionWatcherOptions {
  staticData: BartStaticData;
  snapshotStore: SnapshotStore;
  nowMs?: () => number;
  /** The disruption math; replaceable in tests. */
  derive?: typeof deriveDisruptions;
  logError?: (message: string, err: unknown) => void;
}

/** While the feed is down, schedule closures still need refreshing as the day goes on. */
const STALE_RERUN_MS = 60_000;
const STUCK_LEAVING_EARLY_MS = 120_000;
const STUCK_LEAVING_EARLY_DELAY_SEC = 120;
const SCHEDULED_LAYOVER_MIN_SEC = 180;
const SCHEDULED_LAYOVER_GRACE_SEC = 120;
const OBSERVED_DEPARTURE_TTL_MS = 30 * 60_000;
const TERMINAL_FALLBACK_WINDOW_SEC = 300;

const isLive = (d: Disruption) => d.cause !== "schedule";

/**
 * Runs `deriveDisruptions` once per trip-updates update and remembers what the pure function
 * can't: delay history, marks to hold through a one-update gap, ETD `"Leaving"` platform pins,
 * first-clear departure observations, and the last good result (docs/DISRUPTIONS.md §4.4,
 * docs/TRAIN-TRACKING.md §3.2). Nothing is stored on disk.
 */
export class DisruptionWatcher {
  private readonly staticData: BartStaticData;
  private readonly index: TransitIndex;
  private readonly store: SnapshotStore;
  private readonly nowMs: () => number;
  private readonly derive: typeof deriveDisruptions;
  private readonly logError: (message: string, err: unknown) => void;

  private published: Disruption[] = [];
  private readonly history = new Map<string, TrainDelaySample[]>();
  private heldByTrip = new Map<string, HeldTrainInfo>();
  private etdPinnedByTrip = new Map<string, StationId>();
  private prevEtdPinnedByTrip = new Map<string, StationId>();
  private readonly prevFirstRtStopByTrip = new Map<
    string,
    { stationId: StationId; stopIndex: number }
  >();
  private readonly leavingSinceByTrip = new Map<
    string,
    { stationId: StationId; firstSeenMs: number }
  >();
  private readonly observedDeparturesByTrip = new Map<string, ObservedDeparture>();
  /** Live disruption id → updates in a row it has been missing from. */
  private readonly missing = new Map<string, number>();
  private lastFeedMs: number | null | undefined;
  private lastEtdMs: number | null | undefined;
  private failing = false;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: DisruptionWatcherOptions) {
    this.staticData = options.staticData;
    this.index = getTransitIndex(options.staticData);
    this.store = options.snapshotStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.derive = options.derive ?? deriveDisruptions;
    this.logError = options.logError ?? ((message, err) => console.error(message, err));
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.store.subscribe((snapshot) => {
      if (snapshot.tripUpdatesUpdatedAtMs !== this.lastFeedMs) {
        this.update();
      } else if (snapshot.etdUpdatedAtMs !== this.lastEtdMs) {
        this.refreshEtdState(snapshot, this.nowMs());
      }
    });
    this.timer = setInterval(() => {
      if (!this.feedFresh(this.store.get())) this.update();
    }, STALE_RERUN_MS);
    this.timer.unref?.();
    this.update();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.timer);
  }

  /** Clear cached history, pins, observations, and live disruptions (e.g. LIVE <-> SIM toggle). */
  reset(): void {
    this.published = [];
    this.history.clear();
    this.heldByTrip = new Map();
    this.etdPinnedByTrip = new Map();
    this.prevEtdPinnedByTrip = new Map();
    this.prevFirstRtStopByTrip.clear();
    this.leavingSinceByTrip.clear();
    this.observedDeparturesByTrip.clear();
    this.missing.clear();
    this.lastFeedMs = undefined;
    this.lastEtdMs = undefined;
    this.failing = false;
  }

  /** The disruptions to serve now. Live ones go once the feed has been stale for 2 minutes. */
  current(): Disruption[] {
    return this.liveExpired(this.store.get())
      ? this.published.filter((d) => !isLive(d))
      : this.published;
  }

  /** Currently held trains keyed by `tripId` (cleared once the live feed expires). */
  heldTrains(): ReadonlyMap<string, HeldTrainInfo> {
    return this.liveExpired(this.store.get()) ? new Map() : this.heldByTrip;
  }

  /** Resolved ETD `"Leaving"` platform pins (`tripId -> stationId`). */
  etdPinnedStations(): ReadonlyMap<string, StationId> {
    return this.etdExpired(this.store.get()) ? new Map() : this.etdPinnedByTrip;
  }

  /** First-clear departure observations (`tripId -> { stationId, departedAtMs }`). */
  observedDepartures(): ReadonlyMap<string, ObservedDeparture> {
    return this.liveExpired(this.store.get()) ? new Map() : this.observedDeparturesByTrip;
  }

  update(): void {
    const snapshot = this.store.get();
    const now = this.nowMs();
    const liveFresh = this.feedFresh(snapshot);
    const newFeed = snapshot.tripUpdatesUpdatedAtMs !== this.lastFeedMs;
    this.lastFeedMs = snapshot.tripUpdatesUpdatedAtMs;

    this.refreshEtdState(snapshot, now);
    if (liveFresh && newFeed) {
      this.refreshRtStopDrops(snapshot, now);
    }

    const etdPinned = this.etdPinnedStations();
    const obsDeps = this.observedDepartures();
    const trains = liveFresh
      ? deriveTrainPositions(this.staticData, snapshot.overlay, new Date(now), {
          hideUnconfirmedRealtime: true,
          etdPinnedStations: etdPinned,
          observedDepartures: obsDeps,
        })
      : [];
    if (liveFresh && newFeed) this.record(trains, now);
    if (liveFresh) {
      this.updateLeavingPins(trains, etdPinned, obsDeps, now);
      this.heldByTrip = deriveHeldTrains(trains, this.history, now);
      this.mergeStuckLeavingHolds(trains, now);
    } else if (this.liveExpired(snapshot)) {
      this.heldByTrip = new Map();
      this.leavingSinceByTrip.clear();
    }
    const annotatedTrains = liveFresh ? annotateHeldTrains(trains, this.heldByTrip) : [];

    let result: Disruption[];
    try {
      result = this.derive(this.staticData, snapshot.overlay, {
        now: new Date(now),
        trains: annotatedTrains,
        liveFresh,
        alerts: snapshot.alerts,
        previous: this.published,
        delayHistory: this.history,
      });
      this.failing = false;
    } catch (err) {
      if (!this.failing) this.logError("[DisruptionWatcher] deriveDisruptions failed:", err);
      this.failing = true;
      return;
    }

    const seen = new Set(result.map((d) => d.id));
    const held: Disruption[] = [];
    for (const d of this.published.filter(isLive)) {
      if (seen.has(d.id)) continue;
      if (!liveFresh) {
        // The feed is stale: keep the last live marks; `current()` drops them after the grace.
        if (!this.liveExpired(snapshot)) held.push(d);
        continue;
      }
      const misses = (this.missing.get(d.id) ?? 0) + 1;
      if (misses < T.missingUpdatesToDrop) {
        this.missing.set(d.id, misses);
        held.push(d);
      }
    }
    for (const id of this.missing.keys()) {
      if (seen.has(id) || !held.some((d) => d.id === id)) this.missing.delete(id);
    }
    this.published = [...result, ...held].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private feedFresh(snapshot: RealtimeSnapshot): boolean {
    const at = snapshot.tripUpdatesUpdatedAtMs;
    return at !== null && this.nowMs() - at <= T.feedFreshMs;
  }

  private liveExpired(snapshot: RealtimeSnapshot): boolean {
    const at = snapshot.tripUpdatesUpdatedAtMs;
    return at === null || this.nowMs() - at > T.liveGraceMs;
  }

  private etdExpired(snapshot: RealtimeSnapshot): boolean {
    const at = snapshot.etdUpdatedAtMs;
    return at !== null && this.nowMs() - at > T.liveGraceMs;
  }

  private refreshEtdState(snapshot: RealtimeSnapshot, now: number): void {
    this.lastEtdMs = snapshot.etdUpdatedAtMs;
    if (this.etdExpired(snapshot)) {
      this.etdPinnedByTrip = new Map();
      this.prevEtdPinnedByTrip = new Map();
      return;
    }

    const nextPinned = new Map<string, StationId>();
    const clock = toServiceClock(new Date(now));
    let activeTrips: ReturnType<typeof getActiveResolvedTrips> | undefined;

    for (const [stationId, rawList] of Object.entries(snapshot.etdByStation)) {
      if (!this.index.stationById.has(stationId) || rawList.length === 0) continue;
      if (!rawList.some((e) => e.isLeaving || e.minutes === 0)) continue;

      const estimates: EtdEstimate[] = rawList.map((r) => ({
        minutes: r.minutes,
        platformCode: r.platformCode,
        destinationStationId: r.destinationStationId,
        destinationName: r.destinationName,
        lineId: r.lineId,
        direction: r.direction,
        delaySec: r.delaySec,
      }));
      const resolved = resolveDepartures(this.staticData, snapshot.overlay, {
        stationId,
        estimates,
        now: new Date(now),
      });
      const claimed = new Set<string>();
      for (const r of resolved) {
        if (r) claimed.add(r.tripId);
      }

      for (let i = 0; i < rawList.length; i++) {
        const entry = rawList[i]!;
        if (!entry.isLeaving && entry.minutes !== 0) continue;
        const matched = resolved[i];
        if (matched) {
          nextPinned.set(matched.tripId, stationId);
          continue;
        }

        // Origin-terminal fallback (originStopIndex === 0 within ±300s) when resolveDepartures returns null
        activeTrips ??= getActiveResolvedTrips(this.index, snapshot.overlay, clock.serviceDate, {
          includeBus: false,
        });
        const targetSec = clock.timeSec + entry.minutes * 60;
        let bestTripId: string | null = null;
        let bestDiff = Infinity;
        for (const rt of activeTrips) {
          if (claimed.has(rt.trip.id) || nextPinned.has(rt.trip.id)) continue;
          const activeStops = rt.stops.filter((s) => !s.skipped);
          const firstStop = activeStops[0];
          const termStop = activeStops[activeStops.length - 1];
          if (
            !firstStop ||
            !termStop ||
            firstStop.stopIndex !== 0 ||
            firstStop.stationId !== stationId
          ) {
            continue;
          }
          if (entry.lineId && rt.route.lineId !== entry.lineId.toLowerCase()) continue;
          if (
            entry.platformCode &&
            firstStop.platformCode &&
            entry.platformCode !== firstStop.platformCode
          ) {
            continue;
          }
          if (entry.destinationStationId && termStop.stationId !== entry.destinationStationId) {
            continue;
          }
          const diff = Math.abs(firstStop.departureSec - targetSec);
          if (diff <= TERMINAL_FALLBACK_WINDOW_SEC && diff < bestDiff) {
            bestDiff = diff;
            bestTripId = rt.trip.id;
          }
        }
        if (bestTripId) {
          nextPinned.set(bestTripId, stationId);
          claimed.add(bestTripId);
        }
      }
    }

    // Clear latched departure when ETD re-enters "Leaving" at that station
    for (const [tripId, obs] of this.observedDeparturesByTrip) {
      if (
        this.prevEtdPinnedByTrip.get(tripId) !== obs.stationId &&
        nextPinned.get(tripId) === obs.stationId
      ) {
        this.observedDeparturesByTrip.delete(tripId);
      }
    }

    // Record first-clear observation only once the train has reached/berthed at the cleared station
    for (const [tripId, prevStation] of this.prevEtdPinnedByTrip) {
      if (nextPinned.get(tripId) !== prevStation) {
        const berthedOrArrived =
          this.leavingSinceByTrip.get(tripId)?.stationId === prevStation ||
          this.hasReachedStation(tripId, prevStation, snapshot.overlay, clock);
        if (
          berthedOrArrived &&
          this.observedDeparturesByTrip.get(tripId)?.stationId !== prevStation
        ) {
          this.observedDeparturesByTrip.set(tripId, { stationId: prevStation, departedAtMs: now });
        }
      }
    }

    this.prevEtdPinnedByTrip = nextPinned;
    this.etdPinnedByTrip = nextPinned;
  }

  private hasReachedStation(
    tripId: string,
    stationId: StationId,
    overlay: RealtimeSnapshot["overlay"],
    clock: ReturnType<typeof toServiceClock>,
  ): boolean {
    const trip = this.index.tripById.get(tripId);
    if (!trip) return false;
    const resolved = resolveTripSchedule(trip, this.index, overlay, clock.serviceDate);
    const stop = resolved.stops.find((s) => !s.skipped && s.stationId === stationId);
    return stop !== undefined && clock.timeSec >= stop.arrivalSec;
  }

  private refreshRtStopDrops(snapshot: RealtimeSnapshot, now: number): void {
    const clock = toServiceClock(new Date(now));
    const seenTrips = new Set<string>();

    for (const [tripId, rawUpdate] of Object.entries(snapshot.overlay.trips)) {
      if (rawUpdate.canceled) continue;
      if (rawUpdate.serviceDate !== undefined && rawUpdate.serviceDate !== clock.serviceDate) {
        continue;
      }
      const staticTrip = this.index.tripById.get(tripId);
      if (!staticTrip) continue;
      const currStopIdx = findEarliestLiveStopIndex(
        staticTrip,
        this.index,
        rawUpdate.stopTimeUpdates,
      );
      if (currStopIdx === undefined) continue;
      const platIdx = staticTrip.stopTimes[currStopIdx]?.[0];
      const currStationId =
        platIdx !== undefined ? this.index.platformByIndex[platIdx]?.stationId : undefined;
      if (!currStationId) continue;

      seenTrips.add(tripId);
      const prev = this.prevFirstRtStopByTrip.get(tripId);
      if (prev && currStopIdx > prev.stopIndex && prev.stationId !== currStationId) {
        if (this.observedDeparturesByTrip.get(tripId)?.stationId !== prev.stationId) {
          this.observedDeparturesByTrip.set(tripId, {
            stationId: prev.stationId,
            departedAtMs: now,
          });
        }
      } else if (prev && currStopIdx < prev.stopIndex) {
        const obs = this.observedDeparturesByTrip.get(tripId);
        if (
          obs &&
          staticTrip.stopTimes.some(
            ([pi], idx) =>
              idx >= currStopIdx && this.index.platformByIndex[pi]?.stationId === obs.stationId,
          )
        ) {
          this.observedDeparturesByTrip.delete(tripId);
        }
      }
      this.prevFirstRtStopByTrip.set(tripId, { stationId: currStationId, stopIndex: currStopIdx });
    }

    for (const tripId of this.prevFirstRtStopByTrip.keys()) {
      if (!seenTrips.has(tripId)) {
        this.prevFirstRtStopByTrip.delete(tripId);
      }
    }
    for (const [tripId, obs] of this.observedDeparturesByTrip) {
      if (now - obs.departedAtMs > OBSERVED_DEPARTURE_TTL_MS) {
        this.observedDeparturesByTrip.delete(tripId);
      }
    }
  }

  private updateLeavingPins(
    trains: ReturnType<typeof deriveTrainPositions>,
    etdPinned: ReadonlyMap<string, StationId>,
    obsDeps: ReadonlyMap<string, ObservedDeparture>,
    now: number,
  ): void {
    const activeIds = new Set<string>();
    for (const t of trains) {
      activeIds.add(t.tripId);
      const pinnedStation = etdPinned.get(t.tripId);
      const alreadyCleared = obsDeps.get(t.tripId)?.stationId === pinnedStation;
      if (
        t.realtime &&
        t.status === "AT_STATION" &&
        pinnedStation === t.nextStationId &&
        !alreadyCleared
      ) {
        const existing = this.leavingSinceByTrip.get(t.tripId);
        if (!existing || existing.stationId !== pinnedStation) {
          this.leavingSinceByTrip.set(t.tripId, { stationId: pinnedStation, firstSeenMs: now });
        }
      } else {
        this.leavingSinceByTrip.delete(t.tripId);
      }
    }
    for (const tripId of this.leavingSinceByTrip.keys()) {
      if (!activeIds.has(tripId)) {
        this.leavingSinceByTrip.delete(tripId);
      }
    }
  }

  private mergeStuckLeavingHolds(
    trains: ReturnType<typeof deriveTrainPositions>,
    now: number,
  ): void {
    const clock = toServiceClock(new Date(now));
    for (const train of trains) {
      if (!train.realtime || !isPlausibleDelay(train.delaySec)) continue;
      const leaving = this.leavingSinceByTrip.get(train.tripId);
      if (!leaving || leaving.stationId !== train.nextStationId) continue;

      const elapsedMs = now - leaving.firstSeenMs;
      const isHeld =
        elapsedMs >= T.heldMinElapsedMs ||
        (elapsedMs >= STUCK_LEAVING_EARLY_MS && train.delaySec >= STUCK_LEAVING_EARLY_DELAY_SEC);
      if (!isHeld) continue;

      // Preserve scheduled layover guard (departureSec - arrivalSec >= 180 && now <= scheduledDepartureSec + 120)
      const staticTrip = this.index.tripById.get(train.tripId);
      const stopTuple =
        staticTrip?.stopTimes.find(([pi]) => {
          const plat = this.index.platformByIndex[pi];
          return (
            plat?.stationId === leaving.stationId &&
            (!train.nextPlatformStopId || plat.stopId === train.nextPlatformStopId)
          );
        }) ??
        staticTrip?.stopTimes.find(
          ([pi]) => this.index.platformByIndex[pi]?.stationId === leaving.stationId,
        );
      if (stopTuple) {
        const [, schedArrSec, schedDepSec] = stopTuple;
        if (
          schedDepSec - schedArrSec >= SCHEDULED_LAYOVER_MIN_SEC &&
          clock.timeSec <= schedDepSec + SCHEDULED_LAYOVER_GRACE_SEC
        ) {
          continue;
        }
      }

      const heldSec = Math.max(
        T.heldSlipSec,
        Math.round(elapsedMs / 1000),
        Math.max(0, train.delaySec),
      );
      const existing = this.heldByTrip.get(train.tripId);
      if (!existing) {
        this.heldByTrip.set(train.tripId, {
          nextStationId: leaving.stationId,
          heldSec,
          heldSinceMs: leaving.firstSeenMs,
        });
      } else if (existing.nextStationId === leaving.stationId) {
        this.heldByTrip.set(train.tripId, {
          nextStationId: existing.nextStationId,
          heldSec: Math.max(existing.heldSec, heldSec),
          heldSinceMs: Math.min(existing.heldSinceMs, leaving.firstSeenMs),
        });
      }
    }
  }

  private record(trains: ReturnType<typeof deriveTrainPositions>, now: number): void {
    for (const t of trains) {
      if (!t.realtime) continue;
      const samples = this.history.get(t.tripId) ?? [];
      samples.push(toTrainDelaySample(t, now));
      this.history.set(t.tripId, samples);
    }
    for (const [tripId, samples] of this.history) {
      const kept = samples.filter((s) => s.atMs >= now - T.historyMs);
      if (kept.length) this.history.set(tripId, kept);
      else this.history.delete(tripId);
    }
  }
}
