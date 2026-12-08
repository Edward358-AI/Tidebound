import { z } from "zod";

import { FORMAT_VERSION } from "./format-version";

export { FORMAT_VERSION };

/**
 * Zod schemas for every generated dataset file. These are the single source
 * of truth for the data model: the refresh pipeline validates its output
 * against them, tests re-validate the checked-in JSON, and consumers get the
 * inferred TypeScript types.
 */

/** "YYYYMMDD", GTFS-native date encoding (kept as-is for exact round-trips). */
export const gtfsDateSchema = z.string().regex(/^\d{8}$/);

export const stationIdSchema = z.string().regex(/^[A-Z0-9]{4}$/);

export const platformSchema = z.object({
  /** Track-level GTFS stop_id, e.g. "A10-1" — what stop_times reference. */
  stopId: z.string().min(1),
  /** Rider-facing platform number from platform_code, e.g. "1". */
  code: z.string().min(1),
  lat: z.number(),
  lng: z.number(),
});

export const stationSchema = z.object({
  /** BART's four-letter station abbreviation (GTFS parent_station / zone_id). */
  id: stationIdSchema,
  name: z.string().min(1),
  lat: z.number(),
  lng: z.number(),
  platforms: z.array(platformSchema).min(1),
  /** Street entrance coordinates ([lat, lng]) from location_type=2 stops. */
  entrances: z.array(z.tuple([z.number(), z.number()])),
  /** Ids of lines whose trips stop here (rail and bus-bridge alike). */
  lines: z.array(z.string()),
  /** True when two or more rail lines stop here. */
  isTransfer: z.boolean(),
  /** Suggested circular geofence radius in meters (mobile, Phase 3). */
  geofenceRadiusM: z.number().positive(),
});

export const lineRouteSchema = z.object({
  routeId: z.string().min(1),
  directionId: z.union([z.literal(0), z.literal(1)]),
  /** Human direction label from directions.txt, e.g. "North". */
  direction: z.string(),
  longName: z.string(),
});

export const lineSchema = z.object({
  /** Stable slug, e.g. "yellow". One line groups its -N/-S route pair. */
  id: z.string().min(1),
  name: z.string().min(1),
  /** "#RRGGBB", from GTFS route_color — the canonical line palette. */
  color: z.string().regex(/^#[0-9A-F]{6}$/),
  textColor: z.string().regex(/^#[0-9A-F]{6}$/),
  kind: z.enum(["rail", "bus"]),
  /** True when BART flags the route in realtime_routes.txt. */
  realtime: z.boolean(),
  routes: z.array(lineRouteSchema).min(1),
});

export const serviceCalendarSchema = z.object({
  /** Mon..Sun flags. */
  days: z.tuple([
    z.union([z.literal(0), z.literal(1)]),
    z.union([z.literal(0), z.literal(1)]),
    z.union([z.literal(0), z.literal(1)]),
    z.union([z.literal(0), z.literal(1)]),
    z.union([z.literal(0), z.literal(1)]),
    z.union([z.literal(0), z.literal(1)]),
    z.union([z.literal(0), z.literal(1)]),
  ]),
  startDate: gtfsDateSchema,
  endDate: gtfsDateSchema,
  /** calendar_dates exception_type=1 (service added on these dates). */
  added: z.array(gtfsDateSchema),
  /** calendar_dates exception_type=2 (service removed, e.g. holidays). */
  removed: z.array(gtfsDateSchema),
  description: z.string(),
});

/**
 * [platformIndex, arrivalSec, departureSec] — platformIndex points into
 * Timetable.platforms; times are seconds since local midnight and may exceed
 * 86400 for post-midnight service (legal GTFS).
 */
export const tripStopTimeSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
]);

export const tripSchema = z.object({
  id: z.string().min(1),
  routeId: z.string().min(1),
  serviceId: z.string().min(1),
  directionId: z.union([z.literal(0), z.literal(1)]),
  headsign: z.string(),
  shapeId: z.string().optional(),
  stopTimes: z.array(tripStopTimeSchema).min(2),
});

export const timetableSchema = z.object({
  /** String table: platform stop_ids referenced by index from trip stopTimes. */
  platforms: z.array(z.string().min(1)),
  services: z.record(z.string(), serviceCalendarSchema),
  trips: z.array(tripSchema),
});

export const fareCategorySchema = z.object({
  /** Stable slug used as the price key, e.g. "clipper", "youth". */
  key: z.string().min(1),
  /** GTFS rider_category_id; absent for the base (adult Clipper) fare. */
  riderCategoryId: z.string().optional(),
  description: z.string().min(1),
});

export const fareTableSchema = z.object({
  currency: z.literal("USD"),
  categories: z.array(fareCategorySchema).min(1),
  /** fare_id → { categoryKey → price in integer cents }. */
  fares: z.record(z.string(), z.record(z.string(), z.number().int().nonnegative())),
  /** origin station → destination station → fare_id. */
  od: z.record(stationIdSchema, z.record(stationIdSchema, z.string())),
});

/** shape_id → ordered [lat, lng, distTraveled] points along the track. */
export const shapesSchema = z.record(
  z.string(),
  z.array(z.tuple([z.number(), z.number(), z.number()])).min(2),
);

export const transferRuleSchema = z.object({
  fromStopId: z.string().min(1),
  toStopId: z.string().min(1),
  /** GTFS transfer_type (2 = requires min_transfer_time). */
  transferType: z.number().int(),
  minTransferTimeSec: z.number().int().nonnegative().optional(),
  fromRouteId: z.string().optional(),
  toRouteId: z.string().optional(),
});

export const segmentProfileSchema = z.object({
  /** Empirical median station-to-station run time excluding dwell (seconds). */
  medianRunSec: z.number().positive(),
  /** Baseline GTFS scheduled run time at calibration time (seconds), to measure timetable padding. */
  scheduledRunSec: z.number().positive(),
  /** Calibrated median platform dwell at the origin station (seconds), if observed. */
  originDwellSec: z.number().nonnegative().optional(),
  /** 21 monotonically non-decreasing distance fractions in [0, 1] at 5% time steps (0.00..1.00). */
  curve: z
    .array(z.number().min(0).max(1))
    .length(21)
    .refine(
      (arr) => arr.every((v, i) => i === 0 || v >= arr[i - 1]!),
      "curve must be monotonically non-decreasing",
    ),
  /** Clean sample count aggregated into this segment (0 = physics prior only). */
  samples: z.number().int().nonnegative(),
  source: z.enum(["physics", "log-calibrated", "gps-calibrated"]),
});

export const segmentProfilesSchema = z.object({
  generatedAt: z.string(),
  /** Keyed by directed station pair "<FROM_STN>-><TO_STN>", e.g. "COLM->DALY". */
  segments: z.record(z.string().regex(/^[A-Z0-9]{4}->[A-Z0-9]{4}$/), segmentProfileSchema),
});

export const metaSchema = z.object({
  /** Version of this generated data format (not the feed). */
  formatVersion: z.string().min(1),
  feedVersion: z.string().min(1),
  publisher: z.string().min(1),
  /** feed_info window as published; BART has shipped stale end dates. */
  feedStartDate: gtfsDateSchema,
  feedEndDate: gtfsDateSchema,
  /** Actual service coverage computed from calendar.txt (authoritative). */
  calendarStartDate: gtfsDateSchema,
  calendarEndDate: gtfsDateSchema,
  fetchedAt: z.string().datetime(),
  sourceUrl: z.string().min(1),
  /**
   * BART's own file name, e.g. `google_transit_20260810-20270108_v04.zip` (schedule period and
   * revision). It identifies the feed; `feedVersion` doesn't, because BART leaves it at 72.
   */
  sourceFile: z.string().min(1),
  zipSha256: z.string().regex(/^[0-9a-f]{64}$/),
  counts: z.object({
    stations: z.number().int().nonnegative(),
    platforms: z.number().int().nonnegative(),
    entrances: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    services: z.number().int().nonnegative(),
    trips: z.number().int().nonnegative(),
    stopTimes: z.number().int().nonnegative(),
    shapePoints: z.number().int().nonnegative(),
    fareOdPairs: z.number().int().nonnegative(),
    transfers: z.number().int().nonnegative(),
  }),
});

export const rideLogLegSchema = z.object({
  lineId: z.string().min(1),
  routeId: z.string().min(1),
  tripId: z.string().min(1),
  headsign: z.string().min(1),
  originStationId: stationIdSchema,
  destinationStationId: stationIdSchema,
  scheduledDepartureSec: z.number().finite(),
  actualDepartureSec: z.number().finite(),
  scheduledArrivalSec: z.number().finite(),
  actualArrivalSec: z.number().finite(),
  departureDelaySec: z.number().finite(),
  arrivalDelaySec: z.number().finite(),
  stopCount: z.number().int().nonnegative(),
  intermediateStationIds: z.array(stationIdSchema),
  distanceM: z.number().finite().nonnegative(),
});

export const rideLogEntrySchema = z.object({
  id: z.string().min(1).max(200),
  version: z.literal(1),
  mode: z.enum(["solo", "sync"]),
  syncRiderCount: z.number().int().positive().max(16).optional(),
  serviceDate: gtfsDateSchema,
  startedAtMs: z.number().finite(),
  completedAtMs: z.number().finite(),
  originStationId: stationIdSchema,
  destinationStationId: stationIdSchema,
  legs: z.array(rideLogLegSchema).min(1),
  totalDistanceM: z.number().finite().nonnegative(),
  totalDurationSec: z.number().finite().nonnegative(),
  totalDelaySec: z.number().finite(),
  transferCount: z.number().int().nonnegative(),
  fareCents: z.number().int().nonnegative(),
  fareCategory: z.string().min(1).max(32),
  completionKind: z.enum(["arrived", "likely-arrived", "ended-early"]),
  source: z.enum(["web-manual", "mobile-gps"]),
});

export const rideLogImportSchema = z.union([
  z.array(rideLogEntrySchema),
  z.object({
    version: z.literal(1),
    exportedAt: z.string().optional(),
    entries: z.array(rideLogEntrySchema),
  }),
]);

export type Platform = z.infer<typeof platformSchema>;
export type Station = z.infer<typeof stationSchema>;
export type LineRoute = z.infer<typeof lineRouteSchema>;
export type Line = z.infer<typeof lineSchema>;
export type ServiceCalendar = z.infer<typeof serviceCalendarSchema>;
export type TripStopTime = z.infer<typeof tripStopTimeSchema>;
export type Trip = z.infer<typeof tripSchema>;
export type Timetable = z.infer<typeof timetableSchema>;
export type FareCategory = z.infer<typeof fareCategorySchema>;
export type FareTable = z.infer<typeof fareTableSchema>;
export type Shapes = z.infer<typeof shapesSchema>;
export type TransferRule = z.infer<typeof transferRuleSchema>;
export type SegmentProfile = z.infer<typeof segmentProfileSchema>;
export type SegmentProfiles = z.infer<typeof segmentProfilesSchema>;
export type Meta = z.infer<typeof metaSchema>;
