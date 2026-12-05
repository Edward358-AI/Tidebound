import type { StationId } from "@tidebound/bart-data";

import type { Disruption } from "./disruptions";
import {
  getActiveResolvedTrips,
  getTransitIndex,
  type ResolvedTrip,
  type TransitIndex,
} from "./index-data";
import { getLineStationOrder } from "./line-order";
import { planTrip } from "./planner";
import {
  DEFAULT_SYNC_SEARCH_WINDOW_SEC,
  planSync,
  type SyncItinerary,
  type SyncLockedTrip,
  type SyncPriority,
  type SyncRiderInput,
} from "./sync";
import { DEFAULT_SYNC_PADDING, shiftGtfsDate } from "./time";
import {
  EMPTY_OVERLAY,
  type BartStaticData,
  type RealtimeOverlay,
  type SyncPadding,
} from "./types";

export type SyncAvailabilityCode =
  | "STATION_CLOSED"
  | "DESTINATION_CLOSED"
  | "NO_CORRIDOR_SERVICE"
  | "BUS_BRIDGE_SCHEDULED"
  | "BUS_BRIDGE_UNSCHEDULED"
  | "NEXUS_NO_DIRECT_TO_DEST"
  | "NEXUS_IMPOSSIBLE"
  | "NEXUS_BACKTRACKING"
  | "SAME_ORIGIN_NO_DEST"
  | "NO_OVERLAP_WINDOW";

export interface SyncAvailabilityIssue {
  code: SyncAvailabilityCode;
  severity: "block" | "warn";
  stationId?: StationId;
  lineId?: string;
  directionId?: 0 | 1 | null;
  nextServiceSec?: number;
  nextServiceDate?: string;
  busEstimateMin?: { min: number; max: number };
  suggestedStationId?: StationId;
  backtrackDeltaMin?: number;
  message: string;
}

export interface SyncAvailabilityResult {
  canProceed: boolean;
  issues: SyncAvailabilityIssue[];
  /** Internal optimization: multi-rider itinerary computed during step 4 so callers can avoid running planSync twice. */
  plannedItinerary?: SyncItinerary;
}

export interface DiagnoseSyncAvailabilityParams {
  origin: StationId;
  destination?: StationId;
  nexusHint?: StationId;
  priority?: SyncPriority;
  serviceDate: string;
  timeSec: number;
  earliestDepartureSec?: number;
  padding?: SyncPadding;
  searchWindowSec?: number;
  includeBus?: boolean;
  lockedTrip?: SyncLockedTrip;
  existingRiders?: SyncRiderInput[];
  candidateRiderId?: string;
  candidateInsertIndex?: number;
  candidateExcludedTripIds?: string[];
  /** Skip non-blocking warning-only replans (e.g. NEXUS_BACKTRACKING) on mutation guards. */
  skipWarnings?: boolean;
}

const BACKTRACK_WARN_THRESHOLD_SEC = 20 * 60;
const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;

function stationLabel(index: TransitIndex, stationId: StationId): string {
  return index.stationById.get(stationId)?.name ?? stationId;
}

function formatClock12h(timeSec: number): string {
  const totalMin = ((Math.floor(timeSec / 60) % 1440) + 1440) % 1440;
  const hour24 = Math.floor(totalMin / 60);
  const minute = totalMin % 60;
  const ampm = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${ampm}`;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Rough urban bus-bridge time range between two stations for rider context. */
export function estimateBusBridgeMinutes(
  data: BartStaticData,
  fromStationId: StationId,
  toStationId: StationId,
): { min: number; max: number } {
  const index = getTransitIndex(data);
  const from = index.stationById.get(fromStationId);
  const to = index.stationById.get(toStationId);
  if (!from || !to) {
    return { min: 15, max: 30 };
  }
  const roadKm = haversineKm(from.lat, from.lng, to.lat, to.lng) * 1.3;
  const rideMin = roadKm / 0.35; // ~21 km/h urban bus speed
  const min = Math.max(10, Math.round(rideMin) + 10);
  const max = Math.max(min + 10, Math.round(rideMin) + 20);
  return { min, max };
}

function stationHasDepartureInWindow(
  activeTrips: readonly ResolvedTrip[],
  stationId: StationId,
  minSec: number,
  maxSec: number,
): boolean {
  for (const rt of activeTrips) {
    const stops = rt.stops;
    for (let i = 0; i < stops.length - 1; i++) {
      const s = stops[i]!;
      if (
        !s.skipped &&
        s.stationId === stationId &&
        s.departureSec >= minSec &&
        s.departureSec <= maxSec
      ) {
        return true;
      }
    }
  }
  return false;
}

function stationHasArrivalInWindow(
  activeTrips: readonly ResolvedTrip[],
  stationId: StationId,
  minSec: number,
  maxSec: number,
): boolean {
  for (const rt of activeTrips) {
    const stops = rt.stops;
    for (let i = 1; i < stops.length; i++) {
      const s = stops[i]!;
      if (
        !s.skipped &&
        s.stationId === stationId &&
        s.arrivalSec >= minSec &&
        s.arrivalSec <= maxSec
      ) {
        return true;
      }
    }
  }
  return false;
}

function findNextStationStop(
  index: TransitIndex,
  overlay: RealtimeOverlay,
  day0Trips: readonly ResolvedTrip[],
  stationId: StationId,
  serviceDate: string,
  fromSec: number,
  kind: "departure" | "arrival",
  includeBus: boolean,
): { serviceDate: string; timeSec: number } | null {
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const date = dayOffset === 0 ? serviceDate : shiftGtfsDate(serviceDate, dayOffset);
    const floorSec = dayOffset === 0 ? fromSec : 0;
    const trips =
      dayOffset === 0 ? day0Trips : getActiveResolvedTrips(index, overlay, date, { includeBus });
    let bestSec = Infinity;
    for (const rt of trips) {
      const stops = rt.stops;
      const start = kind === "departure" ? 0 : 1;
      const end = kind === "departure" ? stops.length - 1 : stops.length;
      for (let i = start; i < end; i++) {
        const s = stops[i]!;
        if (s.skipped || s.stationId !== stationId) continue;
        const t = kind === "departure" ? s.departureSec : s.arrivalSec;
        if (t >= floorSec && t < bestSec) {
          bestSec = t;
        }
      }
    }
    if (Number.isFinite(bestSec)) {
      return { serviceDate: date, timeSec: bestSec };
    }
  }
  return null;
}

function findNextCorridorService(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  origin: StationId,
  destination: StationId,
  serviceDate: string,
  fromSec: number,
  includeBus: boolean,
): { serviceDate: string; timeSec: number } | null {
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const date = dayOffset === 0 ? serviceDate : shiftGtfsDate(serviceDate, dayOffset);
    const floorSec = dayOffset === 0 ? fromSec : 0;
    const trips = planTrip(data, dayOffset === 0 ? overlay : EMPTY_OVERLAY, {
      origin,
      destination,
      serviceDate: date,
      timeSec: floorSec,
      mode: "departAt",
      maxTransfers: 3,
      maxResults: 1,
      searchWindowSec: 24 * 3600,
      includeBus,
    });
    if (trips[0]) {
      return { serviceDate: date, timeSec: trips[0].departureSec };
    }
  }
  return null;
}

function hasDirectTrip(
  activeTrips: readonly ResolvedTrip[],
  fromStationId: StationId,
  toStationId: StationId,
  minDepSec: number,
): boolean {
  for (const rt of activeTrips) {
    const stops = rt.stops;
    let fromIdx = -1;
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i]!;
      if (s.skipped) continue;
      if (fromIdx === -1) {
        if (s.stationId === fromStationId && s.departureSec >= minDepSec) {
          fromIdx = i;
        }
      } else if (s.stationId === toStationId) {
        return true;
      }
    }
  }
  return false;
}

function pickEmergencyBusRedirect(
  data: BartStaticData,
  index: TransitIndex,
  overlay: RealtimeOverlay,
  disruptions: readonly Disruption[],
  activeTrips: readonly ResolvedTrip[],
  origin: StationId,
  destination: StationId | undefined,
  serviceDate: string,
  fromSec: number,
  windowEndSec: number,
): {
  disruption: Disruption;
  suggestedStationId?: StationId;
  busEstimateMin?: { min: number; max: number };
} | null {
  for (const d of disruptions) {
    if (d.kind !== "no-service" || !d.busBridge) continue;
    const originClosed = d.stationIds.includes(origin);
    if (!originClosed) {
      if (!destination) continue;
      const originLines = index.stationById.get(origin)?.lines ?? [];
      const destLines = index.stationById.get(destination)?.lines ?? [];
      if (!originLines.includes(d.lineId) && !destLines.includes(d.lineId)) {
        continue;
      }
      const firstId = d.stationIds[0];
      const lastId = d.stationIds[d.stationIds.length - 1];
      const busEstimateMin =
        firstId && lastId && firstId !== lastId
          ? estimateBusBridgeMinutes(data, firstId, lastId)
          : undefined;
      return { disruption: d, busEstimateMin };
    }

    // Candidate rail stations along (or immediately past the ends of) the closed stretch
    // that currently have departing trains.
    const expandedPool = new Set<StationId>(d.stationIds);
    const lineOrder = getLineStationOrder(data, d.lineId, d.directionId ?? 0);
    for (const edgeId of [d.stationIds[0], d.stationIds[d.stationIds.length - 1]]) {
      if (!edgeId) continue;
      const idx = lineOrder.indexOf(edgeId);
      if (idx === -1) continue;
      if (idx > 0) expandedPool.add(lineOrder[idx - 1]!);
      if (idx + 1 < lineOrder.length) expandedPool.add(lineOrder[idx + 1]!);
    }

    const candidates = [...expandedPool].filter((stn) => {
      if (stn === origin) return false;
      if (!stationHasDepartureInWindow(activeTrips, stn, fromSec, windowEndSec)) return false;
      if (destination && stn !== destination) {
        return (
          planTrip(data, overlay, {
            origin: stn,
            destination,
            serviceDate,
            timeSec: fromSec,
            maxTransfers: 3,
            maxResults: 1,
            searchWindowSec: windowEndSec - fromSec,
            includeBus: true,
          }).length > 0
        );
      }
      return true;
    });

    let suggested: StationId | undefined = candidates[0];
    if (candidates.length > 1) {
      if (destination) {
        const destCoord = index.stationById.get(destination);
        if (destCoord) {
          candidates.sort((a, b) => {
            const sa = index.stationById.get(a)!;
            const sb = index.stationById.get(b)!;
            return (
              haversineKm(sa.lat, sa.lng, destCoord.lat, destCoord.lng) -
              haversineKm(sb.lat, sb.lng, destCoord.lat, destCoord.lng)
            );
          });
          suggested = candidates[0];
        }
      } else {
        const idxOrigin = d.stationIds.indexOf(origin);
        candidates.sort(
          (a, b) =>
            Math.abs(d.stationIds.indexOf(b) - idxOrigin) -
            Math.abs(d.stationIds.indexOf(a) - idxOrigin),
        );
        suggested = candidates[0];
      }
    }

    const estimate = suggested ? estimateBusBridgeMinutes(data, origin, suggested) : undefined;
    return { disruption: d, suggestedStationId: suggested, busEstimateMin: estimate };
  }
  return null;
}

function buildEmergencyBusIssue(
  data: BartStaticData,
  index: TransitIndex,
  overlay: RealtimeOverlay,
  disruptions: readonly Disruption[],
  activeTrips: readonly ResolvedTrip[],
  origin: StationId,
  destination: StationId | undefined,
  serviceDate: string,
  fromSec: number,
  windowEndSec: number,
  originName: string,
  destName: string | null,
): SyncAvailabilityIssue | null {
  const emergency = pickEmergencyBusRedirect(
    data,
    index,
    overlay,
    disruptions,
    activeTrips,
    origin,
    destination,
    serviceDate,
    fromSec,
    windowEndSec,
  );
  if (!emergency) return null;
  const targetLabel = emergency.suggestedStationId
    ? stationLabel(index, emergency.suggestedStationId)
    : null;
  const rangeText = emergency.busEstimateMin
    ? ` (est. ${emergency.busEstimateMin.min}–${emergency.busEstimateMin.max} min)`
    : "";
  return {
    code: "BUS_BRIDGE_UNSCHEDULED",
    severity: "block",
    stationId: origin,
    lineId: emergency.disruption.lineId,
    busEstimateMin: emergency.busEstimateMin,
    suggestedStationId: emergency.suggestedStationId,
    message: targetLabel
      ? `An unscheduled bus bridge is covering ${originName}${rangeText}. Sync starting from ${targetLabel} after the bus.`
      : destName
        ? `An unscheduled bus bridge is blocking the route to ${destName}${rangeText}.`
        : `An unscheduled bus bridge is covering ${originName}${rangeText}.`,
  };
}

/**
 * Pure pre-flight check for Train Sync: validates service at origin/destination/corridor,
 * scheduled GTFS bus bridges, unscheduled emergency bus gaps, `nexusHint` validity,
 * and multi-rider convergence before creating, joining, or failing a sync.
 */
export function diagnoseSyncAvailability(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  disruptions: readonly Disruption[],
  params: DiagnoseSyncAvailabilityParams,
): SyncAvailabilityResult {
  const index = getTransitIndex(data);
  if (!index.stationById.has(params.origin)) {
    throw new Error(`Unknown origin station "${params.origin}"`);
  }
  if (params.destination !== undefined && !index.stationById.has(params.destination)) {
    throw new Error(`Unknown destination station "${params.destination}"`);
  }
  if (params.nexusHint !== undefined && !index.stationById.has(params.nexusHint)) {
    throw new Error(`Unknown nexusHint station "${params.nexusHint}"`);
  }

  const fromSec = Math.max(params.earliestDepartureSec ?? params.timeSec, params.timeSec);
  const searchWindowSec = params.searchWindowSec ?? DEFAULT_SYNC_SEARCH_WINDOW_SEC;
  const includeBus = params.includeBus ?? true;
  const padding = params.padding ?? DEFAULT_SYNC_PADDING;
  const windowEndSec = fromSec + searchWindowSec;
  const issues: SyncAvailabilityIssue[] = [];
  let plannedItinerary: SyncItinerary | undefined;
  const activeTrips = getActiveResolvedTrips(index, overlay, params.serviceDate, { includeBus });

  const originName = stationLabel(index, params.origin);
  const stationaryAtDestination = params.destination === params.origin;

  // 1. Origin departure check (unless rider is already at destination or aboard a locked train)
  if (
    !params.lockedTrip &&
    !stationaryAtDestination &&
    !stationHasDepartureInWindow(activeTrips, params.origin, fromSec, windowEndSec)
  ) {
    const busIssue = buildEmergencyBusIssue(
      data,
      index,
      overlay,
      disruptions,
      activeTrips,
      params.origin,
      params.destination,
      params.serviceDate,
      fromSec,
      windowEndSec,
      originName,
      params.destination ? stationLabel(index, params.destination) : null,
    );
    if (busIssue) {
      issues.push(busIssue);
      return { canProceed: false, issues };
    }

    const next = findNextStationStop(
      index,
      overlay,
      activeTrips,
      params.origin,
      params.serviceDate,
      fromSec,
      "departure",
      includeBus,
    );
    issues.push({
      code: "STATION_CLOSED",
      severity: "block",
      stationId: params.origin,
      nextServiceSec: next?.timeSec,
      nextServiceDate: next?.serviceDate,
      message: next
        ? `No trains leaving ${originName} right now. Next train at ${formatClock12h(next.timeSec)}.`
        : `No scheduled trains leaving ${originName}.`,
    });
    return { canProceed: false, issues };
  }

  // 2. Destination arrival + A -> B corridor check
  if (params.destination && !stationaryAtDestination) {
    const destName = stationLabel(index, params.destination);
    if (!stationHasArrivalInWindow(activeTrips, params.destination, fromSec, windowEndSec + 5400)) {
      const nextArr = findNextStationStop(
        index,
        overlay,
        activeTrips,
        params.destination,
        params.serviceDate,
        fromSec,
        "arrival",
        includeBus,
      );
      issues.push({
        code: "DESTINATION_CLOSED",
        severity: "block",
        stationId: params.destination,
        nextServiceSec: nextArr?.timeSec,
        nextServiceDate: nextArr?.serviceDate,
        message: nextArr
          ? `No trains stopping at ${destName} right now. Next arrival at ${formatClock12h(nextArr.timeSec)}.`
          : `No trains stopping at ${destName} right now.`,
      });
      return { canProceed: false, issues };
    }

    const corridorTrips = planTrip(data, overlay, {
      origin: params.origin,
      destination: params.destination,
      serviceDate: params.serviceDate,
      timeSec: fromSec,
      mode: "departAt",
      maxTransfers: 3,
      maxResults: 3,
      searchWindowSec,
      includeBus,
    });

    if (corridorTrips.length === 0) {
      const busIssue = buildEmergencyBusIssue(
        data,
        index,
        overlay,
        disruptions,
        activeTrips,
        params.origin,
        params.destination,
        params.serviceDate,
        fromSec,
        windowEndSec,
        originName,
        destName,
      );
      if (busIssue) {
        issues.push(busIssue);
        return { canProceed: false, issues };
      }

      const nextCorridor = findNextCorridorService(
        data,
        overlay,
        params.origin,
        params.destination,
        params.serviceDate,
        fromSec,
        includeBus,
      );
      issues.push({
        code: "NO_CORRIDOR_SERVICE",
        severity: "block",
        stationId: params.origin,
        nextServiceSec: nextCorridor?.timeSec,
        nextServiceDate: nextCorridor?.serviceDate,
        message: nextCorridor
          ? `No service from ${originName} to ${destName} right now. Next trip at ${formatClock12h(nextCorridor.timeSec)}.`
          : `No service running from ${originName} to ${destName}.`,
      });
      return { canProceed: false, issues };
    }

    const usesBus = corridorTrips[0]!.legs.some(
      (leg) => index.routeById.get(leg.routeId)?.kind === "bus",
    );
    if (usesBus) {
      issues.push({
        code: "BUS_BRIDGE_SCHEDULED",
        severity: "warn",
        message: "Route includes a scheduled BART bus bridge (+10 min transfer buffer added).",
      });
    }
  }

  // 3. nexusHint reachability guard (allows transfers after meeting, blocks only if unreachable)
  if (params.nexusHint && params.destination && params.nexusHint !== params.destination) {
    const nexusName = stationLabel(index, params.nexusHint);
    const destName = stationLabel(index, params.destination);
    const directOk = hasDirectTrip(activeTrips, params.nexusHint, params.destination, fromSec);
    const reachableFromNexus =
      directOk ||
      planTrip(data, overlay, {
        origin: params.nexusHint,
        destination: params.destination,
        serviceDate: params.serviceDate,
        timeSec: fromSec,
        mode: "departAt",
        maxTransfers: 2,
        maxResults: 1,
        searchWindowSec,
        includeBus,
        minBusTransferBufferSec: 10 * 60,
      }).length > 0;
    if (!reachableFromNexus) {
      let suggestedStationId: StationId | undefined;
      if (params.existingRiders && params.existingRiders.length > 0) {
        const optimal = planSync(data, overlay, {
          riders: [
            ...params.existingRiders,
            { id: "__candidate__", origin: params.origin, earliestDepartureSec: fromSec },
          ],
          destination: params.destination,
          serviceDate: params.serviceDate,
          timeSec: params.timeSec,
          padding,
          searchWindowSec,
          includeBus,
        });
        suggestedStationId = optimal?.meetStationId;
      }
      issues.push({
        code: "NEXUS_NO_DIRECT_TO_DEST",
        severity: "block",
        stationId: params.nexusHint,
        suggestedStationId,
        message: `No trains currently connect ${nexusName} to ${destName}. Pick another meeting station or let Tidebound choose.`,
      });
      return { canProceed: false, issues };
    }
  }

  // 4. Multi-rider convergence + nexusHint impossibility/backtracking checks
  if (params.existingRiders && params.existingRiders.length > 0) {
    const candidateRider: SyncRiderInput = {
      id: params.candidateRiderId ?? "__candidate__",
      origin: params.origin,
      earliestDepartureSec: fromSec,
      ...(params.lockedTrip ? { lockedTrip: params.lockedTrip } : {}),
      ...(params.candidateExcludedTripIds?.length
        ? { excludedTripIds: params.candidateExcludedTripIds }
        : {}),
    };
    const allRiders: SyncRiderInput[] = [...params.existingRiders];
    const insertAt =
      params.candidateInsertIndex !== undefined
        ? Math.min(Math.max(0, params.candidateInsertIndex), allRiders.length)
        : allRiders.length;
    allRiders.splice(insertAt, 0, candidateRider);
    const uniqueOrigins = new Set(allRiders.map((r) => r.origin));
    if (uniqueOrigins.size === 1 && !params.destination && !params.nexusHint) {
      issues.push({
        code: "SAME_ORIGIN_NO_DEST",
        severity: "block",
        stationId: params.origin,
        message: "All riders are starting at the same station — pick a destination to sync.",
      });
      return { canProceed: false, issues };
    }

    for (const r of params.existingRiders) {
      if (r.lockedTrip) continue;
      if (params.destination === r.origin) continue;
      const rFromSec = Math.max(r.earliestDepartureSec ?? params.timeSec, params.timeSec);
      const rWindowEnd = rFromSec + searchWindowSec;
      if (!stationHasDepartureInWindow(activeTrips, r.origin, rFromSec, rWindowEnd)) {
        const rOriginName = stationLabel(index, r.origin);
        const rBusIssue = buildEmergencyBusIssue(
          data,
          index,
          overlay,
          disruptions,
          activeTrips,
          r.origin,
          params.destination,
          params.serviceDate,
          rFromSec,
          rWindowEnd,
          rOriginName,
          params.destination ? stationLabel(index, params.destination) : null,
        );
        if (rBusIssue) {
          issues.push(rBusIssue);
          return { canProceed: false, issues };
        }
        const next = findNextStationStop(
          index,
          overlay,
          activeTrips,
          r.origin,
          params.serviceDate,
          rFromSec,
          "departure",
          includeBus,
        );
        issues.push({
          code: "STATION_CLOSED",
          severity: "block",
          stationId: r.origin,
          nextServiceSec: next?.timeSec,
          nextServiceDate: next?.serviceDate,
          message: next
            ? `No trains leaving ${rOriginName} right now. Next train at ${formatClock12h(next.timeSec)}.`
            : `No scheduled trains leaving ${rOriginName}.`,
        });
        return { canProceed: false, issues };
      }
    }

    const withCurrentParams = planSync(data, overlay, {
      riders: allRiders,
      destination: params.destination,
      nexusHint: params.nexusHint,
      priority: params.priority,
      serviceDate: params.serviceDate,
      timeSec: params.timeSec,
      padding,
      searchWindowSec,
      includeBus,
    });

    const needOptimal = Boolean(params.nexusHint && (!withCurrentParams || !params.skipWarnings));
    const optimal = needOptimal
      ? planSync(data, overlay, {
          riders: allRiders,
          destination: params.destination,
          priority: params.priority,
          serviceDate: params.serviceDate,
          timeSec: params.timeSec,
          padding,
          searchWindowSec,
          includeBus,
        })
      : withCurrentParams;

    if (!withCurrentParams) {
      if (params.nexusHint && optimal) {
        const nexusName = stationLabel(index, params.nexusHint);
        const optName = stationLabel(index, optimal.meetStationId);
        issues.push({
          code: "NEXUS_IMPOSSIBLE",
          severity: "block",
          stationId: params.nexusHint,
          suggestedStationId: optimal.meetStationId,
          message: `Riders can't sync via ${nexusName} right now — meeting at ${optName} works instead.`,
        });
      } else {
        issues.push({
          code: "NO_OVERLAP_WINDOW",
          severity: "block",
          message: "No matching train overlap found in the next 2 hours for these stations.",
        });
      }
      return { canProceed: false, issues };
    }

    plannedItinerary = withCurrentParams;

    if (
      params.nexusHint &&
      !params.skipWarnings &&
      optimal &&
      optimal.meetStationId !== params.nexusHint
    ) {
      let maxDeltaSec = 0;
      for (let i = 0; i < withCurrentParams.riders.length; i++) {
        const rWith = withCurrentParams.riders[i]!;
        const rOpt = optimal.riders[i];
        const req = withCurrentParams.request.riders[i];
        if (!rOpt || !req) continue;
        const durWith = rWith.finalArrivalSec - req.earliestDepartureSec;
        const durOpt = rOpt.finalArrivalSec - req.earliestDepartureSec;
        const rideWith = rWith.finalArrivalSec - rWith.departureSec;
        const rideOpt = rOpt.finalArrivalSec - rOpt.departureSec;
        maxDeltaSec = Math.max(maxDeltaSec, durWith - durOpt, rideWith - rideOpt);
      }
      if (maxDeltaSec >= BACKTRACK_WARN_THRESHOLD_SEC) {
        const nexusName = stationLabel(index, params.nexusHint);
        const optName = stationLabel(index, optimal.meetStationId);
        const deltaMin = Math.round(maxDeltaSec / 60);
        issues.push({
          code: "NEXUS_BACKTRACKING",
          severity: "warn",
          stationId: params.nexusHint,
          suggestedStationId: optimal.meetStationId,
          backtrackDeltaMin: deltaMin,
          message: `Meeting at ${nexusName} adds ~${deltaMin} min of backtracking — ${optName} is faster.`,
        });
      }
    }
  }

  return {
    canProceed: true,
    issues,
    ...(plannedItinerary ? { plannedItinerary } : {}),
  };
}
