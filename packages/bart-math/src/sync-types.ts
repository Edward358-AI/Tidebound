import type { StationId } from "@tidebound/bart-data";

import type { FareCategoryKey } from "./fares";
import type { ResolvedStop, ResolvedTrip } from "./index-data";
import type { TripLeg, TripTransfer } from "./planner";
import type { SyncPadding } from "./types";

export const DEFAULT_HYSTERESIS_SEC = 180;
export const DEFAULT_TIME_SHIFT_TOLERANCE_SEC = 30;
export const DEFAULT_SYNC_SEARCH_WINDOW_SEC = 2 * 3600;
/** Extra margin added on top of GTFS transfer rules when transferring off a scheduled bus leg. */
export const MIN_BUS_TRANSFER_BUFFER_SEC = 600;
export const BUS_XFER_OPTS = { minBusTransferBufferSec: MIN_BUS_TRANSFER_BUFFER_SEC };

export interface SyncLockedTrip {
  tripId: string;
  /** Non-skipped stop index along the trip from which downstream exits/transfers remain valid. */
  currentStopIndex: number;
}

export interface SyncRiderInput {
  id: string;
  origin: StationId;
  /** Earliest time this rider can depart their origin (seconds since midnight). Defaults to `params.timeSec`. */
  earliestDepartureSec?: number;
  /** Set when this rider is already riding a moving train (`BOARDED`). */
  lockedTrip?: SyncLockedTrip;
  /** Trips explicitly skipped by this rider (`Catch next train`) so delays never re-select them. */
  excludedTripIds?: string[];
}

export type SyncPriority = "meet-asap" | "fastest";

export interface PlanSyncParams {
  riders: SyncRiderInput[];
  /** Optional shared destination beyond the meet point. */
  destination?: StationId;
  /** Optional preferred/constrained meeting station. */
  nexusHint?: StationId;
  /** Optimization goal when Meeting station is Auto: meet ASAP (default) or fastest final arrival. */
  priority?: SyncPriority;
  /** GTFS service date (`YYYYMMDD`). */
  serviceDate: string;
  /** Default departure floor in seconds since service-day midnight. */
  timeSec: number;
  /** Desired meet/transfer buffer window in minutes (default: 5–8 min). */
  padding?: SyncPadding;
  maxTransfersPerRider?: number;
  searchWindowSec?: number;
  fareCategory?: FareCategoryKey;
  /** Fall back outside `padding` when BART headways don't align with `[minMinutes, maxMinutes]` (default: true). */
  allowRelaxedPadding?: boolean;
  includeBus?: boolean;
}

export interface SyncRiderPlan {
  riderId: string;
  origin: StationId;
  approachLegs: TripLeg[];
  approachTransfers: TripTransfer[];
  sharedLeg: TripLeg | null;
  legs: TripLeg[];
  transfers: TripTransfer[];
  departureSec: number;
  arrivalAtMeetSec: number;
  finalArrivalSec: number;
  meetWaitSec: number;
  instructions: string[];
}

export type SyncKind = "same-train" | "nexus-board" | "nexus-meet";

export interface SyncRequestSnapshot {
  riders: Array<{
    id: string;
    origin: StationId;
    earliestDepartureSec: number;
    lockedTrip?: SyncLockedTrip;
    excludedTripIds?: string[];
  }>;
  destination?: StationId;
  nexusHint?: StationId;
  priority?: SyncPriority;
  serviceDate: string;
  timeSec: number;
  padding: SyncPadding;
  maxTransfersPerRider: number;
  searchWindowSec: number;
  fareCategory: FareCategoryKey;
  allowRelaxedPadding: boolean;
  includeBus: boolean;
}

export interface SyncItinerary {
  kind: SyncKind;
  serviceDate: string;
  meetStationId: StationId;
  sharedTripId: string | null;
  sharedLineId: string | null;
  meetTimeSec: number;
  destination: StationId | null;
  arrivalSpreadSec: number;
  totalWaitSec: number;
  withinPadding: boolean;
  scoreSec: number;
  /** Next later meet time (seconds since midnight) if a backup sync option exists on this corridor. */
  nextBackupMeetTimeSec?: number | null;
  riders: SyncRiderPlan[];
  request: SyncRequestSnapshot;
}

export interface SyncBreakReason {
  riderId: string;
  kind:
    | "TRIP_CANCELED"
    | "TRIP_UNCONFIRMED_LIVE"
    | "STOP_SKIPPED"
    | "MISSED_TRANSFER"
    | "MISSED_MEET_TRAIN";
  stationId?: StationId;
  tripId?: string;
  marginSec?: number;
  message: string;
}

export interface ReplanSyncOptions {
  /** Minimum score gain (seconds) required for a rival plan to replace a valid itinerary (default: 180). */
  hysteresisSec?: number;
  /** Minimum time delta (seconds) to emit `ADJUSTED` rather than `SYNC_OK` (default: 30). */
  timeShiftToleranceSec?: number;
  /** Optional current clock floor (seconds since midnight) applied when finding replacements or rivals. */
  nowSec?: number;
  /** Override whether to search for a better rival plan (defaults to `maxTimeShiftSec > 0`). */
  checkRival?: boolean;
}

export type ReplanSyncResult =
  | {
      status: "SYNC_OK";
      itinerary: SyncItinerary;
      maxTimeShiftSec: number;
    }
  | {
      status: "ADJUSTED";
      itinerary: SyncItinerary;
      previousItinerary: SyncItinerary;
      planChanged: boolean;
      maxTimeShiftSec: number;
      scoreImprovementSec: number;
    }
  | {
      status: "BROKEN";
      newItinerary: SyncItinerary | null;
      brokenItinerary: SyncItinerary;
      reasons: SyncBreakReason[];
    };

export interface NormalizedRider {
  id: string;
  origin: StationId;
  earliestDepartureSec: number;
  lockedTrip?: SyncLockedTrip;
  excludedTripIds?: string[];
}

export interface ResolvedLockedTrip {
  rt: ResolvedTrip;
  stops: ResolvedStop[];
  anchorStop: ResolvedStop;
}
