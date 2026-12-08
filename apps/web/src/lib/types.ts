import type { StationId } from "@tidebound/bart-data";
import type {
  FareCategoryKey,
  LineHealth,
  LineHealthStatus,
  MissedStopRecovery,
  RiderLegStatus,
  RiderLiveTrainStatus,
  SyncAvailabilityIssue,
  SyncBreakReason,
  SyncCarPosition,
  SyncItinerary,
  SyncPadding,
  SyncPriority,
  TrainPosition,
  TripItinerary,
} from "@tidebound/bart-math";

export type { LineHealth, LineHealthStatus };

export interface SnapshotMeta {
  version: number;
  updatedAtMs: number | null;
  ageMs: number | null;
  stale: boolean;
  /** Set by LiveDataProvider: fast feeds ("live") vs. the 60s alerts poll ("alerts"). */
  source?: "live" | "alerts";
  /** Set by the browser: server-clock time (server-clock.ts) when this arrived. Never sent by the server. */
  receivedAtMs?: number;
  /** HTTP cache/revalidation age in ms attached by api.ts for server-clock.ts. */
  httpAgeMs?: number;
}

export interface ServiceAlert {
  id: string;
  source: "gtfs-rt" | "elevator";
  header: string;
  description: string;
  cause?: string;
  effect?: string;
  url?: string;
  activePeriods: Array<{ startEpochSec?: number; endEpochSec?: number }>;
  affectedLineIds: string[];
  affectedStationIds: string[];
}

/** Upcoming work from bart.gov's planned-advisory feeds (`planned` in `GET /v1/alerts`). */
export interface PlannedAdvisory {
  id: string;
  kind: "service" | "elevator" | "escalator";
  title: string;
  /** Always an https://www.bart.gov/ page; the server drops anything else. */
  url: string;
  /** `YYYY-MM-DD` the day BART posted it, if known. */
  publishedDate: string | null;
}

export interface EnrichedDeparture {
  id: string;
  destinationStationId: string;
  destinationName: string;
  platformCode: string;
  /** Scheduled GTFS platform code when resolved (differs from live `platformCode` on overrides). */
  scheduledPlatformCode?: string | null;
  /** True when live ETD platform differs from the resolved scheduled platform. */
  platformChanged?: boolean;
  direction: string;
  lineId: string;
  length?: number;
  minutes: number;
  isLeaving: boolean;
  delaySec: number;
  departureSec: number;
  tripId: string | null;
  realtime: boolean;
  /** From the timetable, for lines BART publishes no countdowns for (the OAK connector). */
  fromSchedule?: boolean;
  /** True when computed locally in offline fallback mode. */
  estimated?: boolean;
  /** True when no later service-day train exists on this corridor. */
  isLastTrain?: boolean;
  /** Seconds until the next same-corridor departure (`null` if last train). */
  nextAfterSec?: number | null;
  /** Median scheduled headway in seconds on this corridor. */
  scheduledHeadwaySec?: number | null;
}

export interface ItineraryWithWarnings extends TripItinerary {
  id: string;
  warnings: ServiceAlert[];
  allFares: Record<FareCategoryKey, number>;
  /** True when planned locally on device in offline fallback mode. */
  estimated?: boolean;
}

export interface UpcomingStop {
  stopIndex?: number;
  stationId: StationId;
  platformStopId?: string;
  platformCode: string;
  arrivalSec: number;
  scheduledArrivalSec: number;
  delaySec: number;
  skipped?: boolean;
}

export interface TrackedTrain extends TrainPosition {
  cars?: number;
  upcomingStops: UpcomingStop[];
}

export interface SyncSessionRider {
  id: string;
  label: string;
  origin: StationId;
  initialOrigin?: StationId;
  earliestDepartureSec?: number;
  skippedTripId?: string | null;
  skippedOriginStationId?: StationId | null;
  skippedDepartureSec?: number | null;
  lastReadyToggleAtMs?: number | null;
  joinedAtMs: number;
  activeLegIndex?: number;
  progress?: RiderLegStatus;
  boardedTripId?: string | null;
  departedLegTripId?: string | null;
  previousBoardedTripId?: string | null;
  progressUpdatedAtMs?: number;
  assumedMissedAtMs?: number | null;
  assumedMissedTripId?: string | null;
  undoDeadlineMs?: number | null;
  missedStopRecovery?: MissedStopRecovery | null;
  liveTrainStatus?: RiderLiveTrainStatus | null;
  lastNudgedAtMs?: number | null;
  carPosition?: SyncCarPosition | null;
  manualOverride?: boolean;
  manualOverrideUndoDeadlineMs?: number | null;
}

export interface SyncDestinationRequest {
  id: string;
  riderId: string;
  riderLabel: string;
  destination: StationId | null;
  createdAtMs: number;
  impactSummary: string;
  compatible: boolean;
}

export type SyncSessionStatus =
  | "WAITING"
  | "SYNC_OK"
  | "ADJUSTED"
  | "PAUSED"
  | "BROKEN"
  | "NO_SERVICE"
  | "NO_SERVICE_REMAINING"
  | "COMPLETED";

export interface SyncChangedFields {
  departureTime?: boolean;
  meetTime?: boolean;
  arrivalTime?: boolean;
}

export interface SyncSession {
  code: string;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
  hostRiderId: string;
  isLocked: boolean;
  revision: number;
  nextRiderSeq?: number;
  lastChangeSummary?: string | null;
  pendingRequests?: SyncDestinationRequest[];
  riders: SyncSessionRider[];
  destination?: StationId;
  nexusHint?: StationId;
  priority?: SyncPriority;
  padding: SyncPadding;
  status: SyncSessionStatus;
  itinerary: SyncItinerary | null;
  lastSnapshotVersion: number;
  lastBreakReasons: SyncBreakReason[];
  unplannableReason?: SyncAvailabilityIssue | null;
  planChanged?: boolean;
  maxTimeShiftSec?: number;
  changedFields?: SyncChangedFields;
  brokenReplacementItinerary?: SyncItinerary | null;
  standbyItinerary?: SyncItinerary | null;
  lastReevalAtMs?: number | null;
  lastNexusChangeAtMs?: number | null;
  consecutiveAutoMisses?: number;
}

export interface StopAlarm {
  id: string;
  tripId: string;
  lineId: string;
  headsign: string;
  stationId: StationId;
  leadMinutes: 1 | 2 | 5;
  arrivalSec: number;
  delaySec: number;
  alarmSec: number;
  /** GTFS YYYYMMDD service date this alarm was armed for. */
  serviceDate?: string;
  createdAtMs: number;
  movedFromSec?: number;
  cancelReason?: string;
  pushRegistrationId?: string;
  muted?: boolean;
  /** Set when auto-armed by an active solo trip so `/` deduplicates & cleanup skips manual alarms. */
  sourceActiveTripId?: string;
  /** Target route when tapping a background push notification (`"trip"` for active trips). */
  returnPath?: "map" | "trip";
  state: "ARMED" | "FIRED" | "CANCELED";
}
