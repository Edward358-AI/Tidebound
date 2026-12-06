import type { StationId } from "@tidebound/bart-data";

import type { FareCategoryKey } from "./fares";
import {
  getTransferTimeSec,
  type ResolvedStop,
  type ResolvedTrip,
  type TransitIndex,
} from "./index-data";
import {
  assembleItinerary,
  buildTripLeg,
  findLatestDeparturePareto,
  type TripLeg,
  type TripTransfer,
} from "./planner";
import {
  BUS_XFER_OPTS,
  type NormalizedRider,
  type ResolvedLockedTrip,
  type SyncItinerary,
  type SyncKind,
  type SyncRequestSnapshot,
  type SyncRiderPlan,
} from "./sync-types";
import { formatServiceTime } from "./time";

export function lineLabel(index: TransitIndex, lineId: string): string {
  return index.lineById.get(lineId)?.name ?? lineId;
}

export function buildRiderInstructions(
  index: TransitIndex,
  kind: SyncKind,
  meetStationId: StationId,
  meetTimeSec: number,
  destination: StationId | null,
  legs: TripLeg[],
  transfers: TripTransfer[],
  meetWaitSec: number,
): string[] {
  if (legs.length === 0) {
    return [`Meet at ${meetStationId} at ${formatServiceTime(meetTimeSec)}`];
  }

  const lines: string[] = [];
  const first = legs[0]!;
  const firstLine = lineLabel(index, first.lineId);

  if (kind === "same-train" && destination === null && first.stopCount === 0) {
    lines.push(
      `Board ${firstLine} (${first.headsign}) at ${first.originStationId} Platform ${first.originPlatformCode} at ${formatServiceTime(first.departureSec)}`,
    );
    return lines;
  }

  lines.push(
    `Board ${firstLine} (${first.headsign}) at ${first.originStationId} Platform ${first.originPlatformCode} at ${formatServiceTime(first.departureSec)}`,
  );

  for (let i = 0; i < legs.length - 1; i++) {
    const next = legs[i + 1]!;
    const xfer = transfers[i]!;
    const nextLine = lineLabel(index, next.lineId);
    const bufMin = Math.round(xfer.waitSec / 60);
    lines.push(
      `Transfer at ${xfer.stationId} (Platform ${xfer.fromPlatformCode} -> Platform ${xfer.toPlatformCode}) to ${nextLine} at ${formatServiceTime(next.departureSec)} (${bufMin} min buffer)`,
    );
  }

  const last = legs[legs.length - 1]!;
  if (last.stopCount > 0) {
    lines.push(`Exit at ${last.destinationStationId} at ${formatServiceTime(last.arrivalSec)}`);
  } else if (kind === "nexus-meet" && meetWaitSec > 0) {
    lines.push(
      `Wait at ${meetStationId} (${Math.round(meetWaitSec / 60)} min) until ${formatServiceTime(meetTimeSec)}`,
    );
  }
  return lines;
}

export function computePaddingPenalty(
  kind: SyncKind,
  meetWaitsSec: number[],
  arrivalSpreadSec: number,
  hasTransferringRider: boolean[],
  minPaddingSec: number,
  maxPaddingSec: number,
): { withinPadding: boolean; penaltySec: number } {
  if (kind === "same-train") {
    return { withinPadding: true, penaltySec: 0 };
  }

  if (kind === "nexus-meet") {
    const within = arrivalSpreadSec <= maxPaddingSec;
    const excess = Math.max(0, arrivalSpreadSec - maxPaddingSec);
    return { withinPadding: within, penaltySec: excess * 0.5 };
  }

  // kind === "nexus-board"
  let within = true;
  let penalty = 0;
  for (let i = 0; i < meetWaitsSec.length; i++) {
    if (!hasTransferringRider[i]) continue;
    const w = meetWaitsSec[i]!;
    if (w < minPaddingSec) {
      within = false;
      penalty += (minPaddingSec - w) * 1.5;
    } else if (w > maxPaddingSec) {
      within = false;
      penalty += (w - maxPaddingSec) * 0.5;
    }
  }
  return { withinPadding: within, penaltySec: penalty };
}

export function scoreAndFinalizeSync(
  index: TransitIndex,
  kind: SyncKind,
  meetStationId: StationId,
  sharedTripId: string | null,
  sharedLineId: string | null,
  meetTimeSec: number,
  destination: StationId | null,
  request: SyncRequestSnapshot,
  riderDrafts: Array<{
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
  }>,
): SyncItinerary {
  const n = riderDrafts.length;
  const minPaddingSec = request.padding.minMinutes * 60;
  const maxPaddingSec = request.padding.maxMinutes * 60;

  let minMeetArr = Infinity;
  let maxMeetArr = -Infinity;
  let totalWaitSec = 0;
  let finishSum = 0;
  let totalTransfers = 0;

  const meetWaits: number[] = [];
  const transferringFlags: boolean[] = [];

  for (const d of riderDrafts) {
    if (d.arrivalAtMeetSec < minMeetArr) minMeetArr = d.arrivalAtMeetSec;
    if (d.arrivalAtMeetSec > maxMeetArr) maxMeetArr = d.arrivalAtMeetSec;

    const originWait = Math.max(0, d.departureSec - d.rider.earliestDepartureSec);
    const hasMeetTransfer =
      kind === "nexus-board" &&
      d.transfers.length > d.approachTransfers.length &&
      d.transfers[d.approachTransfers.length]?.stationId === meetStationId;
    const extraTransfersWait = d.transfers
      .slice(d.approachTransfers.length + (hasMeetTransfer ? 1 : 0))
      .reduce((s, x) => s + x.waitSec, 0);
    const internalWait =
      d.approachTransfers.reduce((s, x) => s + x.waitSec, 0) + extraTransfersWait;
    totalWaitSec += originWait + internalWait + d.meetWaitSec;

    finishSum += d.finalArrivalSec - d.rider.earliestDepartureSec;
    totalTransfers +=
      destination === null && kind === "nexus-board"
        ? d.approachTransfers.length
        : d.transfers.length;

    meetWaits.push(d.meetWaitSec);
    transferringFlags.push(d.approachLegs.length > 0 && d.sharedLeg !== null);
  }

  const arrivalSpreadSec = kind === "same-train" ? 0 : Math.max(0, maxMeetArr - minMeetArr);
  const { withinPadding, penaltySec: padPenalty } = computePaddingPenalty(
    kind,
    meetWaits,
    arrivalSpreadSec,
    transferringFlags,
    minPaddingSec,
    maxPaddingSec,
  );

  const avgFinish = finishSum / n;
  const avgWait = totalWaitSec / n;
  const transferPenalty = (totalTransfers * 60) / n;
  const spreadPenalty = kind === "same-train" ? 0 : arrivalSpreadSec * 0.25;
  const scoreSec = Math.round(
    avgFinish + 0.35 * avgWait + spreadPenalty + transferPenalty + padPenalty / n,
  );

  const riders: SyncRiderPlan[] = riderDrafts.map((d) => ({
    riderId: d.rider.id,
    origin: d.rider.origin,
    approachLegs: d.approachLegs,
    approachTransfers: d.approachTransfers,
    sharedLeg: d.sharedLeg,
    legs: d.legs,
    transfers: d.transfers,
    departureSec: d.departureSec,
    arrivalAtMeetSec: d.arrivalAtMeetSec,
    finalArrivalSec: d.finalArrivalSec,
    meetWaitSec: d.meetWaitSec,
    instructions: buildRiderInstructions(
      index,
      kind,
      meetStationId,
      meetTimeSec,
      destination,
      d.legs,
      d.transfers,
      d.meetWaitSec,
    ),
  }));

  return {
    kind,
    serviceDate: request.serviceDate,
    meetStationId,
    sharedTripId,
    sharedLineId,
    meetTimeSec,
    destination,
    arrivalSpreadSec,
    totalWaitSec,
    withinPadding,
    scoreSec,
    riders,
    request,
  };
}

export function expandReachableFrontier(
  index: TransitIndex,
  activeTrips: ResolvedTrip[],
  maxArrSec: number,
  maxTransfers: number,
  bestAtStation: Map<StationId, number>,
  initialFrontier: Map<string, { arrSec: number; routeId: string }>,
): Map<StationId, number> {
  let frontierByPlatform = initialFrontier;

  for (let k = 1; k <= maxTransfers; k++) {
    if (frontierByPlatform.size === 0) break;
    const prevByStation = new Map<
      StationId,
      Array<{ stopId: string; routeId: string; arrSec: number }>
    >();
    for (const [key, val] of frontierByPlatform) {
      const stopId = key.split("|")[0]!;
      const plat = index.platformByStopId.get(stopId);
      if (!plat) continue;
      const list = prevByStation.get(plat.stationId);
      const entry = { stopId, routeId: val.routeId, arrSec: val.arrSec };
      if (list) list.push(entry);
      else prevByStation.set(plat.stationId, [entry]);
    }

    const nextFrontier = new Map<string, { arrSec: number; routeId: string }>();

    for (const rt of activeTrips) {
      const stops = rt.stops;
      if (stops.length < 2) continue;
      let boarded = false;
      for (let i = 0; i < stops.length; i++) {
        const stop = stops[i]!;
        if (stop.skipped) continue;
        if (stop.arrivalSec > maxArrSec) break;

        const prevCandidates = prevByStation.get(stop.stationId);
        if (prevCandidates) {
          for (const prev of prevCandidates) {
            const minXfer = getTransferTimeSec(
              index,
              prev.stopId,
              stop.platformStopId,
              prev.routeId,
              rt.route.routeId,
              BUS_XFER_OPTS,
            );
            if (minXfer !== null && prev.arrSec + minXfer <= stop.departureSec) {
              boarded = true;
              break;
            }
          }
        }
        if (!boarded) continue;

        const curBest = bestAtStation.get(stop.stationId);
        if (curBest === undefined || stop.arrivalSec < curBest) {
          bestAtStation.set(stop.stationId, stop.arrivalSec);
          const key = `${stop.platformStopId}|${rt.route.routeId}`;
          const prevF = nextFrontier.get(key);
          if (!prevF || stop.arrivalSec < prevF.arrSec) {
            nextFrontier.set(key, { arrSec: stop.arrivalSec, routeId: rt.route.routeId });
          }
        }
      }
    }
    frontierByPlatform = nextFrontier;
  }

  return bestAtStation;
}

/** Compute earliest arrival time per reachable station within `maxTransfers` rounds for a rider. */
export function computeReachableStations(
  index: TransitIndex,
  activeTrips: ResolvedTrip[],
  origin: StationId,
  minDepSec: number,
  maxArrSec: number,
  maxTransfers: number,
): Map<StationId, number> {
  const bestAtStation = new Map<StationId, number>();
  bestAtStation.set(origin, minDepSec);

  const frontierByPlatform = new Map<string, { arrSec: number; routeId: string }>();

  // Round 0
  for (const rt of activeTrips) {
    const stops = rt.stops;
    if (stops.length < 2) continue;
    let boarded = false;
    for (let i = 0; i < stops.length; i++) {
      const stop = stops[i]!;
      if (stop.skipped) continue;
      if (!boarded) {
        if (
          stop.stationId === origin &&
          stop.departureSec >= minDepSec &&
          stop.departureSec <= maxArrSec
        ) {
          boarded = true;
        }
        continue;
      }
      if (stop.arrivalSec > maxArrSec) break;
      const curBest = bestAtStation.get(stop.stationId);
      if (curBest === undefined || stop.arrivalSec < curBest) {
        bestAtStation.set(stop.stationId, stop.arrivalSec);
      }
      const key = `${stop.platformStopId}|${rt.route.routeId}`;
      const prevF = frontierByPlatform.get(key);
      if (!prevF || stop.arrivalSec < prevF.arrSec) {
        frontierByPlatform.set(key, { arrSec: stop.arrivalSec, routeId: rt.route.routeId });
      }
    }
  }

  return expandReachableFrontier(
    index,
    activeTrips,
    maxArrSec,
    maxTransfers,
    bestAtStation,
    frontierByPlatform,
  );
}

/** Compute earliest arrival per reachable station starting strictly aboard a locked moving train. */
export function computeLockedReachableStations(
  index: TransitIndex,
  activeTrips: ResolvedTrip[],
  locked: ResolvedLockedTrip,
  maxArrSec: number,
  maxTransfers: number,
): Map<StationId, number> {
  const bestAtStation = new Map<StationId, number>();
  const frontierByPlatform = new Map<string, { arrSec: number; routeId: string }>();

  for (const stop of locked.stops) {
    if (stop.arrivalSec > maxArrSec) break;
    const curBest = bestAtStation.get(stop.stationId);
    if (curBest === undefined || stop.arrivalSec < curBest) {
      bestAtStation.set(stop.stationId, stop.arrivalSec);
    }
    const key = `${stop.platformStopId}|${locked.rt.route.routeId}`;
    const prevF = frontierByPlatform.get(key);
    if (!prevF || stop.arrivalSec < prevF.arrSec) {
      frontierByPlatform.set(key, { arrSec: stop.arrivalSec, routeId: locked.rt.route.routeId });
    }
  }

  return expandReachableFrontier(
    index,
    activeTrips,
    maxArrSec,
    maxTransfers,
    bestAtStation,
    frontierByPlatform,
  );
}

export function findLockedOriginStopIndex(
  locked: ResolvedLockedTrip,
  riderOrigin: StationId,
): number {
  const anchorIdx = locked.anchorStop.stopIndex;
  const match = locked.rt.stops.find(
    (s) => !s.skipped && s.stopIndex <= anchorIdx && s.stationId === riderOrigin,
  );
  return match ? match.stopIndex : anchorIdx;
}

export function buildLockedAnchorLeg(
  locked: ResolvedLockedTrip,
  riderOrigin: StationId,
): TripLeg | null {
  if (locked.anchorStop.stationId === riderOrigin) return null;
  const anchorIdx = locked.anchorStop.stopIndex;
  const startStop =
    locked.rt.stops.find(
      (s) => !s.skipped && s.stopIndex < anchorIdx && s.stationId === riderOrigin,
    ) ?? [...locked.rt.stops].reverse().find((s) => !s.skipped && s.stopIndex < anchorIdx);
  return startStop ? buildTripLeg(locked.rt, startStop.stopIndex, anchorIdx) : null;
}

export function buildLockedFeederPareto(
  index: TransitIndex,
  activeTrips: ResolvedTrip[],
  locked: ResolvedLockedTrip,
  riderOrigin: StationId,
  nexusId: StationId,
  upperArrSec: number,
  maxTransfersPerRider: number,
): TripLeg[][] {
  const results: TripLeg[][] = [];
  if (
    maxTransfersPerRider >= 1 &&
    locked.anchorStop.stationId !== riderOrigin &&
    locked.anchorStop.stationId !== nexusId &&
    index.stationById.get(locked.anchorStop.stationId)?.isTransfer
  ) {
    const lockedAnchorLeg = buildLockedAnchorLeg(locked, riderOrigin);
    const anchorTransfers = findLatestDeparturePareto(
      index,
      activeTrips,
      locked.anchorStop.stationId,
      nexusId,
      locked.anchorStop.arrivalSec,
      upperArrSec,
      maxTransfersPerRider - 1,
      BUS_XFER_OPTS,
    );
    for (const rest of anchorTransfers) {
      if (rest.length === 0) continue;
      const firstRest = rest[0]!;
      const minXfer = getTransferTimeSec(
        index,
        locked.anchorStop.platformStopId,
        firstRest.originPlatformStopId,
        locked.rt.route.routeId,
        firstRest.routeId,
        BUS_XFER_OPTS,
      );
      if (minXfer !== null && firstRest.departureSec - locked.anchorStop.arrivalSec >= minXfer) {
        results.push(lockedAnchorLeg ? [lockedAnchorLeg, ...rest] : rest);
      }
    }
  }

  const origStopIdx = findLockedOriginStopIndex(locked, riderOrigin);
  for (let i = 1; i < locked.stops.length; i++) {
    const exitStop = locked.stops[i]!;
    if (exitStop.arrivalSec > upperArrSec) break;
    const lockedLeg = buildTripLeg(locked.rt, origStopIdx, exitStop.stopIndex);
    if (exitStop.stationId === nexusId) {
      results.push([lockedLeg]);
      continue;
    }
    if (maxTransfersPerRider < 1) continue;
    const subPareto = findLatestDeparturePareto(
      index,
      activeTrips,
      exitStop.stationId,
      nexusId,
      exitStop.arrivalSec,
      upperArrSec,
      maxTransfersPerRider - 1,
      BUS_XFER_OPTS,
    );
    for (const rest of subPareto) {
      if (rest.length === 0) continue;
      const firstRest = rest[0]!;
      const minXfer = getTransferTimeSec(
        index,
        lockedLeg.destinationPlatformStopId,
        firstRest.originPlatformStopId,
        lockedLeg.routeId,
        firstRest.routeId,
        BUS_XFER_OPTS,
      );
      if (minXfer !== null && firstRest.departureSec - lockedLeg.arrivalSec >= minXfer) {
        results.push([lockedLeg, ...rest]);
      }
    }
  }
  return results;
}

export const KIND_PRIORITY: Record<SyncKind, number> = {
  "same-train": 0,
  "nexus-board": 1,
  "nexus-meet": 2,
};

export function computeMeetAsapScore(itinerary: SyncItinerary): number {
  const n = Math.max(1, itinerary.riders.length);
  const minEarliest =
    itinerary.request.riders.length > 0
      ? Math.min(...itinerary.request.riders.map((r) => r.earliestDepartureSec))
      : itinerary.request.timeSec;
  const meetElapsed = Math.max(0, itinerary.meetTimeSec - minEarliest);
  const avgFinish = itinerary.riders.reduce((s, r) => s + (r.finalArrivalSec - minEarliest), 0) / n;
  const totalTransfers = itinerary.riders.reduce(
    (s, r) =>
      s +
      (itinerary.destination === null && itinerary.kind === "nexus-board"
        ? r.approachTransfers.length
        : r.transfers.length),
    0,
  );
  const avgTransfers = totalTransfers / n;
  const padPenalty = itinerary.withinPadding ? 0 : 180;
  return Math.round(
    meetElapsed +
      0.2 * avgFinish +
      0.15 * (itinerary.totalWaitSec / n) +
      itinerary.arrivalSpreadSec * 0.25 +
      avgTransfers * 60 +
      padPenalty,
  );
}

export function isBetterSync(a: SyncItinerary, b: SyncItinerary): boolean {
  if (a.scoreSec !== b.scoreSec) return a.scoreSec < b.scoreSec;
  if (a.withinPadding !== b.withinPadding) return a.withinPadding;
  if (KIND_PRIORITY[a.kind] !== KIND_PRIORITY[b.kind]) {
    return KIND_PRIORITY[a.kind] < KIND_PRIORITY[b.kind];
  }
  if (a.meetTimeSec !== b.meetTimeSec) return a.meetTimeSec < b.meetTimeSec;
  if (a.meetStationId !== b.meetStationId) return a.meetStationId < b.meetStationId;
  return (a.sharedTripId ?? "") < (b.sharedTripId ?? "");
}

export function isBetterMeetAsap(a: SyncItinerary, b: SyncItinerary): boolean {
  const sa = computeMeetAsapScore(a);
  const sb = computeMeetAsapScore(b);
  if (sa !== sb) return sa < sb;
  if (a.withinPadding !== b.withinPadding) return a.withinPadding;
  if (a.meetTimeSec !== b.meetTimeSec) return a.meetTimeSec < b.meetTimeSec;
  if (a.scoreSec !== b.scoreSec) return a.scoreSec < b.scoreSec;
  if (KIND_PRIORITY[a.kind] !== KIND_PRIORITY[b.kind]) {
    return KIND_PRIORITY[a.kind] < KIND_PRIORITY[b.kind];
  }
  if (a.meetStationId !== b.meetStationId) return a.meetStationId < b.meetStationId;
  return (a.sharedTripId ?? "") < (b.sharedTripId ?? "");
}

const directBypassKeysCache = new WeakMap<TransitIndex, Set<string>>();

function getDirectBypassKeys(index: TransitIndex): Set<string> {
  const cached = directBypassKeysCache.get(index);
  if (cached) return cached;

  const keys = new Set<string>();
  const seenPatterns = new Set<string>();
  for (const trip of index.tripById.values()) {
    if (index.routeById.get(trip.routeId)?.kind !== "rail") continue;
    const stops = trip.stopTimes;
    if (stops.length < 2) continue;
    const sig = `${trip.routeId}:${stops[0]?.[0]}:${stops[stops.length - 1]?.[0]}:${stops.length}`;
    if (seenPatterns.has(sig)) continue;
    seenPatterns.add(sig);

    const stns: StationId[] = [];
    for (const tuple of stops) {
      const stn = index.platformByIndex[tuple[0]]?.stationId;
      if (stn) stns.push(stn);
    }
    for (let j = 0; j < stns.length - 1; j++) {
      const inStn = stns[j]!;
      const outStn = stns[j + 1]!;
      if (inStn === outStn) continue;
      for (let i = 0; i <= j; i++) {
        keys.add(`${stns[i]}|${inStn}|${outStn}`);
      }
    }
  }
  directBypassKeysCache.set(index, keys);
  return keys;
}

export function hasBacktrackLoop(index: TransitIndex, legs: readonly TripLeg[]): boolean {
  if (legs.length < 2) return false;
  const visited = new Set<StationId>();
  const stationAtStop = (leg: TripLeg, stopIdx: number): StationId | undefined => {
    const tuple = index.tripById.get(leg.tripId)?.stopTimes[stopIdx];
    return tuple ? index.platformByIndex[tuple[0]]?.stationId : undefined;
  };
  for (let li = 0; li < legs.length; li++) {
    const leg = legs[li]!;
    const trip = index.tripById.get(leg.tripId);
    if (!trip) continue;
    const end = Math.min(leg.destinationStopIndex, trip.stopTimes.length - 1);
    if (li > 0) {
      for (let k = leg.originStopIndex + 1; k <= end; k++) {
        const stn = stationAtStop(leg, k);
        if (stn && visited.has(stn)) return true;
      }
      // Flag triangle/Wye junction detours (e.g. FTVL->LAKE->WOAK->12TH) when a direct rail route
      // already serves legOrigin -> ... -> inId -> outId without traversing xferId.
      const prevLeg = legs[li - 1]!;
      const prevTrip = index.tripById.get(prevLeg.tripId);
      const prevEnd = prevTrip
        ? Math.min(prevLeg.destinationStopIndex, prevTrip.stopTimes.length - 1)
        : prevLeg.destinationStopIndex;
      const inId = stationAtStop(prevLeg, prevEnd - 1);
      const xferId = leg.originStationId;
      const outId = stationAtStop(leg, leg.originStopIndex + 1);
      if (
        inId &&
        outId &&
        inId !== xferId &&
        outId !== xferId &&
        getDirectBypassKeys(index).has(`${prevLeg.originStationId}|${inId}|${outId}`)
      ) {
        return true;
      }
    }
    for (let k = leg.originStopIndex; k < end; k++) {
      const stn = stationAtStop(leg, k);
      if (stn) visited.add(stn);
    }
  }
  return false;
}

export function buildFeederPlanFromLegs(
  index: TransitIndex,
  serviceDate: string,
  origin: StationId,
  nexusId: StationId,
  legs: TripLeg[],
  fareCategory: FareCategoryKey,
  sharedStop: ResolvedStop,
  sharedTrip: ResolvedTrip,
): {
  approachLegs: TripLeg[];
  approachTransfers: TripTransfer[];
  minTransferToSharedSec: number;
  waitAtSharedSec: number;
} | null {
  const itin = assembleItinerary(
    index,
    serviceDate,
    origin,
    nexusId,
    legs,
    fareCategory,
    BUS_XFER_OPTS,
  );
  if (!itin) return null;
  const lastLeg = itin.legs[itin.legs.length - 1]!;
  const minXfer = getTransferTimeSec(
    index,
    lastLeg.destinationPlatformStopId,
    sharedStop.platformStopId,
    lastLeg.routeId,
    sharedTrip.route.routeId,
    BUS_XFER_OPTS,
  );
  if (minXfer === null) return null;
  const wait = sharedStop.departureSec - lastLeg.arrivalSec;
  if (wait < minXfer) return null;

  return {
    approachLegs: itin.legs,
    approachTransfers: itin.transfers,
    minTransferToSharedSec: minXfer,
    waitAtSharedSec: wait,
  };
}
