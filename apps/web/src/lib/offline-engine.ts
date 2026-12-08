import { fares } from "@tidebound/bart-data/fares";
import { segmentProfiles } from "@tidebound/bart-data/segment-profiles";
import { shapes } from "@tidebound/bart-data/shapes";
import { lines, stations, type StationId } from "@tidebound/bart-data/stations";
import { timetable } from "@tidebound/bart-data/timetable";
import { transfers } from "@tidebound/bart-data/transfers";
import {
  buildSoloRideReceipt,
  buildSyncRideReceipt,
  calculateAllFares,
  changeActiveTripDestination,
  deriveLineHealth,
  deriveScheduledDepartures,
  deriveTrainPosition,
  deriveTrainPositions,
  deriveUpcomingStops,
  evaluateStaleActiveTrip,
  markActiveTripArrived,
  markActiveTripMissed,
  markActiveTripMissedStop,
  planTrip,
  replanActiveTrip,
  skipActiveTripTrain,
  toServiceClock,
  type ActiveTripSession,
  type BartStaticData,
  type BuildSyncRideReceiptParams,
  type FareCategoryKey,
  type LineHealth,
  type RealtimeOverlay,
  type ReplanActiveTripOptions,
  type ReplanActiveTripResult,
  type RideCompletionKind,
  type RideLogEntry,
  type StaleActiveTripEvaluation,
} from "@tidebound/bart-math";

import { getStationName } from "./bart-static";
import type {
  EnrichedDeparture,
  ItineraryWithWarnings,
  ServiceAlert,
  TrackedTrain,
  UpcomingStop,
} from "./types";

const staticData: BartStaticData = {
  stations,
  lines,
  timetable,
  fares,
  shapes,
  transfers,
  segmentProfiles,
};

export function estimateDeparturesOffline(
  stationId: StationId,
  overlay: RealtimeOverlay,
  nowMs: number,
): EnrichedDeparture[] {
  const now = new Date(nowMs);
  const clock = toServiceClock(now);
  const scheduled = deriveScheduledDepartures(staticData, overlay, {
    stationId,
    now,
    limit: 24,
  });

  return scheduled.map((s) => {
    const secLeft = s.departureSec - clock.timeSec;
    return {
      id: `${stationId}-${s.platformCode}-${s.tripId}-offline`,
      destinationStationId: s.destinationStationId,
      destinationName: getStationName(s.destinationStationId),
      platformCode: s.platformCode,
      direction: s.direction,
      lineId: s.lineId,
      minutes: Math.max(0, Math.round(secLeft / 60)),
      isLeaving: secLeft <= 30,
      delaySec: s.delaySec,
      departureSec: s.departureSec,
      tripId: s.tripId,
      realtime: s.realtime,
      estimated: true,
      isLastTrain: s.isLastTrain,
      nextAfterSec: s.nextAfterSec,
      scheduledHeadwaySec: s.scheduledHeadwaySec,
    };
  });
}

export function estimateTrainsOffline(overlay: RealtimeOverlay, nowMs: number): TrackedTrain[] {
  const now = new Date(nowMs);
  return deriveTrainPositions(staticData, overlay, now, {
    includeBus: false,
  }).map((t) => ({
    ...t,
    computedAtMs: t.computedAtMs ?? now.getTime(),
    upcomingStops: [],
  }));
}

export function estimateTrainDetailOffline(
  tripId: string,
  overlay: RealtimeOverlay,
  nowMs: number,
): TrackedTrain | null {
  const now = new Date(nowMs);
  const pos = deriveTrainPosition(staticData, overlay, tripId, now);
  if (!pos) return null;
  const stops = deriveUpcomingStops(staticData, overlay, tripId, now) ?? [];
  return {
    ...pos,
    computedAtMs: pos.computedAtMs ?? now.getTime(),
    upcomingStops: stops,
  };
}

export function estimateUpcomingStopsOffline(
  tripId: string,
  overlay: RealtimeOverlay,
  nowMs: number,
): UpcomingStop[] {
  return deriveUpcomingStops(staticData, overlay, tripId, new Date(nowMs)) ?? [];
}

export function estimateLineHealthOffline(overlay: RealtimeOverlay, nowMs: number): LineHealth[] {
  return deriveLineHealth(staticData, overlay, new Date(nowMs), {
    hideUnconfirmedRealtime: true,
  });
}

export function planTripsOffline(
  params: {
    origin: StationId;
    destination: StationId;
    mode?: "departAt" | "arriveBy";
    serviceDate?: string;
    timeSec?: number;
    maxResults?: number;
    fareCategory?: FareCategoryKey;
    avoidElevatorOutages?: boolean;
  },
  overlay: RealtimeOverlay,
  nowMs: number,
  storedAlerts: readonly ServiceAlert[] = [],
): ItineraryWithWarnings[] {
  const clock = toServiceClock(new Date(nowMs));
  const avoidTransferStations = params.avoidElevatorOutages
    ? Array.from(
        new Set(
          storedAlerts
            .filter((a) => a.source === "elevator")
            .flatMap((a) => a.affectedStationIds),
        ),
      )
    : undefined;
  const trips = planTrip(staticData, overlay, {
    origin: params.origin,
    destination: params.destination,
    mode: params.mode ?? "departAt",
    serviceDate: params.serviceDate ?? clock.serviceDate,
    timeSec: params.timeSec ?? clock.timeSec,
    maxResults: params.maxResults ?? 4,
    fareCategory: params.fareCategory,
    avoidElevatorOutages: params.avoidElevatorOutages,
    avoidTransferStations,
  });

  const allFares = calculateAllFares(fares, params.origin, params.destination);

  return trips.map((item, idx) => {
    const legKey = item.legs.map((l) => `${l.tripId}:${l.departureSec}`).join("|");
    const legLineIds = new Set(item.legs.map((l) => l.lineId));
    const legStationIds = new Set<string>([item.origin, item.destination]);
    for (const leg of item.legs) {
      legStationIds.add(leg.originStationId);
      legStationIds.add(leg.destinationStationId);
    }
    const warnings = storedAlerts.filter(
      (a) =>
        (a.source === "gtfs-rt" &&
          a.affectedLineIds.length === 0 &&
          a.affectedStationIds.length === 0) ||
        a.affectedLineIds.some((lid) => legLineIds.has(lid)) ||
        a.affectedStationIds.some((sid) => legStationIds.has(sid)),
    );
    return {
      ...item,
      id: legKey || `offline-trip-${idx}-${item.departureSec}`,
      warnings,
      allFares,
      estimated: true,
    };
  });
}

export function replanActiveTripOffline(
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  nowMs: number,
  options?: ReplanActiveTripOptions,
): ReplanActiveTripResult {
  return replanActiveTrip(staticData, overlay, session, new Date(nowMs), {
    ...options,
    nowMs,
  });
}

export function evaluateStaleActiveTripOffline(
  session: ActiveTripSession,
  nowMs: number,
): StaleActiveTripEvaluation {
  return evaluateStaleActiveTrip(staticData, session, new Date(nowMs), nowMs);
}

export function markActiveTripMissedOffline(
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  nowMs: number,
  options?: Pick<
    ReplanActiveTripOptions,
    "includeBus" | "avoidTransferStations" | "avoidElevatorOutages"
  >,
): ActiveTripSession {
  return markActiveTripMissed(staticData, overlay, session, new Date(nowMs), {
    ...options,
    nowMs,
  });
}

export function skipActiveTripTrainOffline(
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  nowMs: number,
  options?: Pick<
    ReplanActiveTripOptions,
    "includeBus" | "avoidTransferStations" | "avoidElevatorOutages"
  >,
): ActiveTripSession {
  return skipActiveTripTrain(staticData, overlay, session, new Date(nowMs), {
    ...options,
    nowMs,
  });
}

export function markActiveTripArrivedOffline(
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  return markActiveTripArrived(staticData, session, nowMs);
}

export function markActiveTripMissedStopOffline(
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  nowMs: number,
): ActiveTripSession {
  return markActiveTripMissedStop(staticData, overlay, session, new Date(nowMs), nowMs);
}

export function changeActiveTripDestinationOffline(
  overlay: RealtimeOverlay,
  session: ActiveTripSession,
  newDestination: StationId,
  nowMs: number,
  options?: Pick<
    ReplanActiveTripOptions,
    "includeBus" | "avoidTransferStations" | "avoidElevatorOutages"
  >,
): ActiveTripSession {
  return changeActiveTripDestination(staticData, overlay, session, newDestination, new Date(nowMs), {
    ...options,
    nowMs,
  });
}

export function buildSoloRideReceiptOffline(
  session: ActiveTripSession,
  completionKind: RideCompletionKind,
  completedAtMs: number,
): RideLogEntry | null {
  return buildSoloRideReceipt(staticData, {
    session,
    completionKind,
    completedAtMs,
  });
}

export function buildSyncRideReceiptOffline(
  params: BuildSyncRideReceiptParams,
): RideLogEntry | null {
  return buildSyncRideReceipt(staticData, params);
}
