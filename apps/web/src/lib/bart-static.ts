import type { FareTable } from "@tidebound/bart-data/fares";
import { lines, stations, type Line, type Station, type StationId } from "@tidebound/bart-data/stations";

export { FARE_CATEGORIES, type FareCategoryMeta } from "../generated/fare-categories";

export const RAIL_LINE_ORDER = ["yellow", "orange", "red", "green", "blue", "grey"] as const;

export const allStations: readonly Station[] = [...stations].sort((a, b) =>
  a.name.localeCompare(b.name),
);

export const stationById: ReadonlyMap<StationId, Station> = new Map(stations.map((s) => [s.id, s]));

export const stationNameById: ReadonlyMap<StationId, string> = new Map(
  stations.map((s) => [s.id, s.name]),
);

export const lineById: ReadonlyMap<string, Line> = new Map(lines.map((l) => [l.id, l]));

export const railLines: readonly Line[] = lines
  .filter((l) => l.kind === "rail")
  .sort((a, b) => {
    const ai = RAIL_LINE_ORDER.indexOf(a.id as (typeof RAIL_LINE_ORDER)[number]);
    const bi = RAIL_LINE_ORDER.indexOf(b.id as (typeof RAIL_LINE_ORDER)[number]);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

let fareTablePromise: Promise<FareTable> | null = null;

/** Lazily loads the full 322 KB OD fare matrix only when trip planning computes fares. */
export function loadFareTable(): Promise<FareTable> {
  if (!fareTablePromise) {
    fareTablePromise = import("@tidebound/bart-data/fares")
      .then((m) => m.fares)
      .catch((err) => {
        fareTablePromise = null;
        throw err;
      });
  }
  return fareTablePromise;
}

export function getStationName(stationId: StationId): string {
  return stationById.get(stationId)?.name ?? stationId;
}

/** Derived dynamically: the station served by the most rail lines. */
export const mostConnectedStation: Station = (() => {
  const railIds = new Set(railLines.map((l) => l.id));
  let best = stations[0]!;
  let bestScore = -1;
  for (const st of stations) {
    const count = st.lines.filter((id) => railIds.has(id)).length;
    if (count > bestScore) {
      bestScore = count;
      best = st;
    }
  }
  return best;
})();

/**
 * Matches word prefixes in station names and 4-letter station IDs (DESIGN.md §10.5).
 * No hard-coded aliases.
 */
export function matchesStationQuery(station: Station, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (station.id.toLowerCase().startsWith(q)) return true;
  const words = station.name
    .toLowerCase()
    .split(/[\s/\-()]+/)
    .filter(Boolean);
  return station.name.toLowerCase().startsWith(q) || words.some((word) => word.startsWith(q));
}

export interface OrderedStationsOptions {
  savedIds?: readonly StationId[];
  recentIds?: readonly StationId[];
  query?: string;
}

export function getPickerStations({
  savedIds = [],
  recentIds = [],
  query = "",
}: OrderedStationsOptions): {
  saved: Station[];
  recent: Station[];
  matches: Station[];
} {
  const savedSet = new Set(savedIds);
  const recentSet = new Set(recentIds);

  const saved: Station[] = [];
  for (const id of savedIds) {
    const st = stationById.get(id);
    if (st && matchesStationQuery(st, query)) saved.push(st);
  }

  const recent: Station[] = [];
  for (const id of recentIds) {
    if (savedSet.has(id)) continue;
    const st = stationById.get(id);
    if (st && matchesStationQuery(st, query)) recent.push(st);
  }

  const matches: Station[] = [];
  for (const st of allStations) {
    if (savedSet.has(st.id) || recentSet.has(st.id)) continue;
    if (matchesStationQuery(st, query)) matches.push(st);
  }

  return { saved, recent, matches };
}
