import type { StationId } from "@tidebound/bart-data";
import type {
  MissedStopRecovery,
  RealtimeOverlay,
  RiderLegStatus,
  RiderLiveTrainStatus,
  SyncAvailabilityIssue,
  SyncBreakReason,
  SyncCarPosition,
  SyncItinerary,
  SyncPadding,
  SyncPriority,
} from "@tidebound/bart-math";

export type FeedKind = "tripUpdates" | "etd" | "alerts" | "elevators" | "planned";

export interface RawEtdEstimate {
  destinationStationId?: string;
  destinationName: string;
  minutes: number;
  isLeaving: boolean;
  platformCode: string;
  direction?: string;
  lineId?: string;
  hexColor?: string;
  length?: number;
  bikeFlag?: boolean;
  delaySec?: number;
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

export type PlannedAdvisoryKind = "service" | "elevator" | "escalator";

/** Upcoming work from bart.gov's planned-advisory RSS feeds. BART gives no structured dates. */
export interface PlannedAdvisory {
  id: string;
  kind: PlannedAdvisoryKind;
  title: string;
  /** Always an https://www.bart.gov/ page. */
  url: string;
  /** The day BART posted it, `YYYY-MM-DD`, when the feed's date parses. */
  publishedDate: string | null;
}

export interface FeedError {
  atMs: number;
  message: string;
}

export interface RealtimeSnapshot {
  version: number;
  updatedAtMs: number | null;
  tripUpdatesUpdatedAtMs: number | null;
  etdUpdatedAtMs: number | null;
  alertsUpdatedAtMs: number | null;
  overlay: RealtimeOverlay;
  etdByStation: Record<string, RawEtdEstimate[]>;
  alerts: ServiceAlert[];
  plannedAdvisories: PlannedAdvisory[];
  lastErrors: Partial<Record<FeedKind, FeedError>>;
}

export interface SnapshotMeta {
  version: number;
  updatedAtMs: number | null;
  ageMs: number | null;
  stale: boolean;
}

export interface SnapshotStore {
  get(): RealtimeSnapshot;
  update(fn: (current: RealtimeSnapshot) => RealtimeSnapshot): RealtimeSnapshot;
  subscribe(listener: (snapshot: RealtimeSnapshot) => void): () => void;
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
  quietArrivalSuppressedUntilMs?: number | null;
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
  standbyItinerary?: SyncItinerary | null;
  brokenReplacementItinerary?: SyncItinerary | null;
  lastSnapshotVersion: number;
  lastBreakReasons: SyncBreakReason[];
  unplannableReason?: SyncAvailabilityIssue | null;
  lastReevalAtMs?: number;
  lastNexusChangeAtMs?: number;
  /** Consecutive unconfirmed auto-misses while no rider is boarded/arriving; >= 2 pauses the room. */
  consecutiveAutoMisses?: number;
}

export interface SessionStore {
  create(session: SyncSession): SyncSession;
  get(code: string, nowMs?: number): SyncSession | null;
  save(session: SyncSession): SyncSession;
  delete(code: string): boolean;
  listActive(nowMs?: number): SyncSession[];
  pruneExpired(nowMs?: number): number;
  setRiderToken(code: string, riderId: string, token: string): void;
  deleteRiderToken(code: string, riderId: string): void;
  getRiderIdByToken(code: string, token: string): string | null;
  flush?(): void;
}
