import type {
  FareTable,
  Line,
  SegmentProfiles,
  Shapes,
  Station,
  Timetable,
  TransferRule,
} from "@tidebound/bart-data";

/** Static BART dataset bundle passed into bart-math pure functions. */
export interface BartStaticData {
  stations: Station[];
  lines: Line[];
  timetable: Timetable;
  fares: FareTable;
  shapes: Shapes;
  transfers: TransferRule[];
  segmentProfiles?: SegmentProfiles;
}

/**
 * Transit clock anchored to BART's GTFS service day (`America/Los_Angeles`).
 * Post-midnight trips before 03:00 AM belong to the prior serviceDate with
 * `timeSec >= 86400`.
 */
export interface ServiceClock {
  /** GTFS YYYYMMDD date of the active service day. */
  serviceDate: string;
  /** Seconds since GTFS midnight of `serviceDate` (may exceed 86400). */
  timeSec: number;
}

/** Per-stop realtime prediction update inside a TripUpdateOverlay. */
export interface StopTimeUpdate {
  /** 0-based index into `trip.stopTimes`, if known. */
  stopIndex?: number;
  /** Platform GTFS stop_id (e.g. "A50-1") or 4-letter station id (e.g. "BAYF"). */
  stopId?: string;
  arrivalDelaySec?: number;
  arrivalTimeSec?: number;
  departureDelaySec?: number;
  departureTimeSec?: number;
  skipped?: boolean;
}

/** Realtime prediction overlay for a single GTFS trip. */
export interface TripUpdateOverlay {
  tripId: string;
  /** Optional YYYYMMDD guard; when set, ignored on other service dates. */
  serviceDate?: string;
  /** GTFS-RT `ScheduleRelationship.ADDED`: trip is unscheduled / dynamically injected (short-turn or shuttle). */
  added?: boolean;
  canceled?: boolean;
  /** Trip-wide delay fallback (seconds) when stop-level updates are absent or before the first stop update. */
  delaySec?: number;
  stopTimeUpdates?: StopTimeUpdate[];
}

/** Normalized realtime overlay derived from GTFS-RT TripUpdates. */
export interface RealtimeOverlay {
  /** Snapshot timestamp in epoch milliseconds, if known. */
  updatedAtMs?: number;
  /** Map from `tripId` to its realtime update. */
  trips: Record<string, TripUpdateOverlay>;
  /**
   * Platform `stop_id`s the feed reports only under trip IDs missing from the schedule. BART runs
   * the Antioch extension on a separate system whose trip IDs match nothing, so scheduled trains
   * at or next to these platforms have no live data of their own.
   */
  unmatchedStopIds?: string[];
}

/** Empty realtime overlay (pure static schedule). */
export const EMPTY_OVERLAY: RealtimeOverlay = { trips: {} };

/** Inclusive padding window (in minutes) for Train Sync meet/transfer buffers. */
export interface SyncPadding {
  minMinutes: number;
  maxMinutes: number;
}
