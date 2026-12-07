import { lines, stations, type Station, type StationId } from "@tidebound/bart-data/stations";
import { timetable } from "@tidebound/bart-data/timetable";
import { parseGtfsDate } from "@tidebound/bart-math";

import { RAIL_LINE_ORDER, lineById, railLines, stationById } from "./bart-static";

const stationByPlatformStopId = new Map<string, Station>();
for (const st of stations) {
  for (const p of st.platforms) {
    stationByPlatformStopId.set(p.stopId, st);
  }
}

const routeToLineId = new Map<string, string>();
for (const line of lines) {
  for (const r of line.routes) {
    routeToLineId.set(r.routeId, line.id);
  }
}

export interface LineStationOrder {
  lineId: string;
  direction0Name: string;
  stations: Station[];
}

/**
 * Derives the ordered list of stations along a line from a representative trip's
 * stop sequence in `bart-data` (DESIGN.md §11.4). Never hard-coded.
 */
export function getOrderedStationsForLine(lineId: string): LineStationOrder {
  const line = lineById.get(lineId);
  if (!line) return { lineId, direction0Name: "", stations: [] };

  const route = line.routes.find((r) => r.directionId === 0) ?? line.routes[0];
  if (!route) return { lineId, direction0Name: "", stations: [] };

  let longestTrip: (typeof timetable.trips)[number] | null = null;
  for (const trip of timetable.trips) {
    if (trip.routeId === route.routeId) {
      if (!longestTrip || trip.stopTimes.length > longestTrip.stopTimes.length) {
        longestTrip = trip;
      }
    }
  }

  if (!longestTrip) {
    return { lineId, direction0Name: route.longName, stations: [] };
  }

  const ordered: Station[] = [];
  const seen = new Set<string>();
  for (const [platformIdx] of longestTrip.stopTimes) {
    const stopId = timetable.platforms[platformIdx];
    if (!stopId) continue;
    const st = stationByPlatformStopId.get(stopId);
    if (st && !seen.has(st.id)) {
      seen.add(st.id);
      ordered.push(st);
    }
  }

  const first = ordered[0]?.name;
  const last = ordered[ordered.length - 1]?.name;
  return {
    lineId,
    direction0Name: first && last ? `${first} to ${last}` : route.longName,
    stations: ordered,
  };
}

export function getAllLineStationOrders(): Record<string, LineStationOrder> {
  const result: Record<string, LineStationOrder> = {};
  for (const line of railLines) {
    result[line.id] = getOrderedStationsForLine(line.id);
  }
  return result;
}

export interface PlatformLineUsage {
  code: string;
  stopId: string;
  lineIds: string[];
}

export function getStationPlatformsWithLines(stationId: StationId): PlatformLineUsage[] {
  const station = stationById.get(stationId);
  if (!station) return [];

  const platformLineSets = new Map<string, Set<string>>();
  for (const p of station.platforms) {
    platformLineSets.set(p.stopId, new Set<string>());
  }

  for (const trip of timetable.trips) {
    const lineId = routeToLineId.get(trip.routeId);
    if (!lineId) continue;
    for (const [platformIdx] of trip.stopTimes) {
      const stopId = timetable.platforms[platformIdx];
      if (stopId && platformLineSets.has(stopId)) {
        platformLineSets.get(stopId)!.add(lineId);
      }
    }
  }

  return station.platforms
    .map((p) => ({
      code: p.code,
      stopId: p.stopId,
      lineIds: Array.from(platformLineSets.get(p.stopId) ?? []).sort(
        (a, b) =>
          RAIL_LINE_ORDER.indexOf(a as (typeof RAIL_LINE_ORDER)[number]) -
          RAIL_LINE_ORDER.indexOf(b as (typeof RAIL_LINE_ORDER)[number]),
      ),
    }))
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
}

export interface TimetableOption {
  headsign: string;
  lineId: string;
  timesSec: number[];
}

export interface StationTimetableGroup {
  dayType: "weekday" | "saturday" | "sunday";
  label: string;
  destinations: TimetableOption[];
}

function classifyService(serviceId: string): "weekday" | "saturday" | "sunday" | null {
  const cal = timetable.services[serviceId];
  if (!cal) return null;
  const desc = cal.description.toLowerCase();
  if (desc.includes("saturday") || (cal.days[5] === 1 && cal.days[0] === 0 && cal.days[6] === 0)) {
    return "saturday";
  }
  if (desc.includes("sunday") || (cal.days[6] === 1 && cal.days[0] === 0)) {
    return "sunday";
  }
  if (cal.days[0] === 1 || cal.days[2] === 1 || desc.includes("weekday")) {
    return "weekday";
  }
  return null;
}

function serviceSpanDays(startDate: string, endDate: string): number {
  const s = parseGtfsDate(startDate);
  const e = parseGtfsDate(endDate);
  return Math.round(
    (Date.UTC(e.year, e.month - 1, e.day) - Date.UTC(s.year, s.month - 1, s.day)) / 86_400_000,
  );
}

/** Picks the primary (longest-running) serviceId per `(dayType, routeId)` so expired or one-day track-work schedules aren't merged. */
function pickPrimaryServicesByRoute(): Map<string, string> {
  const best = new Map<string, { serviceId: string; span: number; endDate: string }>();
  for (const trip of timetable.trips) {
    const lineId = routeToLineId.get(trip.routeId);
    if (!lineId || lineById.get(lineId)?.kind === "bus") continue;
    const dayType = classifyService(trip.serviceId);
    if (!dayType) continue;
    const cal = timetable.services[trip.serviceId];
    if (!cal) continue;

    const span = serviceSpanDays(cal.startDate, cal.endDate);
    const key = `${dayType}::${trip.routeId}`;
    const cur = best.get(key);
    if (!cur || span > cur.span || (span === cur.span && cal.endDate > cur.endDate)) {
      best.set(key, { serviceId: trip.serviceId, span, endDate: cal.endDate });
    }
  }
  const out = new Map<string, string>();
  for (const [key, val] of best) out.set(key, val.serviceId);
  return out;
}

const primaryServiceByDayRoute = pickPrimaryServicesByRoute();

export function getStationTimetable(stationId: StationId): StationTimetableGroup[] {
  const station = stationById.get(stationId);
  if (!station) return [];

  const stopIdSet = new Set(station.platforms.map((p) => p.stopId));
  const grouped: Record<
    "weekday" | "saturday" | "sunday",
    Map<string, { lineId: string; times: Set<number> }>
  > = {
    weekday: new Map(),
    saturday: new Map(),
    sunday: new Map(),
  };

  for (const trip of timetable.trips) {
    const dayType = classifyService(trip.serviceId);
    if (!dayType) continue;
    const lineId = routeToLineId.get(trip.routeId);
    if (!lineId || lineById.get(lineId)?.kind === "bus") continue;
    if (primaryServiceByDayRoute.get(`${dayType}::${trip.routeId}`) !== trip.serviceId) continue;

    const lastTuple = trip.stopTimes[trip.stopTimes.length - 1];
    const lastStopId = lastTuple ? timetable.platforms[lastTuple[0]] : undefined;
    const destinationName =
      (lastStopId ? stationByPlatformStopId.get(lastStopId)?.name : undefined) ?? trip.headsign;

    for (let i = 0; i < trip.stopTimes.length - 1; i++) {
      const tuple = trip.stopTimes[i];
      if (!tuple) continue;
      const stopId = timetable.platforms[tuple[0]];
      if (stopId && stopIdSet.has(stopId)) {
        const key = `${destinationName}::${lineId}`;
        let bucket = grouped[dayType].get(key);
        if (!bucket) {
          bucket = { lineId, times: new Set<number>() };
          grouped[dayType].set(key, bucket);
        }
        bucket.times.add(tuple[2]);
      }
    }
  }

  const labels: Record<"weekday" | "saturday" | "sunday", string> = {
    weekday: "Weekday",
    saturday: "Saturday",
    sunday: "Sunday",
  };

  return (["weekday", "saturday", "sunday"] as const).map((dayType) => {
    const destinations: TimetableOption[] = Array.from(grouped[dayType].entries())
      .map(([key, val]) => ({
        headsign: key.split("::")[0] ?? "",
        lineId: val.lineId,
        timesSec: Array.from(val.times).sort((a, b) => a - b),
      }))
      .filter((opt) => opt.timesSec.length > 0)
      .sort((a, b) => a.headsign.localeCompare(b.headsign));

    return {
      dayType,
      label: labels[dayType],
      destinations,
    };
  });
}
