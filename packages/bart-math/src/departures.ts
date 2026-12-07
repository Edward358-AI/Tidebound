import type { StationId } from "@tidebound/bart-data";

import { getTransitIndex, resolveTripSchedule } from "./index-data";
import { isServiceActiveOnDate, toServiceClock } from "./time";
import type { BartStaticData, RealtimeOverlay, ServiceClock } from "./types";

/** One train leaving a station, from the timetable with any realtime delay applied. */
export interface ScheduledDeparture {
  tripId: string;
  routeId: string;
  lineId: string;
  headsign: string;
  directionId: 0 | 1;
  /** The route's direction label, e.g. "North". */
  direction: string;
  platformStopId: string;
  platformCode: string;
  /** The trip's last stop. */
  destinationStationId: StationId;
  serviceDate: string;
  /** Seconds since midnight of `serviceDate`; may exceed 86,400. */
  scheduledDepartureSec: number;
  departureSec: number;
  delaySec: number;
  /** True only when live data backs this departure (see `TrainPosition.realtime`). */
  realtime: boolean;
}

export interface ScheduledDeparturesParams {
  stationId: StationId;
  now: Date | ServiceClock;
  /** Only these lines, e.g. the ones BART publishes no live countdowns for. */
  lineIds?: readonly string[];
  /** How far ahead to look (default two hours). */
  windowSec?: number;
  /** Most departures to return (default 12). */
  limit?: number;
}

/**
 * Upcoming departures at a station from the timetable, shifted by the overlay's delays.
 * Canceled trips, skipped stops, and a trip's final stop (nothing departs from it) are left out.
 */
export function deriveScheduledDepartures(
  data: BartStaticData,
  overlay: RealtimeOverlay,
  params: ScheduledDeparturesParams,
): ScheduledDeparture[] {
  const clock = toServiceClock(params.now);
  const index = getTransitIndex(data);
  const windowSec = params.windowSec ?? 2 * 3600;
  const limit = params.limit ?? 12;
  const lineFilter = params.lineIds ? new Set(params.lineIds) : null;
  const unmatched = new Set(overlay.unmatchedStopIds);

  const stationPlatforms = new Set<number>();
  index.platformByIndex.forEach((p, i) => {
    if (p.stationId === params.stationId) stationPlatforms.add(i);
  });

  const activeServices = new Set(
    Object.entries(data.timetable.services)
      .filter(([, cal]) => isServiceActiveOnDate(cal, clock.serviceDate))
      .map(([id]) => id),
  );

  const out: ScheduledDeparture[] = [];
  for (const trip of data.timetable.trips) {
    if (!activeServices.has(trip.serviceId)) continue;
    if (!trip.stopTimes.some((st) => stationPlatforms.has(st[0]))) continue;
    const route = index.routeById.get(trip.routeId);
    if (!route || route.kind === "bus") continue;
    if (lineFilter && !lineFilter.has(route.lineId)) continue;

    const resolved = resolveTripSchedule(trip, index, overlay, clock.serviceDate);
    if (resolved.canceled) continue;
    const stops = resolved.stops;
    const last = [...stops].reverse().find((s) => !s.skipped);
    if (!last) continue;
    for (let k = 0; k < stops.length - 1; k++) {
      const stop = stops[k]!;
      if (stop.stopIndex >= last.stopIndex) break;
      // A same-station pair (a dwell or reversal) departs from the second entry.
      if (stop.stationId !== params.stationId || stop.skipped) continue;
      if (stops[k + 1]!.stationId === params.stationId) continue;
      if (stop.departureSec < clock.timeSec || stop.departureSec > clock.timeSec + windowSec) {
        continue;
      }
      out.push({
        tripId: trip.id,
        routeId: trip.routeId,
        lineId: route.lineId,
        headsign: resolved.destinationName,
        directionId: route.directionId,
        direction: route.direction,
        platformStopId: stop.platformStopId,
        platformCode: stop.platformCode,
        destinationStationId: last.stationId,
        serviceDate: clock.serviceDate,
        scheduledDepartureSec: stop.scheduledDepartureSec,
        departureSec: stop.departureSec,
        delaySec: stop.departureDelaySec,
        realtime: resolved.realtime && route.realtime && !unmatched.has(stop.platformStopId),
      });
    }
  }

  out.sort((a, b) => a.departureSec - b.departureSec || (a.tripId < b.tripId ? -1 : 1));
  return out.slice(0, limit);
}
