import * as bartData from "@tidebound/bart-data";
import type {
  FareTable,
  Line,
  Shapes,
  Station,
  StationId,
  Timetable,
  TransferRule,
  Trip,
} from "@tidebound/bart-data";

import { gtfsWeekdayIndex, isServiceActiveOnDate, shiftGtfsDate } from "./time";
import type { BartStaticData } from "./types";

const STATION_COORDS: Record<
  StationId,
  {
    name: string;
    lat: number;
    lng: number;
    isTransfer: boolean;
    lines: string[];
    platforms: Array<{ stopId: string; code: string }>;
  }
> = {
  RICH: {
    name: "Richmond",
    lat: 37.9368,
    lng: -122.3531,
    isTransfer: false,
    lines: ["orange"],
    platforms: [
      { stopId: "R60-1", code: "1" },
      { stopId: "R60-2", code: "2" },
    ],
  },
  ROCK: {
    name: "Rockridge",
    lat: 37.8447,
    lng: -122.2514,
    isTransfer: false,
    lines: ["yellow"],
    platforms: [
      { stopId: "C20-1", code: "1" },
      { stopId: "C20-2", code: "2" },
    ],
  },
  MCAR: {
    name: "MacArthur",
    lat: 37.8291,
    lng: -122.267,
    isTransfer: true,
    lines: ["orange", "yellow"],
    platforms: [
      { stopId: "K30-1", code: "1" },
      { stopId: "K30-2", code: "2" },
      { stopId: "K30-3", code: "3" },
      { stopId: "K30-4", code: "4" },
    ],
  },
  "19TH": {
    name: "19th Street Oakland",
    lat: 37.8081,
    lng: -122.2688,
    isTransfer: true,
    lines: ["yellow"],
    platforms: [
      { stopId: "K20-1", code: "1" },
      { stopId: "K20-2", code: "2" },
    ],
  },
  DUBL: {
    name: "Dublin/Pleasanton",
    lat: 37.7017,
    lng: -121.8992,
    isTransfer: false,
    lines: ["blue"],
    platforms: [
      { stopId: "L30-1", code: "1" },
      { stopId: "L30-2", code: "2" },
    ],
  },
  BAYF: {
    name: "Bay Fair",
    lat: 37.697,
    lng: -122.1265,
    isTransfer: true,
    lines: ["blue", "orange"],
    platforms: [
      { stopId: "A50-1", code: "1" },
      { stopId: "A50-2", code: "2" },
    ],
  },
  BERY: {
    name: "Berryessa/North San Jose",
    lat: 37.3685,
    lng: -121.8747,
    isTransfer: false,
    lines: ["orange"],
    platforms: [
      { stopId: "S50-1", code: "1" },
      { stopId: "S50-2", code: "2" },
    ],
  },
  WOAK: {
    name: "West Oakland",
    lat: 37.8049,
    lng: -122.2951,
    isTransfer: true,
    lines: ["blue", "yellow"],
    platforms: [
      { stopId: "M10-1", code: "1" },
      { stopId: "M10-2", code: "2" },
    ],
  },
  EMBR: {
    name: "Embarcadero",
    lat: 37.7929,
    lng: -122.397,
    isTransfer: true,
    lines: ["blue", "yellow"],
    platforms: [
      { stopId: "M16-1", code: "1" },
      { stopId: "M16-2", code: "2" },
    ],
  },
  DALY: {
    name: "Daly City",
    lat: 37.7061,
    lng: -122.4691,
    isTransfer: false,
    lines: ["blue", "yellow"],
    platforms: [
      { stopId: "M90-1", code: "1" },
      { stopId: "M90-2", code: "2" },
    ],
  },
};

function buildShapeFromCoords(
  waypoints: Array<[number, number]>,
  subdivide = 4,
): Array<[number, number, number]> {
  const pts: Array<[number, number, number]> = [];
  let dist = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const [latA, lngA] = waypoints[i]!;
    const [latB, lngB] = waypoints[i + 1]!;
    const segLen = Math.hypot(latB - latA, lngB - lngA) * 111_320;
    for (let s = 0; s < subdivide; s++) {
      const f = s / subdivide;
      pts.push([latA + (latB - latA) * f, lngA + (lngB - lngA) * f, Math.round(dist + segLen * f)]);
    }
    dist += segLen;
  }
  const last = waypoints[waypoints.length - 1]!;
  pts.push([last[0], last[1], Math.round(dist)]);
  return pts;
}

/** Deterministic synthetic mini-BART dataset for fast unit tests. */
export function createSyntheticData(): BartStaticData {
  const stations: Station[] = Object.entries(STATION_COORDS).map(([id, def]) => ({
    id,
    name: def.name,
    lat: def.lat,
    lng: def.lng,
    platforms: def.platforms.map((p) => ({
      stopId: p.stopId,
      code: p.code,
      lat: def.lat,
      lng: def.lng,
    })),
    entrances: [[def.lat, def.lng]],
    lines: def.lines,
    isTransfer: def.isTransfer,
    geofenceRadiusM: 250,
  }));

  const lines: Line[] = [
    {
      id: "orange",
      name: "Orange",
      color: "#FF9933",
      textColor: "#000000",
      kind: "rail",
      realtime: true,
      routes: [
        { routeId: "3", directionId: 0, direction: "North", longName: "Berryessa to Richmond" },
        { routeId: "4", directionId: 1, direction: "South", longName: "Richmond to Berryessa" },
      ],
    },
    {
      id: "blue",
      name: "Blue",
      color: "#0099CC",
      textColor: "#FFFFFF",
      kind: "rail",
      realtime: true,
      routes: [
        {
          routeId: "11",
          directionId: 1,
          direction: "South",
          longName: "Dublin/Pleasanton to Daly City",
        },
        {
          routeId: "12",
          directionId: 0,
          direction: "North",
          longName: "Daly City to Dublin/Pleasanton",
        },
      ],
    },
    {
      id: "yellow",
      name: "Yellow",
      color: "#FFFF33",
      textColor: "#000000",
      kind: "rail",
      realtime: true,
      routes: [
        { routeId: "1", directionId: 1, direction: "South", longName: "Rockridge to Daly City" },
        { routeId: "2", directionId: 0, direction: "North", longName: "Daly City to Rockridge" },
      ],
    },
  ];

  const platforms = stations.flatMap((s) => s.platforms.map((p) => p.stopId));
  const platIdx = new Map<string, number>(platforms.map((id, idx) => [id, idx]));
  const p = (stopId: string): number => {
    const idx = platIdx.get(stopId);
    if (idx === undefined) throw new Error(`Unknown fixture stopId ${stopId}`);
    return idx;
  };

  const c = (id: StationId): [number, number] => [STATION_COORDS[id]!.lat, STATION_COORDS[id]!.lng];
  // Bend between BAYF and WOAK so curved shape interpolation differs visibly from a straight line
  const bayfWoakBend: [number, number] = [37.78, -122.22];

  const shapes: Shapes = {
    shp_1: buildShapeFromCoords([c("ROCK"), c("MCAR"), c("19TH"), c("WOAK"), c("EMBR"), c("DALY")]),
    shp_2: buildShapeFromCoords([c("DALY"), c("EMBR"), c("WOAK"), c("19TH"), c("MCAR"), c("ROCK")]),
    shp_3: buildShapeFromCoords([c("BERY"), c("BAYF"), c("MCAR"), c("RICH")]),
    shp_4: buildShapeFromCoords([c("RICH"), c("MCAR"), c("BAYF"), c("BERY")]),
    shp_11: buildShapeFromCoords([
      c("DUBL"),
      c("BAYF"),
      bayfWoakBend,
      c("WOAK"),
      c("EMBR"),
      c("DALY"),
    ]),
    shp_12: buildShapeFromCoords([
      c("DALY"),
      c("EMBR"),
      c("WOAK"),
      bayfWoakBend,
      c("BAYF"),
      c("DUBL"),
    ]),
  };

  const trips: Trip[] = [];
  // 15-minute headways from 07:00 (25200) to 11:00 (39600)
  for (let h = 0; h <= 16; h++) {
    const t0 = 25200 + h * 900;
    const tag = String(h).padStart(2, "0");

    // Yellow South (ROCK -> MCAR -> 19TH -> WOAK -> EMBR -> DALY)
    trips.push({
      id: `Y-S-${tag}`,
      routeId: "1",
      serviceId: "WD",
      directionId: 1,
      headsign: "SFO / SF / Daly City",
      shapeId: "shp_1",
      stopTimes: [
        [p("C20-1"), t0, t0],
        [p("K30-4"), t0 + 240, t0 + 240],
        [p("K20-1"), t0 + 480, t0 + 480],
        [p("M10-1"), t0 + 840, t0 + 840],
        [p("M16-1"), t0 + 1320, t0 + 1320],
        [p("M90-1"), t0 + 2100, t0 + 2100],
      ],
    });

    // Yellow North (DALY -> EMBR -> WOAK -> 19TH -> MCAR -> ROCK)
    trips.push({
      id: `Y-N-${tag}`,
      routeId: "2",
      serviceId: "WD",
      directionId: 0,
      headsign: "Rockridge / Antioch",
      shapeId: "shp_2",
      stopTimes: [
        [p("M90-2"), t0, t0],
        [p("M16-2"), t0 + 780, t0 + 780],
        [p("M10-2"), t0 + 1260, t0 + 1260],
        [p("K20-2"), t0 + 1620, t0 + 1620],
        [p("K30-3"), t0 + 1860, t0 + 1860],
        [p("C20-2"), t0 + 2100, t0 + 2100],
      ],
    });

    // Blue South/West (DUBL -> BAYF -> WOAK -> EMBR -> DALY)
    // Passes BAYF at t0 + 1320 (e.g. 08:22 when h=4), 6 minutes after Orange South arrives at BAYF (t0 + 960).
    trips.push({
      id: `B-W-${tag}`,
      routeId: "11",
      serviceId: "WD",
      directionId: 1,
      headsign: "OAK Airport / SF / Daly City",
      shapeId: "shp_11",
      stopTimes: [
        [p("L30-1"), t0 + 360, t0 + 360],
        [p("A50-1"), t0 + 1320, t0 + 1320],
        [p("M10-1"), t0 + 2280, t0 + 2280],
        [p("M16-1"), t0 + 2760, t0 + 2760],
        [p("M90-1"), t0 + 3540, t0 + 3540],
      ],
    });

    // Blue North/East (DALY -> EMBR -> WOAK -> BAYF -> DUBL)
    trips.push({
      id: `B-E-${tag}`,
      routeId: "12",
      serviceId: "WD",
      directionId: 0,
      headsign: "SF / OAK Airport / Dublin/Pleasanton",
      shapeId: "shp_12",
      stopTimes: [
        [p("M90-2"), t0, t0],
        [p("M16-2"), t0 + 780, t0 + 780],
        [p("M10-2"), t0 + 1260, t0 + 1260],
        [p("A50-1"), t0 + 2220, t0 + 2220],
        [p("L30-2"), t0 + 3180, t0 + 3180],
      ],
    });

    // Orange South (RICH -> MCAR -> BAYF -> BERY)
    trips.push({
      id: `O-S-${tag}`,
      routeId: "4",
      serviceId: "WD",
      directionId: 1,
      headsign: "OAK Airport / Berryessa/North San Jose",
      shapeId: "shp_4",
      stopTimes: [
        [p("R60-2"), t0, t0],
        [p("K30-2"), t0 + 600, t0 + 600],
        [p("A50-2"), t0 + 960, t0 + 960],
        [p("S50-2"), t0 + 1860, t0 + 1860],
      ],
    });

    // Orange North (BERY -> BAYF -> MCAR -> RICH)
    trips.push({
      id: `O-N-${tag}`,
      routeId: "3",
      serviceId: "WD",
      directionId: 0,
      headsign: "OAK Airport / Richmond",
      shapeId: "shp_3",
      stopTimes: [
        [p("S50-1"), t0, t0],
        [p("A50-1"), t0 + 900, t0 + 900],
        [p("K30-1"), t0 + 1500, t0 + 1500],
        [p("R60-1"), t0 + 2100, t0 + 2100],
      ],
    });
  }

  // Extra bunched rush-hour Yellow North trains around 08:00 (h=4 -> EMBR at 29580):
  // Add trains departing EMBR +3 min (29760) and +7 min (30000)
  for (const [suffix, offset] of [
    ["B1", 180],
    ["B2", 420],
  ] as const) {
    const t0 = 28800 + offset;
    trips.push({
      id: `Y-N-${suffix}`,
      routeId: "2",
      serviceId: "WD",
      directionId: 0,
      headsign: "Rockridge / Antioch",
      shapeId: "shp_2",
      stopTimes: [
        [p("M90-2"), t0, t0],
        [p("M16-2"), t0 + 780, t0 + 780],
        [p("M10-2"), t0 + 1260, t0 + 1260],
        [p("K20-2"), t0 + 1620, t0 + 1620],
        [p("K30-3"), t0 + 1860, t0 + 1860],
        [p("C20-2"), t0 + 2100, t0 + 2100],
      ],
    });
  }

  const timetable: Timetable = {
    platforms,
    services: {
      WD: {
        days: [1, 1, 1, 1, 1, 0, 0],
        startDate: "20260101",
        endDate: "20261231",
        added: [],
        removed: ["20261126"],
        description: "Weekday",
      },
    },
    trips,
  };

  const stationIds = Object.keys(STATION_COORDS);
  const od: FareTable["od"] = {};
  for (const orig of stationIds) {
    const row: Record<string, string> = {};
    for (const dest of stationIds) {
      row[dest] = orig === dest ? "EXCURSION" : "STD";
    }
    od[orig] = row;
  }
  const fares: FareTable = {
    currency: "USD",
    categories: [
      { key: "clipper", description: "Adult Clipper (base fare)" },
      { key: "youth", riderCategoryId: "5", description: "Youth Clipper" },
      { key: "senior", riderCategoryId: "2", description: "Senior/Disabled Clipper" },
      { key: "start", riderCategoryId: "16", description: "Clipper START" },
    ],
    fares: {
      EXCURSION: { clipper: 675, youth: 335, senior: 250, start: 335 },
      STD: { clipper: 450, youth: 225, senior: 165, start: 225 },
    },
    od,
  };

  const transfers: TransferRule[] = [
    {
      fromStopId: "A50-2",
      toStopId: "A50-1",
      transferType: 2,
      minTransferTimeSec: 0,
      fromRouteId: "4",
      toRouteId: "11",
    },
    {
      fromStopId: "A50-1",
      toStopId: "A50-1",
      transferType: 2,
      minTransferTimeSec: 0,
      fromRouteId: "12",
      toRouteId: "4",
    },
    {
      fromStopId: "A50-1",
      toStopId: "A50-1",
      transferType: 2,
      minTransferTimeSec: 0,
      fromRouteId: "3",
      toRouteId: "11",
    },
    {
      fromStopId: "K30-2",
      toStopId: "K30-4",
      transferType: 2,
      minTransferTimeSec: 0,
      fromRouteId: "4",
      toRouteId: "1",
    },
    {
      fromStopId: "K30-4",
      toStopId: "K30-1",
      transferType: 2,
      minTransferTimeSec: 0,
      fromRouteId: "1",
      toRouteId: "3",
    },
    {
      fromStopId: "M10-1",
      toStopId: "M10-2",
      transferType: 2,
      minTransferTimeSec: 0,
      fromRouteId: "11",
      toRouteId: "2",
    },
    { fromStopId: "K20-1", toStopId: "K20-2", transferType: 2, minTransferTimeSec: 120 },
  ];

  return { stations, lines, timetable, fares, shapes, transfers };
}

/** Canonical weekday service date inside `createSyntheticData()`'s calendar. */
export const SYNTHETIC_WEEKDAY = "20261119";

/** Real checked-in `@tidebound/bart-data` bundle assembled as `BartStaticData`. */
export function getRealBartStaticData(): BartStaticData {
  return {
    stations: bartData.stations,
    lines: bartData.lines,
    timetable: bartData.timetable,
    fares: bartData.fares,
    shapes: bartData.shapes,
    transfers: bartData.transfers,
    segmentProfiles: bartData.segmentProfiles,
  };
}

/**
 * Dynamically pick a date inside `meta.calendarStartDate..meta.calendarEndDate`
 * with full rail service (defaulting to a non-holiday Wednesday).
 */
export function findActiveServiceDate(
  data: BartStaticData = getRealBartStaticData(),
  targetWeekday: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 2,
): string {
  const services = Object.values(data.timetable.services);
  const start = bartData.meta.calendarStartDate;
  const end = bartData.meta.calendarEndDate;
  let candidate = start;
  while (candidate <= end) {
    if (gtfsWeekdayIndex(candidate) === targetWeekday) {
      const activeCount = services.filter((cal) => isServiceActiveOnDate(cal, candidate)).length;
      if (activeCount > 0) {
        return candidate;
      }
    }
    candidate = shiftGtfsDate(candidate, 1);
  }
  throw new Error(`No active service date found between ${start} and ${end}`);
}
