import type { StationId } from "@tidebound/bart-data";

import { computeDepartureCorridorCueWithIndex } from "./departures";
import {
  getActiveResolvedTrips,
  getTransferTimeSec,
  getTransitIndex,
  resolveTripSchedule,
  type ResolvedStop,
  type ResolvedTrip,
  type TransitIndex,
} from "./index-data";
import {
  annotateLegsLastTrain,
  assembleItinerary,
  buildTripLeg,
  buildTripTransfer,
  findLatestDeparturePareto,
  hasClosedSkippedStretch,
  planTrip,
  type TripItinerary,
  type TripLeg,
  type TripTransfer,
} from "./planner";
import {
  buildFeederPlanFromLegs,
  buildLockedAnchorLeg,
  buildLockedFeederPareto,
  computeLockedReachableStations,
  computeMeetAsapScore,
  computePaddingPenalty,
  computeReachableStations,
  findLockedOriginStopIndex,
  hasBacktrackLoop,
  isBetterMeetAsap,
  isBetterSync,
  scoreAndFinalizeSync,
} from "./sync-scoring";
import {
  BUS_XFER_OPTS,
  DEFAULT_SYNC_SEARCH_WINDOW_SEC,
  MIN_BUS_TRANSFER_BUFFER_SEC,
  type NormalizedRider,
  type PlanSyncParams,
  type ResolvedLockedTrip,
  type SyncItinerary,
  type SyncRequestSnapshot,
} from "./sync-types";
import { DEFAULT_SYNC_PADDING } from "./time";
import type { BartStaticData, RealtimeOverlay } from "./types";

/**
 * Compute an optimal Train Sync itinerary for 2+ riders starting at different
 * origins so they converge on the same train or meet at a transfer station.
 */
export function planSync(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: PlanSyncParams,
): SyncItinerary | null {
  if (params.riders.length < 2) {
    throw new Error("planSync requires at least 2 riders");
  }

  const index = getTransitIndex(data);
  const riders: NormalizedRider[] = params.riders.map((r) => {
    if (!index.stationById.has(r.origin)) {
      throw new Error(`Unknown rider origin station "${r.origin}"`);
    }
    return {
      id: r.id,
      origin: r.origin,
      earliestDepartureSec: r.earliestDepartureSec ?? params.timeSec,
      ...(r.lockedTrip ? { lockedTrip: r.lockedTrip } : {}),
      ...(r.excludedTripIds?.length ? { excludedTripIds: r.excludedTripIds } : {}),
    };
  });

  if (params.destination !== undefined && !index.stationById.has(params.destination)) {
    throw new Error(`Unknown destination station "${params.destination}"`);
  }
  if (params.nexusHint !== undefined && !index.stationById.has(params.nexusHint)) {
    throw new Error(`Unknown nexusHint station "${params.nexusHint}"`);
  }

  const transferAttempts =
    params.maxTransfersPerRider !== undefined ? [params.maxTransfersPerRider] : [2, 3];
  for (const maxTransfersPerRider of transferAttempts) {
    const result = planSyncWithTransferCap(
      data,
      index,
      overlay,
      params,
      riders,
      maxTransfersPerRider,
    );
    if (result) return result;
  }
  return null;
}

export function planSyncWithTransferCap(
  data: BartStaticData,
  index: TransitIndex,
  overlay: RealtimeOverlay,
  params: PlanSyncParams,
  riders: NormalizedRider[],
  maxTransfersPerRider: number,
): SyncItinerary | null {
  const padding = params.padding ?? DEFAULT_SYNC_PADDING;
  const searchWindowSec = params.searchWindowSec ?? DEFAULT_SYNC_SEARCH_WINDOW_SEC;
  const fareCategory = params.fareCategory ?? "clipper";
  const allowRelaxedPadding = params.allowRelaxedPadding ?? true;
  const includeBus = params.includeBus ?? true;

  const minPaddingSec = padding.minMinutes * 60;
  const maxPaddingSec = padding.maxMinutes * 60;

  const request: SyncRequestSnapshot = {
    riders,
    destination: params.destination,
    nexusHint: params.nexusHint,
    priority: params.priority ?? "meet-asap",
    serviceDate: params.serviceDate,
    timeSec: params.timeSec,
    padding,
    maxTransfersPerRider,
    searchWindowSec,
    fareCategory,
    allowRelaxedPadding,
    includeBus,
  };

  const lockedByRider: Array<ResolvedLockedTrip | null> = [];
  for (const r of riders) {
    if (!r.lockedTrip) {
      lockedByRider.push(null);
      continue;
    }
    const trip = index.tripById.get(r.lockedTrip.tripId);
    if (!trip) return null;
    const rt = resolveTripSchedule(trip, index, overlay, params.serviceDate);
    if (rt.canceled) return null;
    const stops = rt.stops.filter(
      (s) => !s.skipped && s.stopIndex >= r.lockedTrip!.currentStopIndex,
    );
    if (stops.length === 0) return null;
    lockedByRider.push({ rt, stops, anchorStop: stops[0]! });
  }

  const minOriginDep = Math.min(
    ...riders.map((r) => r.earliestDepartureSec),
    ...lockedByRider.flatMap((l) => (l ? [l.anchorStop.arrivalSec] : [])),
  );
  const maxOriginDep = Math.max(...riders.map((r) => r.earliestDepartureSec));
  const maxTimeHorizon = maxOriginDep + searchWindowSec + 5400;

  const activeTrips = getActiveResolvedTrips(index, overlay, params.serviceDate, {
    includeBus,
  }).filter((rt) => {
    const stops = rt.stops;
    if (stops.length < 2) return false;
    return (
      stops[stops.length - 1]!.arrivalSec >= minOriginDep &&
      stops[0]!.departureSec <= maxTimeHorizon
    );
  });

  // Candidate nexus stations derived strictly from data (never hardcoded)
  const candidateNexusSet = new Set<StationId>();
  if (params.nexusHint) {
    candidateNexusSet.add(params.nexusHint);
  } else {
    for (const stn of data.stations) {
      if (stn.isTransfer) {
        candidateNexusSet.add(stn.id);
      }
    }
    if (params.destination) {
      candidateNexusSet.add(params.destination);
    }
  }

  const effectiveAnchorStation = (rIdx: number): StationId =>
    lockedByRider[rIdx]?.anchorStop.stationId ?? riders[rIdx]!.origin;

  const lockedServesDestination = (locked: ResolvedLockedTrip | null | undefined): boolean =>
    Boolean(
      locked && params.destination && locked.stops.some((s) => s.stationId === params.destination),
    );

  const filterActiveTripsForRider = (rider: NormalizedRider) =>
    rider.excludedTripIds?.length
      ? activeTrips.filter((t) => !rider.excludedTripIds!.includes(t.trip.id))
      : activeTrips;

  const overlayForRider = (rider: NormalizedRider): RealtimeOverlay => {
    if (!rider.excludedTripIds?.length) return overlay;
    const extra: RealtimeOverlay["trips"] = {};
    for (const tripId of rider.excludedTripIds) {
      extra[tripId] = { tripId, serviceDate: params.serviceDate, canceled: true };
    }
    return { ...overlay, trips: { ...overlay.trips, ...extra } };
  };

  const reachableByRider = riders.map((r, rIdx) => {
    const locked = lockedByRider[rIdx];
    const maxArr = r.earliestDepartureSec + searchWindowSec + 3600;
    if (locked) {
      return computeLockedReachableStations(
        index,
        activeTrips,
        locked,
        Math.max(maxArr, locked.anchorStop.arrivalSec + searchWindowSec + 3600),
        maxTransfersPerRider,
      );
    }
    return computeReachableStations(
      index,
      filterActiveTripsForRider(r),
      r.origin,
      r.earliestDepartureSec,
      maxArr,
      maxTransfersPerRider,
    );
  });

  let bestFastest: SyncItinerary | null = null;
  let bestMeetAsap: SyncItinerary | null = null;
  let fallbackFastest: SyncItinerary | null = null;
  let fallbackMeetAsap: SyncItinerary | null = null;
  const backupMap = new Map<string, { meetTimeSec: number; sharedTripId: string | null }>();
  const consider = (candidate: SyncItinerary | null) => {
    if (!candidate) return;
    const backupKey = `${candidate.meetTimeSec}|${candidate.sharedTripId ?? ""}`;
    if (!backupMap.has(backupKey)) {
      backupMap.set(backupKey, {
        meetTimeSec: candidate.meetTimeSec,
        sharedTripId: candidate.sharedTripId,
      });
    }
    if (!params.nexusHint && candidate.riders.some((rp) => hasBacktrackLoop(index, rp.legs))) {
      if (!fallbackFastest || isBetterSync(candidate, fallbackFastest)) {
        fallbackFastest = candidate;
      }
      if (!fallbackMeetAsap || isBetterMeetAsap(candidate, fallbackMeetAsap)) {
        fallbackMeetAsap = candidate;
      }
      return;
    }
    if (!bestFastest || isBetterSync(candidate, bestFastest)) {
      bestFastest = candidate;
    }
    if (!bestMeetAsap || isBetterMeetAsap(candidate, bestMeetAsap)) {
      bestMeetAsap = candidate;
    }
  };

  // If every rider starts at (or is already locked onto a final stop arriving at) destination,
  // converge there directly rather than planning an out-and-back loop past the destination.
  if (
    params.destination !== undefined &&
    riders.every((_, i) => effectiveAnchorStation(i) === params.destination) &&
    (!params.nexusHint || params.nexusHint === params.destination)
  ) {
    const meetTimeSec = Math.max(
      ...riders.map((r, i) => lockedByRider[i]?.anchorStop.arrivalSec ?? r.earliestDepartureSec),
    );
    const stationaryDrafts = riders.map((rider, i) => {
      const locked = lockedByRider[i];
      const anchorLeg = locked ? buildLockedAnchorLeg(locked, rider.origin) : null;
      const arrSec = locked ? locked.anchorStop.arrivalSec : rider.earliestDepartureSec;
      return {
        rider,
        approachLegs: anchorLeg ? [anchorLeg] : [],
        approachTransfers: [],
        sharedLeg: null,
        legs: anchorLeg ? [anchorLeg] : [],
        transfers: [],
        departureSec: anchorLeg ? anchorLeg.departureSec : rider.earliestDepartureSec,
        arrivalAtMeetSec: arrSec,
        finalArrivalSec: meetTimeSec,
        meetWaitSec: Math.max(0, meetTimeSec - arrSec),
      };
    });
    const stationaryPlan = scoreAndFinalizeSync(
      index,
      "nexus-meet",
      params.destination,
      null,
      null,
      meetTimeSec,
      params.destination,
      request,
      stationaryDrafts,
    );
    if (stationaryPlan) return stationaryPlan;
  }

  // ---- Candidate Family A: same-train -------------------------------------
  for (const rt of activeTrips) {
    const activeStops = rt.stops.filter((s) => !s.skipped);
    if (activeStops.length < 2) continue;

    // For each rider, find valid boarding indices on `rt`
    const boardOptionsPerRider: number[][] = [];
    let allCanBoard = true;
    for (let rIdx = 0; rIdx < riders.length; rIdx++) {
      const rider = riders[rIdx]!;
      const locked = lockedByRider[rIdx];
      if (locked) {
        if (rt.trip.id !== locked.rt.trip.id) {
          allCanBoard = false;
          break;
        }
        const anchorIdx = activeStops.findIndex((s) => s.stopIndex === locked.anchorStop.stopIndex);
        if (anchorIdx === -1) {
          allCanBoard = false;
          break;
        }
        boardOptionsPerRider.push([anchorIdx]);
        continue;
      }
      if (rider.excludedTripIds?.includes(rt.trip.id)) {
        allCanBoard = false;
        break;
      }
      const indices: number[] = [];
      for (let i = 0; i < activeStops.length; i++) {
        const s = activeStops[i]!;
        if (
          s.stationId === rider.origin &&
          s.departureSec >= rider.earliestDepartureSec &&
          s.departureSec <= rider.earliestDepartureSec + searchWindowSec
        ) {
          // If destination is absent and we're not at a hint, avoid terminal boarding only
          // when someone else needs to reach this stop (allow if i < activeStops.length - 1 or all board at same stop).
          indices.push(i);
        }
      }
      if (indices.length === 0) {
        allCanBoard = false;
        break;
      }
      boardOptionsPerRider.push(indices);
    }
    if (!allCanBoard) continue;

    // Usually each station appears once per trip (at most twice for SFIA reversal).
    // Pick earliest valid boarding stop per rider (or latest non-terminal if SFIA duplicate).
    const chosenBoardIdx = boardOptionsPerRider.map((opts) => opts[0]!);
    const maxBoardIdx = Math.max(...chosenBoardIdx);

    let destIdx: number | null = null;
    if (params.destination) {
      for (let k = maxBoardIdx + 1; k < activeStops.length; k++) {
        if (activeStops[k]!.stationId === params.destination) {
          destIdx = k;
          break;
        }
      }
      if (destIdx === null) continue;
    }

    let meetIdx = maxBoardIdx;
    if (params.nexusHint) {
      const hintIdx = activeStops.findIndex(
        (s, idx) =>
          idx >= maxBoardIdx &&
          (destIdx === null || idx <= destIdx) &&
          s.stationId === params.nexusHint,
      );
      if (hintIdx === -1) continue;
      if (params.destination === undefined) {
        // Without a destination, require boarding/meeting at nexusHint
        meetIdx = hintIdx;
      } else {
        // With a destination, either riders converge at nexusHint or stay on train through nexusHint
        meetIdx = activeStops[maxBoardIdx]!.stationId === params.nexusHint ? maxBoardIdx : hintIdx;
      }
    }

    const meetStop = activeStops[meetIdx]!;
    const endIdx = destIdx ?? meetIdx;
    const endStop = activeStops[endIdx]!;

    // Avoid invalid reverse-order legs if a rider boarded at endIdx with destination === null
    const drafts = riders.map((rider, rIdx) => {
      const bIdx = chosenBoardIdx[rIdx]!;
      const boardStop = activeStops[bIdx]!;
      const targetIdx = Math.max(bIdx, endIdx);
      const locked = lockedByRider[rIdx];
      const legOriginStopIdx = locked
        ? findLockedOriginStopIndex(locked, rider.origin)
        : boardStop.stopIndex;
      const sharedLeg = buildTripLeg(rt, legOriginStopIdx, activeStops[targetIdx]!.stopIndex);
      const finalArrivalSec =
        params.destination !== undefined ? endStop.arrivalSec : meetStop.departureSec;
      return {
        rider,
        approachLegs: [],
        approachTransfers: [],
        sharedLeg,
        legs: [sharedLeg],
        transfers: [],
        departureSec: sharedLeg.departureSec,
        arrivalAtMeetSec: meetStop.departureSec,
        finalArrivalSec,
        meetWaitSec: 0,
      };
    });

    if (
      drafts.some((d) =>
        hasClosedSkippedStretch(rt.stops, d.sharedLeg.originStopIndex, d.sharedLeg.destinationStopIndex),
      )
    ) {
      continue;
    }

    consider(
      scoreAndFinalizeSync(
        index,
        "same-train",
        meetStop.stationId,
        rt.trip.id,
        rt.route.lineId,
        meetStop.departureSec,
        params.destination ?? null,
        request,
        drafts,
      ),
    );
  }

  // ---- Candidate Family B: nexus-board ------------------------------------
  const reverseMemo = new Map<string, Array<{ upper: number; pareto: TripLeg[][] }>>();
  const queryFeederPareto = (
    rider: NormalizedRider,
    riderIdx: number,
    nexusId: StationId,
    upperArrSec: number,
  ): TripLeg[][] => {
    const earliestReach = reachableByRider[riderIdx]!.get(nexusId);
    if (earliestReach === undefined || earliestReach > upperArrSec) {
      return [];
    }
    const locked = lockedByRider[riderIdx];
    const key = `${rider.id}|${nexusId}`;
    const cachedList = reverseMemo.get(key);
    if (cachedList) {
      for (const entry of cachedList) {
        if (entry.upper === upperArrSec) {
          return entry.pareto;
        }
        if (entry.upper > upperArrSec) {
          if (entry.pareto.length === 0) {
            return [];
          }
          const allFit = entry.pareto.every(
            (legs) => legs[legs.length - 1]!.arrivalSec <= upperArrSec,
          );
          if (allFit) {
            return entry.pareto;
          }
        }
      }
    }
    const pareto = locked
      ? buildLockedFeederPareto(
          index,
          activeTrips,
          locked,
          rider.origin,
          nexusId,
          upperArrSec,
          maxTransfersPerRider,
        )
      : findLatestDeparturePareto(
          index,
          filterActiveTripsForRider(rider),
          rider.origin,
          nexusId,
          rider.earliestDepartureSec,
          upperArrSec,
          maxTransfersPerRider,
          BUS_XFER_OPTS,
        );
    if (cachedList) {
      cachedList.push({ upper: upperArrSec, pareto });
    } else {
      reverseMemo.set(key, [{ upper: upperArrSec, pareto }]);
    }
    return pareto;
  };

  interface NexusBoardSlot {
    rt: ResolvedTrip;
    activeStops: ResolvedStop[];
    mIdx: number;
    destStopIdx: number;
    directBoardIdxPerRider: number[];
    finalArr: number;
    lowerBoundScore: number;
    tailExtraLegs: TripLeg[];
    tailExtraTransfers: TripTransfer[];
  }

  const activeTripMap = new Map<string, { rt: ResolvedTrip; activeStops: ResolvedStop[] }>();
  for (const rt of activeTrips) {
    const activeStops = rt.stops.filter((s) => !s.skipped);
    if (activeStops.length >= 2) {
      activeTripMap.set(rt.trip.id, { rt, activeStops });
    }
  }

  const computeDirectBoardIdxPerRider = (
    rt: ResolvedTrip,
    activeStops: ResolvedStop[],
    mIdx: number,
  ): number[] =>
    riders.map((rider, rIdx) => {
      const locked = lockedByRider[rIdx];
      if (locked) {
        if (rt.trip.id !== locked.rt.trip.id) return -1;
        const idx = activeStops.findIndex((s) => s.stopIndex === locked.anchorStop.stopIndex);
        return idx !== -1 && idx <= mIdx ? idx : -1;
      }
      if (rider.excludedTripIds?.includes(rt.trip.id)) return -1;
      for (let i = 0; i <= mIdx; i++) {
        const s = activeStops[i]!;
        if (
          s.stationId === rider.origin &&
          s.departureSec >= rider.earliestDepartureSec &&
          s.departureSec <= rider.earliestDepartureSec + searchWindowSec
        ) {
          return i;
        }
      }
      return -1;
    });

  const boardSlots: NexusBoardSlot[] = [];

  for (const { rt, activeStops } of activeTripMap.values()) {
    let destStopIdx = activeStops.length - 1;
    if (params.destination) {
      let found = -1;
      for (let k = 1; k < activeStops.length; k++) {
        if (activeStops[k]!.stationId === params.destination) {
          found = k;
          break;
        }
      }
      if (found === -1) continue;
      destStopIdx = found;
    }

    const endLimitIdx = params.destination ? destStopIdx - 1 : activeStops.length - 1;
    for (let mIdx = 0; mIdx <= endLimitIdx; mIdx++) {
      const meetStop = activeStops[mIdx]!;
      const nexusId = meetStop.stationId;
      if (!candidateNexusSet.has(nexusId)) continue;
      if (meetStop.departureSec < minOriginDep) continue;
      if (meetStop.departureSec > maxOriginDep + searchWindowSec + 3600) continue;

      // Without an explicit destination, only consider nexus-board on `rt` if at
      // least one rider actually starts on `rt` (before/at meetStop) so there is a real shared train.
      const directBoardIdxPerRider = computeDirectBoardIdxPerRider(rt, activeStops, mIdx);

      const hasRiderAlreadyOnShared = directBoardIdxPerRider.some((idx) => idx !== -1);
      if (!params.destination && !hasRiderAlreadyOnShared) {
        continue;
      }

      // Skip if every rider can ride `rt` directly (covered by same-train)
      if (directBoardIdxPerRider.every((idx) => idx !== -1)) {
        continue;
      }
      // If someone already starts at the final destination, prefer nexus-meet at destination
      // instead of routing that rider out-and-back via an intermediate transfer station.
      if (
        params.destination &&
        !params.nexusHint &&
        riders.some((_, i) => effectiveAnchorStation(i) === params.destination)
      ) {
        continue;
      }

      // Quick reachability pruning before querying reverse RAPTOR
      let allPotentiallyReachable = true;
      for (let rIdx = 0; rIdx < riders.length; rIdx++) {
        if (directBoardIdxPerRider[rIdx] !== -1) continue;
        const earliestReach = reachableByRider[rIdx]!.get(nexusId);
        if (earliestReach === undefined || earliestReach > meetStop.departureSec) {
          allPotentiallyReachable = false;
          break;
        }
      }
      if (!allPotentiallyReachable) continue;

      const finalArr = params.destination
        ? activeStops[destStopIdx]!.arrivalSec
        : meetStop.departureSec;
      const lowerBoundScore = Math.round(
        riders.reduce((s, r) => s + (finalArr - r.earliestDepartureSec), 0) / riders.length,
      );
      boardSlots.push({
        rt,
        activeStops,
        mIdx,
        destStopIdx,
        directBoardIdxPerRider,
        finalArr,
        lowerBoundScore,
        tailExtraLegs: [],
        tailExtraTransfers: [],
      });
    }
  }

  // Multi-leg shared tails from meeting station to destination (e.g., WDUB + WARM -> BAYF -> MCAR -> NCON)
  if (params.destination !== undefined) {
    const multiSharedNexuses: StationId[] = [];
    if (params.nexusHint) {
      if (
        params.nexusHint !== params.destination &&
        reachableByRider.every((m) => m.has(params.nexusHint!))
      ) {
        multiSharedNexuses.push(params.nexusHint);
      }
    } else {
      for (const n of candidateNexusSet) {
        if (n !== params.destination && reachableByRider.every((m) => m.has(n))) {
          multiSharedNexuses.push(n);
        }
      }
    }

    const seenSlots = new Set<string>(
      boardSlots.map((s) => `${s.rt.trip.id}|${s.mIdx}|${s.destStopIdx}|0`),
    );

    for (const nexusId of multiSharedNexuses) {
      const earliestAllAtNexus = Math.max(
        ...riders.map((_, idx) => reachableByRider[idx]!.get(nexusId) ?? Infinity),
      );
      if (!Number.isFinite(earliestAllAtNexus)) continue;
      const tails = planTrip(data, overlay, {
        origin: nexusId,
        destination: params.destination,
        serviceDate: params.serviceDate,
        timeSec: earliestAllAtNexus,
        mode: "departAt",
        maxTransfers: Math.max(1, maxTransfersPerRider),
        maxResults: 4,
        searchWindowSec,
        fareCategory,
        includeBus,
        minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
      });

      for (const tail of tails) {
        if (tail.legs.length < 2) continue;
        const firstLeg = tail.legs[0]!;
        const activeEntry = activeTripMap.get(firstLeg.tripId);
        if (!activeEntry) continue;
        const { rt, activeStops } = activeEntry;
        const mIdx = activeStops.findIndex(
          (s) => s.stopIndex === firstLeg.originStopIndex && s.stationId === nexusId,
        );
        const legEndIdx = activeStops.findIndex(
          (s) => s.stopIndex === firstLeg.destinationStopIndex,
        );
        if (mIdx === -1 || legEndIdx <= mIdx) continue;
        if (
          !params.nexusHint &&
          riders.some((_, i) => effectiveAnchorStation(i) === params.destination)
        ) {
          continue;
        }

        const meetStop = activeStops[mIdx]!;
        if (meetStop.departureSec < minOriginDep) continue;
        if (meetStop.departureSec > maxOriginDep + searchWindowSec + 3600) continue;

        const directBoardIdxPerRider = computeDirectBoardIdxPerRider(rt, activeStops, mIdx);
        let allPotentiallyReachable = true;
        for (let rIdx = 0; rIdx < riders.length; rIdx++) {
          if (directBoardIdxPerRider[rIdx] !== -1) continue;
          const earliestReach = reachableByRider[rIdx]!.get(nexusId);
          if (earliestReach === undefined || earliestReach > meetStop.departureSec) {
            allPotentiallyReachable = false;
            break;
          }
        }
        if (!allPotentiallyReachable) continue;

        const finalArr = tail.arrivalSec;
        const tailKey = tail.legs
          .slice(1)
          .map((l) => l.tripId)
          .join(",");
        const dedupeKey = `${rt.trip.id}|${mIdx}|${legEndIdx}|${tailKey}`;
        if (seenSlots.has(dedupeKey)) continue;
        seenSlots.add(dedupeKey);

        const lowerBoundScore = Math.round(
          riders.reduce((s, r) => s + (finalArr - r.earliestDepartureSec), 0) / riders.length,
        );
        boardSlots.push({
          rt,
          activeStops,
          mIdx,
          destStopIdx: legEndIdx,
          directBoardIdxPerRider,
          finalArr,
          lowerBoundScore,
          tailExtraLegs: tail.legs.slice(1),
          tailExtraTransfers: tail.transfers,
        });
      }
    }
  }

  boardSlots.sort((a, b) => a.lowerBoundScore - b.lowerBoundScore);

  for (const slot of boardSlots) {
    if (
      bestFastest !== null &&
      slot.lowerBoundScore > (bestFastest as SyncItinerary).scoreSec &&
      bestMeetAsap !== null &&
      Math.max(0, slot.activeStops[slot.mIdx]!.departureSec - minOriginDep) >
        computeMeetAsapScore(bestMeetAsap as SyncItinerary)
    ) {
      continue;
    }

    const {
      rt,
      activeStops,
      mIdx,
      destStopIdx,
      directBoardIdxPerRider,
      finalArr,
      tailExtraLegs,
      tailExtraTransfers,
    } = slot;
    const meetStop = activeStops[mIdx]!;
    const nexusId = meetStop.stationId;

    const riderDrafts: Array<{
      rider: NormalizedRider;
      approachLegs: TripLeg[];
      approachTransfers: TripTransfer[];
      sharedLeg: TripLeg | null;
      legs: TripLeg[];
      transfers: TripTransfer[];
      departureSec: number;
      arrivalAtMeetSec: number;
      finalArrivalSec: number;
      meetWaitSec: number;
    }> = [];

    let candidateValid = true;
    for (let rIdx = 0; rIdx < riders.length; rIdx++) {
      const rider = riders[rIdx]!;
      const directIdx = directBoardIdxPerRider[rIdx]!;

      if (directIdx !== -1) {
        const boardStop = activeStops[directIdx]!;
        const legEndIdx = params.destination ? destStopIdx : mIdx;
        const locked = lockedByRider[rIdx];
        const legOriginStopIdx = locked
          ? findLockedOriginStopIndex(locked, rider.origin)
          : boardStop.stopIndex;
        const sharedLeg = buildTripLeg(rt, legOriginStopIdx, activeStops[legEndIdx]!.stopIndex);
        riderDrafts.push({
          rider,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg,
          legs: [sharedLeg, ...tailExtraLegs],
          transfers: [...tailExtraTransfers],
          departureSec: sharedLeg.departureSec,
          arrivalAtMeetSec: meetStop.arrivalSec,
          finalArrivalSec: finalArr,
          meetWaitSec: 0,
        });
        continue;
      }

      // Rider needs a feeder itinerary from rider.origin (or locked anchor) -> nexusId to board `rt` at `meetStop`
      const locked = lockedByRider[rIdx];
      if (
        lockedServesDestination(locked) &&
        rt.route.lineId === locked!.rt.route.lineId &&
        rt.route.directionId === locked!.rt.route.directionId
      ) {
        candidateValid = false;
        break;
      }
      if (!params.nexusHint && !locked && params.destination) {
        const endIdx = tailExtraLegs.length > 0 ? destStopIdx : destStopIdx - 1;
        let servesDownstreamOrigin = false;
        for (let idx = mIdx + 1; idx <= endIdx; idx++) {
          const stop = activeStops[idx];
          if (
            stop &&
            stop.stationId === rider.origin &&
            stop.departureSec >= rider.earliestDepartureSec &&
            stop.departureSec <= rider.earliestDepartureSec + searchWindowSec
          ) {
            servesDownstreamOrigin = true;
            break;
          }
        }
        if (servesDownstreamOrigin) {
          candidateValid = false;
          break;
        }
      }
      if (!locked && rider.origin === nexusId) {
        if (
          rider.excludedTripIds?.includes(rt.trip.id) ||
          meetStop.departureSec < rider.earliestDepartureSec ||
          meetStop.departureSec > rider.earliestDepartureSec + searchWindowSec
        ) {
          candidateValid = false;
          break;
        }
        // Starts right at nexusId and boards `rt` directly
        const legEndIdx = params.destination ? destStopIdx : mIdx;
        const sharedLeg = buildTripLeg(rt, meetStop.stopIndex, activeStops[legEndIdx]!.stopIndex);
        riderDrafts.push({
          rider,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg,
          legs: [sharedLeg, ...tailExtraLegs],
          transfers: [...tailExtraTransfers],
          departureSec: meetStop.departureSec,
          arrivalAtMeetSec: meetStop.departureSec,
          finalArrivalSec: finalArr,
          meetWaitSec: 0,
        });
        continue;
      }

      if (locked && locked.anchorStop.stationId === nexusId) {
        if (locked.anchorStop.stationId === rider.origin) {
          candidateValid = false;
          break;
        }
        const minXfer = getTransferTimeSec(
          index,
          locked.anchorStop.platformStopId,
          meetStop.platformStopId,
          locked.rt.route.routeId,
          rt.route.routeId,
          BUS_XFER_OPTS,
        );
        const wait = meetStop.departureSec - locked.anchorStop.arrivalSec;
        if (
          minXfer === null ||
          wait < minXfer ||
          (!allowRelaxedPadding && (wait < minPaddingSec || wait > maxPaddingSec))
        ) {
          candidateValid = false;
          break;
        }
        const legEndIdx = params.destination ? destStopIdx : mIdx;
        const sharedLeg = buildTripLeg(rt, meetStop.stopIndex, activeStops[legEndIdx]!.stopIndex);
        const lockedApproachLeg = buildLockedAnchorLeg(locked, rider.origin);
        const meetXfer = buildTripTransfer(
          index,
          {
            destinationStationId: nexusId,
            destinationPlatformStopId: locked.anchorStop.platformStopId,
            destinationPlatformCode: locked.anchorStop.platformCode,
            routeId: locked.rt.route.routeId,
            arrivalSec: locked.anchorStop.arrivalSec,
            arrivalDelaySec: locked.anchorStop.arrivalDelaySec,
          },
          sharedLeg,
          BUS_XFER_OPTS,
        )!;
        if (lockedApproachLeg) {
          riderDrafts.push({
            rider,
            approachLegs: [lockedApproachLeg],
            approachTransfers: [],
            sharedLeg,
            legs: [lockedApproachLeg, sharedLeg, ...tailExtraLegs],
            transfers: [meetXfer, ...tailExtraTransfers],
            departureSec: lockedApproachLeg.departureSec,
            arrivalAtMeetSec: lockedApproachLeg.arrivalSec,
            finalArrivalSec: finalArr,
            meetWaitSec: wait,
          });
        } else {
          riderDrafts.push({
            rider,
            approachLegs: [],
            approachTransfers: [],
            sharedLeg,
            legs: [sharedLeg, ...tailExtraLegs],
            transfers: [meetXfer, ...tailExtraTransfers],
            departureSec: locked.anchorStop.arrivalSec,
            arrivalAtMeetSec: locked.anchorStop.arrivalSec,
            finalArrivalSec: finalArr,
            meetWaitSec: wait,
          });
        }
        continue;
      }

      if (locked && locked.anchorStop.stationId !== nexusId) {
        let bestUpstream: {
          uStop: ResolvedStop;
          lStop: ResolvedStop;
        } | null = null;
        const origStopIdx = findLockedOriginStopIndex(locked, rider.origin);
        for (const lStop of locked.stops) {
          if (lStop.stopIndex <= origStopIdx) continue;
          for (let uIdx = 0; uIdx < mIdx; uIdx++) {
            const uStop = activeStops[uIdx]!;
            if (uStop.stationId !== lStop.stationId) continue;
            const minXfer = getTransferTimeSec(
              index,
              lStop.platformStopId,
              uStop.platformStopId,
              locked.rt.route.routeId,
              rt.route.routeId,
              BUS_XFER_OPTS,
            );
            const wait = uStop.departureSec - lStop.arrivalSec;
            if (
              minXfer === null ||
              wait < minXfer ||
              (!allowRelaxedPadding && (wait < minPaddingSec || wait > maxPaddingSec))
            ) {
              continue;
            }
            bestUpstream = { uStop, lStop };
            break;
          }
          if (bestUpstream) break;
        }
        if (bestUpstream) {
          const { uStop, lStop } = bestUpstream;
          const legEndIdx = params.destination ? destStopIdx : mIdx;
          const sharedLeg = buildTripLeg(rt, uStop.stopIndex, activeStops[legEndIdx]!.stopIndex);
          const lockedApproachLeg =
            lStop.stopIndex > origStopIdx
              ? buildTripLeg(locked.rt, origStopIdx, lStop.stopIndex)
              : lStop.stopIndex === locked.anchorStop.stopIndex
                ? buildLockedAnchorLeg(locked, rider.origin)
                : null;
          const xferAtU = buildTripTransfer(
            index,
            {
              destinationStationId: uStop.stationId,
              destinationPlatformStopId: lStop.platformStopId,
              destinationPlatformCode: lStop.platformCode,
              routeId: locked.rt.route.routeId,
              arrivalSec: lStop.arrivalSec,
              arrivalDelaySec: lStop.arrivalDelaySec,
            },
            sharedLeg,
            BUS_XFER_OPTS,
          )!;
          riderDrafts.push({
            rider,
            approachLegs: lockedApproachLeg ? [lockedApproachLeg] : [],
            approachTransfers: [],
            sharedLeg,
            legs: lockedApproachLeg
              ? [lockedApproachLeg, sharedLeg, ...tailExtraLegs]
              : [sharedLeg, ...tailExtraLegs],
            transfers: [xferAtU, ...tailExtraTransfers],
            departureSec: lockedApproachLeg ? lockedApproachLeg.departureSec : lStop.arrivalSec,
            arrivalAtMeetSec: meetStop.arrivalSec,
            finalArrivalSec: finalArr,
            meetWaitSec: 0,
          });
          continue;
        }
      }

      // 1. Ideal padding query: arrive <= meetStop.departureSec - minPaddingSec
      const riderFloorSec = locked ? locked.anchorStop.arrivalSec : rider.earliestDepartureSec;
      const feederOrigin = locked ? locked.anchorStop.stationId : rider.origin;
      const idealUpper = meetStop.departureSec - minPaddingSec;
      const feederCandidates: Array<{
        approachLegs: TripLeg[];
        approachTransfers: TripTransfer[];
        minTransferToSharedSec: number;
        waitAtSharedSec: number;
        feederScore: number;
      }> = [];

      const evalParetoList = (paretoList: TripLeg[][]) => {
        for (const legs of paretoList) {
          const built = buildFeederPlanFromLegs(
            index,
            params.serviceDate,
            feederOrigin,
            nexusId,
            legs,
            fareCategory,
            meetStop,
            rt,
          );
          if (!built) continue;
          if (
            !allowRelaxedPadding &&
            (built.waitAtSharedSec < minPaddingSec || built.waitAtSharedSec > maxPaddingSec)
          ) {
            continue;
          }
          const firstDep = built.approachLegs[0]!.departureSec;
          const originWait = locked ? 0 : Math.max(0, firstDep - rider.earliestDepartureSec);
          const internalWait = built.approachTransfers.reduce((s, x) => s + x.waitSec, 0);
          const padPen = computePaddingPenalty(
            "nexus-board",
            [built.waitAtSharedSec],
            0,
            [true],
            minPaddingSec,
            maxPaddingSec,
          ).penaltySec;
          const feederScore =
            0.35 * (originWait + internalWait + built.waitAtSharedSec) +
            built.approachTransfers.length * 60 +
            padPen;
          feederCandidates.push({ ...built, feederScore });
        }
      };

      if (idealUpper >= riderFloorSec) {
        evalParetoList(queryFeederPareto(rider, rIdx, nexusId, idealUpper));
      }

      const hasInWindowFeeder = feederCandidates.some(
        (f) => f.waitAtSharedSec >= minPaddingSec && f.waitAtSharedSec <= maxPaddingSec,
      );
      if (allowRelaxedPadding && !hasInWindowFeeder) {
        // Fallback: allow tighter arrival right up to meetStop.departureSec (still >= minTransferSec)
        evalParetoList(queryFeederPareto(rider, rIdx, nexusId, meetStop.departureSec));
      }

      if (feederCandidates.length === 0) {
        candidateValid = false;
        break;
      }

      feederCandidates.sort((a, b) => a.feederScore - b.feederScore);
      const bestFeeder = feederCandidates[0]!;
      const lastApproach = bestFeeder.approachLegs[bestFeeder.approachLegs.length - 1]!;
      const legEndIdx = params.destination ? destStopIdx : mIdx;
      const sharedLeg = buildTripLeg(rt, meetStop.stopIndex, activeStops[legEndIdx]!.stopIndex);
      const meetXfer = buildTripTransfer(index, lastApproach, sharedLeg, BUS_XFER_OPTS)!;
      riderDrafts.push({
        rider,
        approachLegs: bestFeeder.approachLegs,
        approachTransfers: bestFeeder.approachTransfers,
        sharedLeg,
        legs: [...bestFeeder.approachLegs, sharedLeg, ...tailExtraLegs],
        transfers: [...bestFeeder.approachTransfers, meetXfer, ...tailExtraTransfers],
        departureSec: bestFeeder.approachLegs[0]!.departureSec,
        arrivalAtMeetSec: lastApproach.arrivalSec,
        finalArrivalSec: finalArr,
        meetWaitSec: bestFeeder.waitAtSharedSec,
      });
    }

    if (!candidateValid) continue;
    const hasBlockedLeg = riderDrafts.some((draft, rIdx) => {
      if (
        draft.sharedLeg &&
        hasClosedSkippedStretch(
          rt.stops,
          draft.sharedLeg.originStopIndex,
          draft.sharedLeg.destinationStopIndex,
        )
      ) {
        return true;
      }
      const locked = lockedByRider[rIdx];
      return Boolean(
        locked &&
          draft.legs.some(
            (l) =>
              l.tripId === locked.rt.trip.id &&
              hasClosedSkippedStretch(locked.rt.stops, l.originStopIndex, l.destinationStopIndex),
          ),
      );
    });
    if (hasBlockedLeg) continue;

    consider(
      scoreAndFinalizeSync(
        index,
        "nexus-board",
        nexusId,
        rt.trip.id,
        rt.route.lineId,
        meetStop.departureSec,
        params.destination ?? null,
        request,
        riderDrafts,
      ),
    );
  }

  // ---- Candidate Family C: nexus-meet (meet at a nexus station) ----------
  const allowNexusMeet =
    params.destination === undefined ||
    params.nexusHint === undefined ||
    params.nexusHint === params.destination;
  const runNexusMeet =
    allowNexusMeet &&
    (params.destination === undefined || (bestFastest === null && bestMeetAsap === null));
  if (runNexusMeet) {
    const meetNexuses: StationId[] = [];
    if (params.destination !== undefined && !params.nexusHint) {
      meetNexuses.push(params.destination);
    } else {
      for (const n of candidateNexusSet) {
        if (reachableByRider.every((m) => m.has(n))) {
          meetNexuses.push(n);
        }
      }
    }

    for (const nexusId of meetNexuses) {
      const minPossibleMeet = Math.max(
        ...riders.map((_, idx) => reachableByRider[idx]!.get(nexusId) ?? Infinity),
      );
      if (Number.isFinite(minPossibleMeet)) {
        const lowerBound = Math.round(
          riders.reduce((s, r) => s + (minPossibleMeet - r.earliestDepartureSec), 0) /
            riders.length,
        );
        if (
          bestFastest !== null &&
          lowerBound > (bestFastest as SyncItinerary).scoreSec &&
          bestMeetAsap !== null &&
          Math.max(0, minPossibleMeet - minOriginDep) >
            computeMeetAsapScore(bestMeetAsap as SyncItinerary)
        ) {
          continue;
        }
      }

      const optionsPerRider: TripItinerary[][] = [];
      let viable = true;

      for (let rIdx = 0; rIdx < riders.length; rIdx++) {
        const rider = riders[rIdx]!;
        const locked = lockedByRider[rIdx];
        if (locked) {
          if (locked.anchorStop.stationId === nexusId) {
            optionsPerRider.push([
              {
                origin: nexusId,
                destination: nexusId,
                serviceDate: params.serviceDate,
                legs: [],
                transfers: [],
                departureSec: locked.anchorStop.arrivalSec,
                arrivalSec: locked.anchorStop.arrivalSec,
                durationSec: 0,
                transferCount: 0,
                fareCents: 0,
                fareCategory: String(fareCategory),
              },
            ]);
            continue;
          }
          const isSameLineRedundant = (sub: TripItinerary): boolean => {
            const firstSub = sub.legs[0];
            return Boolean(
              firstSub &&
              firstSub.lineId === locked.rt.route.lineId &&
              firstSub.directionId === locked.rt.route.directionId &&
              locked.stops.some((s) => s.stationId === firstSub.destinationStationId),
            );
          };
          const lockedItins: TripItinerary[] = [];
          const origStopIdx = findLockedOriginStopIndex(locked, rider.origin);
          if (
            maxTransfersPerRider >= 1 &&
            locked.anchorStop.stationId !== rider.origin &&
            index.stationById.get(locked.anchorStop.stationId)?.isTransfer
          ) {
            const subFromAnchor = planTrip(data, overlay, {
              origin: locked.anchorStop.stationId,
              destination: nexusId,
              serviceDate: params.serviceDate,
              timeSec: locked.anchorStop.arrivalSec,
              mode: "departAt",
              maxTransfers: maxTransfersPerRider - 1,
              maxResults: 3,
              searchWindowSec,
              fareCategory,
              includeBus,
              minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
            });
            for (const sub of subFromAnchor) {
              if (sub.legs.length === 0 || isSameLineRedundant(sub)) continue;
              const firstSub = sub.legs[0]!;
              const minXfer = getTransferTimeSec(
                index,
                locked.anchorStop.platformStopId,
                firstSub.originPlatformStopId,
                locked.rt.route.routeId,
                firstSub.routeId,
                BUS_XFER_OPTS,
              );
              if (
                minXfer !== null &&
                firstSub.departureSec - locked.anchorStop.arrivalSec >= minXfer
              ) {
                const lockedAnchorLeg = buildLockedAnchorLeg(locked, rider.origin);
                if (lockedAnchorLeg) {
                  const fullItin = assembleItinerary(
                    index,
                    params.serviceDate,
                    rider.origin,
                    nexusId,
                    [lockedAnchorLeg, ...sub.legs],
                    fareCategory,
                    BUS_XFER_OPTS,
                  );
                  if (fullItin) lockedItins.push(fullItin);
                } else {
                  lockedItins.push(sub);
                }
              }
            }
          }
          for (let i = 1; i < locked.stops.length; i++) {
            const exitStop = locked.stops[i]!;
            const lockedLeg = buildTripLeg(locked.rt, origStopIdx, exitStop.stopIndex);
            if (
              hasClosedSkippedStretch(
                locked.rt.stops,
                lockedLeg.originStopIndex,
                lockedLeg.destinationStopIndex,
              )
            ) {
              continue;
            }
            if (exitStop.stationId === nexusId) {
              const directItin = assembleItinerary(
                index,
                params.serviceDate,
                rider.origin,
                nexusId,
                [lockedLeg],
                fareCategory,
                BUS_XFER_OPTS,
              );
              if (directItin) lockedItins.push(directItin);
              continue;
            }
            if (
              maxTransfersPerRider < 1 ||
              !index.stationById.get(exitStop.stationId)?.isTransfer
            ) {
              continue;
            }
            const subTrips = planTrip(data, overlay, {
              origin: exitStop.stationId,
              destination: nexusId,
              serviceDate: params.serviceDate,
              timeSec: exitStop.arrivalSec,
              mode: "departAt",
              maxTransfers: maxTransfersPerRider - 1,
              maxResults: 3,
              searchWindowSec,
              fareCategory,
              includeBus,
              minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
            });
            for (const sub of subTrips) {
              if (sub.legs.length === 0 || isSameLineRedundant(sub)) continue;
              const minXfer = getTransferTimeSec(
                index,
                lockedLeg.destinationPlatformStopId,
                sub.legs[0]!.originPlatformStopId,
                lockedLeg.routeId,
                sub.legs[0]!.routeId,
                BUS_XFER_OPTS,
              );
              if (minXfer === null || sub.legs[0]!.departureSec - lockedLeg.arrivalSec < minXfer) {
                continue;
              }
              const fullItin = assembleItinerary(
                index,
                params.serviceDate,
                rider.origin,
                nexusId,
                [lockedLeg, ...sub.legs],
                fareCategory,
                BUS_XFER_OPTS,
              );
              if (fullItin) lockedItins.push(fullItin);
            }
          }
          if (lockedItins.length === 0) {
            viable = false;
            break;
          }
          lockedItins.sort((a, b) => a.arrivalSec - b.arrivalSec);
          optionsPerRider.push(lockedItins.slice(0, 6));
          continue;
        }

        if (rider.origin === nexusId) {
          // Synthetic zero-leg stay-at-nexus placeholder
          optionsPerRider.push([
            {
              origin: nexusId,
              destination: nexusId,
              serviceDate: params.serviceDate,
              legs: [],
              transfers: [],
              departureSec: rider.earliestDepartureSec,
              arrivalSec: rider.earliestDepartureSec,
              durationSec: 0,
              transferCount: 0,
              fareCents: 0,
              fareCategory: String(fareCategory),
            },
          ]);
          continue;
        }
        const trips = planTrip(data, overlayForRider(rider), {
          origin: rider.origin,
          destination: nexusId,
          serviceDate: params.serviceDate,
          timeSec: rider.earliestDepartureSec,
          mode: "departAt",
          maxTransfers: maxTransfersPerRider,
          maxResults: 6,
          searchWindowSec,
          fareCategory,
          includeBus,
          minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC,
        });
        if (trips.length === 0) {
          viable = false;
          break;
        }
        optionsPerRider.push(trips);
      }
      if (!viable) continue;

      // Use every non-stationary rider's itinerary arrival time as an anchor meet time
      const anchorTimes = new Set<number>();
      for (let rIdx = 0; rIdx < riders.length; rIdx++) {
        const curStn = lockedByRider[rIdx]?.anchorStop.stationId ?? riders[rIdx]!.origin;
        if (curStn === nexusId) continue;
        for (const opt of optionsPerRider[rIdx]!) {
          anchorTimes.add(opt.arrivalSec);
        }
      }
      if (anchorTimes.size === 0) {
        anchorTimes.add(Math.max(...riders.map((r) => r.earliestDepartureSec)));
      }

      for (const anchorArr of anchorTimes) {
        const chosenOpts: TripItinerary[] = [];
        for (let rIdx = 0; rIdx < riders.length; rIdx++) {
          const opts = optionsPerRider[rIdx]!;
          const curStn = lockedByRider[rIdx]?.anchorStop.stationId ?? riders[rIdx]!.origin;
          if (curStn === nexusId) {
            chosenOpts.push(opts[0]!);
            continue;
          }
          // Prefer closest arrival <= anchorArr, else closest overall
          let bestOpt = opts[0]!;
          let bestPenalty = Infinity;
          for (const opt of opts) {
            const diff = anchorArr - opt.arrivalSec;
            const pen = diff >= 0 ? diff : Math.abs(diff) * 2 + 120;
            if (pen < bestPenalty) {
              bestPenalty = pen;
              bestOpt = opt;
            }
          }
          chosenOpts.push(bestOpt);
        }

        const meetTimeSec = Math.max(...chosenOpts.map((o) => o.arrivalSec));
        const minArr = Math.min(...chosenOpts.map((o) => o.arrivalSec));
        const spread = meetTimeSec - minArr;
        if (!allowRelaxedPadding && spread > maxPaddingSec) {
          continue;
        }

        const drafts = riders.map((rider, rIdx) => {
          const opt = chosenOpts[rIdx]!;
          const arrAtMeet = opt.arrivalSec;
          return {
            rider,
            approachLegs: opt.legs,
            approachTransfers: opt.transfers,
            sharedLeg: null,
            legs: opt.legs,
            transfers: opt.transfers,
            departureSec: opt.departureSec,
            arrivalAtMeetSec: arrAtMeet,
            finalArrivalSec: meetTimeSec,
            meetWaitSec: Math.max(0, meetTimeSec - arrAtMeet),
          };
        });

        consider(
          scoreAndFinalizeSync(
            index,
            "nexus-meet",
            nexusId,
            null,
            null,
            meetTimeSec,
            params.destination ?? null,
            request,
            drafts,
          ),
        );
      }
    }
  }

  const finalFastest = bestFastest ?? fallbackFastest;
  const finalMeetAsap = bestMeetAsap ?? fallbackMeetAsap;
  let winner: SyncItinerary | null = null;
  if (finalFastest || finalMeetAsap) {
    if (!params.destination) {
      winner = finalFastest ?? finalMeetAsap;
    } else if (request.priority !== "fastest") {
      winner = finalMeetAsap ?? finalFastest;
    } else {
      const fast = finalFastest as SyncItinerary | null;
      const asap = finalMeetAsap as SyncItinerary | null;
      if (fast && asap) {
        const fastFinal = Math.max(...fast.riders.map((r) => r.finalArrivalSec));
        const asapFinal = Math.max(...asap.riders.map((r) => r.finalArrivalSec));
        winner = fastFinal < asapFinal ? fast : asap;
      } else {
        winner = fast ?? asap;
      }
    }
  }
  if (!winner) return null;

  let nextBackupMeetTimeSec: number | null = null;
  for (const opt of backupMap.values()) {
    if (opt.meetTimeSec <= winner.meetTimeSec) continue;
    const isDistinct = winner.sharedTripId
      ? opt.sharedTripId !== winner.sharedTripId
      : opt.meetTimeSec >= winner.meetTimeSec + 180;
    if (!isDistinct) continue;
    if (nextBackupMeetTimeSec === null || opt.meetTimeSec < nextBackupMeetTimeSec) {
      nextBackupMeetTimeSec = opt.meetTimeSec;
    }
  }
  if (nextBackupMeetTimeSec === null && winner.sharedTripId) {
    const sharedTrip = index.tripById.get(winner.sharedTripId);
    const sharedRoute = sharedTrip ? index.routeById.get(sharedTrip.routeId) : undefined;
    if (sharedRoute) {
      const cue = computeDepartureCorridorCueWithIndex(index, overlay, {
        stationId: winner.meetStationId,
        serviceDate: params.serviceDate,
        lineId: sharedRoute.lineId,
        directionId: sharedRoute.directionId,
        departureSec: winner.meetTimeSec,
        tripId: winner.sharedTripId,
        ...(params.destination ? { toStationId: params.destination } : {}),
        includeBus,
      });
      if (cue.nextAfterSec !== null) {
        nextBackupMeetTimeSec = winner.meetTimeSec + cue.nextAfterSec;
      }
    }
  }

  return {
    ...winner,
    nextBackupMeetTimeSec,
    riders: winner.riders.map((rp) => {
      const annotatedLegs = annotateLegsLastTrain(index, overlay, params.serviceDate, rp.legs);
      return {
        ...rp,
        legs: annotatedLegs,
        approachLegs: annotatedLegs.slice(0, rp.approachLegs.length),
        sharedLeg: rp.sharedLeg
          ? (annotatedLegs[rp.approachLegs.length] ?? rp.sharedLeg)
          : null,
      };
    }),
  };
}
