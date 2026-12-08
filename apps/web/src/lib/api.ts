import type { StationId } from "@tidebound/bart-data";
import {
  calculateAllFares,
  toServiceClock,
  type Disruption,
  type FareCategoryKey,
  type OverrideTrainCandidate,
  type RealtimeOverlay,
  type ScheduledDeparture,
  type SyncAvailabilityResult,
  type SyncCarPosition,
  type SyncItinerary,
  type SyncPadding,
  type SyncPriority,
  type TrainPosition,
  type TripItinerary,
} from "@tidebound/bart-math";

import { getStationName, loadFareTable } from "./bart-static";
import { serverNowMs } from "./server-clock";
import type {
  EnrichedDeparture,
  ItineraryWithWarnings,
  LineHealth,
  PlannedAdvisory,
  ServiceAlert,
  SnapshotMeta,
  SyncDestinationRequest,
  SyncSession,
  TrackedTrain,
  UpcomingStop,
} from "./types";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** True when an error means the server couldn't be reached (network/timeout/5xx), not a 4xx. */
export function isOfflineError(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status >= 500;
}

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (typeof window !== "undefined") {
    return `${window.location.protocol}//${window.location.hostname}:4000`;
  }
  return "http://localhost:4000";
}

export const DEFAULT_TIMEOUT_MS = 5_500;
export const SYNC_CHECK_TIMEOUT_MS = 12_000;
export const SYNC_MUTATION_TIMEOUT_MS = 20_000;

async function requestJson<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const callerSignal = init?.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    const res = await fetch(`${getApiBaseUrl()}${path}`, {
      ...init,
      signal: controller.signal,
      ...(init?.cache !== undefined ? { cache: init.cache } : {}),
      headers: {
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...init?.headers,
      },
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const errMsg =
        data && typeof data === "object" && "error" in data && typeof data.error === "string"
          ? data.error
          : `Request failed (${res.status})`;
      throw new ApiError(res.status, errMsg);
    }
    if (data && typeof data === "object" && "snapshot" in data) {
      const snap = (data as { snapshot?: unknown }).snapshot;
      if (snap && typeof snap === "object") {
        const snapObj = snap as {
          updatedAtMs?: unknown;
          ageMs?: unknown;
          httpAgeMs?: number;
        };
        if (
          typeof snapObj.updatedAtMs === "number" &&
          Number.isFinite(snapObj.updatedAtMs) &&
          typeof snapObj.ageMs === "number" &&
          Number.isFinite(snapObj.ageMs)
        ) {
          const ageHeader = res.headers.get("age");
          const ageSec = ageHeader !== null ? Number(ageHeader) : Number.NaN;
          const ageHeaderMs = Number.isFinite(ageSec) && ageSec > 0 ? ageSec * 1000 : 0;

          let effectiveHttpAgeMs = ageHeaderMs;
          const dateHeader = res.headers.get("date");
          if (dateHeader) {
            const dateMs = Date.parse(dateHeader);
            if (Number.isFinite(dateMs)) {
              const bodyServerTimeMs = snapObj.updatedAtMs + snapObj.ageMs;
              const dateDeltaMs = dateMs + ageHeaderMs - bodyServerTimeMs;
              if (dateDeltaMs > 1_000 && dateDeltaMs < 300_000) {
                effectiveHttpAgeMs = Math.max(ageHeaderMs, dateDeltaMs);
              }
            }
          }

          if (effectiveHttpAgeMs > 0) {
            snapObj.httpAgeMs = effectiveHttpAgeMs;
          }
        }
      }
    }
    return data as T;
  } catch (err) {
    if (timedOut) {
      throw new Error("Request timed out");
    }
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

interface RawBackendDeparture {
  destinationStationId?: string;
  destinationName: string;
  minutes: number;
  isLeaving: boolean;
  platformCode: string;
  scheduledPlatformCode?: string | null;
  platformChanged?: boolean;
  direction?: string;
  lineId?: string;
  length?: number;
  delaySec?: number;
  resolved: {
    tripId: string;
    lineId: string;
    directionId?: 0 | 1;
    destinationStationId: StationId;
    departureSec: number;
    scheduledDepartureSec: number;
    platformCode: string;
    platformMatched?: boolean;
    realtime: boolean;
    isLastTrain?: boolean;
    nextAfterSec?: number | null;
    scheduledHeadwaySec?: number | null;
  } | null;
}

interface AlertsResponse {
  alerts: ServiceAlert[];
  /** Missing from backends deployed before planned advisories existed. */
  planned?: PlannedAdvisory[];
  /** Missing from backends deployed before T-39 Line Health existed. */
  lineHealth?: LineHealth[];
  snapshot: SnapshotMeta;
}

export async function fetchAlerts(opts?: { signal?: AbortSignal }): Promise<AlertsResponse> {
  return requestJson<AlertsResponse>("/v1/alerts", { signal: opts?.signal });
}

export async function fetchOverlay(opts?: { signal?: AbortSignal }): Promise<{
  overlay: RealtimeOverlay;
  snapshot: SnapshotMeta;
}> {
  return requestJson<{ overlay: RealtimeOverlay; snapshot: SnapshotMeta }>("/v1/overlay", {
    signal: opts?.signal,
  });
}

export async function fetchDepartures(
  stationId: StationId,
  opts?: { signal?: AbortSignal },
): Promise<{
  departures: EnrichedDeparture[];
  alerts: ServiceAlert[];
  snapshot: SnapshotMeta;
}> {
  const res = await requestJson<{
    departures: RawBackendDeparture[];
    /** Missing from backends deployed before timetable departures existed. */
    scheduled?: ScheduledDeparture[];
    alerts: ServiceAlert[];
    snapshot: SnapshotMeta;
  }>(`/v1/departures/${encodeURIComponent(stationId)}`, { signal: opts?.signal });

  const departures: EnrichedDeparture[] = res.departures.map((raw, idx) => {
    const r = raw.resolved;
    const delaySec = raw.delaySec ?? (r ? r.departureSec - r.scheduledDepartureSec : 0);
    // Prefer live ETD platformCode over scheduled resolved platformCode (T-36 single-tracking).
    const platformCode = raw.platformCode || r?.platformCode || "";
    const scheduledPlatformCode =
      raw.scheduledPlatformCode !== undefined ? raw.scheduledPlatformCode : r?.platformCode || null;
    const platformChanged =
      typeof raw.platformChanged === "boolean"
        ? raw.platformChanged
        : Boolean(
            r &&
            platformCode &&
            scheduledPlatformCode &&
            (r.platformMatched === false || scheduledPlatformCode !== platformCode),
          );
    return {
      id: `${stationId}-${platformCode}-${r?.tripId ?? `raw-${idx}`}-${raw.minutes}`,
      destinationStationId: r?.destinationStationId ?? raw.destinationStationId ?? "",
      destinationName: raw.destinationName,
      platformCode,
      scheduledPlatformCode,
      platformChanged,
      direction: raw.direction ?? "",
      lineId: r?.lineId ?? raw.lineId ?? "grey",
      length: raw.length,
      minutes: raw.minutes,
      isLeaving: raw.isLeaving,
      delaySec,
      departureSec: r?.departureSec ?? 0,
      tripId: r?.tripId ?? null,
      realtime: r?.realtime ?? true,
      ...(r?.isLastTrain !== undefined ? { isLastTrain: r.isLastTrain } : {}),
      ...(r?.nextAfterSec !== undefined ? { nextAfterSec: r.nextAfterSec } : {}),
      ...(r?.scheduledHeadwaySec !== undefined
        ? { scheduledHeadwaySec: r.scheduledHeadwaySec }
        : {}),
    };
  });

  const nowSec = toServiceClock(new Date(serverNowMs())).timeSec;
  for (const s of res.scheduled ?? []) {
    departures.push({
      id: `${stationId}-${s.platformCode}-${s.tripId}-schedule`,
      destinationStationId: s.destinationStationId,
      destinationName: getStationName(s.destinationStationId),
      platformCode: s.platformCode,
      direction: s.direction,
      lineId: s.lineId,
      minutes: Math.max(0, Math.round((s.departureSec - nowSec) / 60)),
      isLeaving: false,
      delaySec: s.delaySec,
      departureSec: s.departureSec,
      tripId: s.tripId,
      realtime: s.realtime,
      fromSchedule: true,
      ...(s.isLastTrain !== undefined ? { isLastTrain: s.isLastTrain } : {}),
      ...(s.nextAfterSec !== undefined ? { nextAfterSec: s.nextAfterSec } : {}),
      ...(s.scheduledHeadwaySec !== undefined
        ? { scheduledHeadwaySec: s.scheduledHeadwaySec }
        : {}),
    });
  }

  return {
    departures,
    alerts: res.alerts,
    snapshot: res.snapshot,
  };
}

export async function fetchTrains(
  lineId?: string,
  opts?: { signal?: AbortSignal },
): Promise<{ trains: TrackedTrain[]; disruptions: Disruption[]; snapshot: SnapshotMeta }> {
  const qs = lineId ? `?lineId=${encodeURIComponent(lineId)}` : "";
  const res = await requestJson<{
    trains: TrainPosition[];
    disruptions?: Disruption[];
    snapshot: SnapshotMeta;
  }>(`/v1/trains${qs}`, { signal: opts?.signal });
  return {
    trains: res.trains.map((t) => ({ ...t, upcomingStops: [] })),
    disruptions: res.disruptions ?? [],
    snapshot: res.snapshot,
  };
}

export async function fetchTrainDetail(
  tripId: string,
  opts?: { signal?: AbortSignal },
): Promise<{
  train: TrainPosition & { upcomingStops: UpcomingStop[] };
  snapshot: SnapshotMeta;
}> {
  return requestJson<{
    train: TrainPosition & { upcomingStops: UpcomingStop[] };
    snapshot: SnapshotMeta;
  }>(`/v1/trains/${encodeURIComponent(tripId)}`, { signal: opts?.signal });
}

interface BackendTripItinerary extends TripItinerary {
  warnings: ServiceAlert[];
}

export async function fetchTrips(params: {
  origin: StationId;
  destination: StationId;
  mode?: "departAt" | "arriveBy";
  serviceDate?: string;
  timeSec?: number;
  maxResults?: number;
  fareCategory?: FareCategoryKey;
  avoidElevatorOutages?: boolean;
  signal?: AbortSignal;
}): Promise<{ itineraries: ItineraryWithWarnings[]; snapshot: SnapshotMeta }> {
  const [res, fares] = await Promise.all([
    requestJson<{
      itineraries: BackendTripItinerary[];
      snapshot: SnapshotMeta;
    }>("/v1/trip", {
      method: "POST",
      signal: params.signal,
      body: JSON.stringify({
        origin: params.origin,
        destination: params.destination,
        mode: params.mode,
        serviceDate: params.serviceDate,
        timeSec: params.timeSec,
        maxResults: params.maxResults ?? 4,
        fareCategory: params.fareCategory,
        avoidElevatorOutages: params.avoidElevatorOutages,
      }),
    }),
    loadFareTable(),
  ]);

  const allFares = calculateAllFares(fares, params.origin, params.destination);

  const itineraries: ItineraryWithWarnings[] = res.itineraries.map((item, idx) => {
    const legKey = item.legs.map((l) => `${l.tripId}:${l.departureSec}`).join("|");
    return {
      ...item,
      id: legKey || `trip-${idx}-${item.departureSec}`,
      allFares,
    };
  });

  return {
    itineraries,
    snapshot: res.snapshot,
  };
}

export async function checkSyncAvailability(params: {
  origin: StationId;
  destination?: StationId;
  nexusHint?: StationId;
  serviceDate?: string;
  timeSec?: number;
  code?: string;
  signal?: AbortSignal;
}): Promise<SyncAvailabilityResult & { snapshot: SnapshotMeta }> {
  const qs = new URLSearchParams({ origin: params.origin });
  if (params.destination) qs.set("destination", params.destination);
  if (params.nexusHint) qs.set("nexusHint", params.nexusHint);
  if (params.serviceDate) qs.set("serviceDate", params.serviceDate);
  if (params.timeSec !== undefined) qs.set("timeSec", String(params.timeSec));
  if (params.code) qs.set("code", params.code.trim().toUpperCase());
  return requestJson<SyncAvailabilityResult & { snapshot: SnapshotMeta }>(
    `/v1/sync/check?${qs.toString()}`,
    { signal: params.signal },
    SYNC_CHECK_TIMEOUT_MS,
  );
}

function encodeCode(code: string): string {
  return encodeURIComponent(code.trim().toUpperCase());
}

function tokenHeaders(riderToken?: string | null): Record<string, string> {
  return riderToken ? { "x-rider-token": riderToken } : {};
}

export async function createSyncSession(params: {
  origin: StationId;
  label?: string;
  destination?: StationId;
  nexusHint?: StationId;
  priority?: SyncPriority;
  padding?: SyncPadding;
}): Promise<{ session: SyncSession; riderId: string; riderToken: string; snapshot: SnapshotMeta }> {
  return requestJson<{
    session: SyncSession;
    riderId: string;
    riderToken: string;
    snapshot: SnapshotMeta;
  }>(
    "/v1/sync",
    {
      method: "POST",
      body: JSON.stringify(params),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function getSyncSession(
  code: string,
  opts?: { signal?: AbortSignal },
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}`,
    { signal: opts?.signal },
  );
}

export async function joinSyncSession(
  code: string,
  params: { origin: StationId; label?: string },
): Promise<{ session: SyncSession; riderId: string; riderToken: string; snapshot: SnapshotMeta }> {
  return requestJson<{
    session: SyncSession;
    riderId: string;
    riderToken: string;
    snapshot: SnapshotMeta;
  }>(
    `/v1/sync/${encodeCode(code)}/join`,
    {
      method: "POST",
      body: JSON.stringify(params),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function updateSyncSession(
  code: string,
  riderToken: string,
  params: {
    destination?: StationId | null;
    nexusHint?: StationId | null;
    priority?: SyncPriority;
    padding?: SyncPadding;
    isLocked?: boolean;
  },
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}`,
    {
      method: "PATCH",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify(params),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function endSyncSession(
  code: string,
  riderToken: string,
): Promise<{ ok: boolean; code: string }> {
  return requestJson<{ ok: boolean; code: string }>(`/v1/sync/${encodeCode(code)}`, {
    method: "DELETE",
    headers: tokenHeaders(riderToken),
  });
}

export async function transferSyncHost(
  code: string,
  riderToken: string,
  nextHostRiderId: string,
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}/host`,
    {
      method: "POST",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify({ nextHostRiderId }),
    },
  );
}

export async function updateSyncRider(
  code: string,
  riderId: string,
  riderToken: string,
  params: {
    origin?: StationId;
    label?: string;
    earliestDepartureSec?: number | null;
    readyMode?: "ON_TIME" | "CATCH_NEXT";
    carPosition?: SyncCarPosition | null;
  },
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}/riders/${encodeURIComponent(riderId)}`,
    {
      method: "PATCH",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify(params),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function removeSyncRider(
  code: string,
  riderId: string,
  riderToken: string,
): Promise<{ ok: boolean; deletedRoom: boolean; session: SyncSession | null }> {
  return requestJson<{ ok: boolean; deletedRoom: boolean; session: SyncSession | null }>(
    `/v1/sync/${encodeCode(code)}/riders/${encodeURIComponent(riderId)}`,
    {
      method: "DELETE",
      headers: tokenHeaders(riderToken),
    },
  );
}

export async function createSyncChangeRequest(
  code: string,
  riderToken: string,
  destination: StationId | null,
): Promise<{ request: SyncDestinationRequest; session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{
    request: SyncDestinationRequest;
    session: SyncSession;
    snapshot: SnapshotMeta;
  }>(
    `/v1/sync/${encodeCode(code)}/requests`,
    {
      method: "POST",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify({ destination }),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function resolveSyncChangeRequest(
  code: string,
  requestId: string,
  riderToken: string,
  decision: "APPROVE" | "DECLINE",
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}/requests/${encodeURIComponent(requestId)}/resolve`,
    {
      method: "POST",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify({ decision }),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function cancelSyncChangeRequest(
  code: string,
  requestId: string,
  riderToken: string,
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}/requests/${encodeURIComponent(requestId)}`,
    {
      method: "DELETE",
      headers: tokenHeaders(riderToken),
    },
  );
}

export type SyncRiderProgressAction =
  | "BOARDED"
  | "MISSED"
  | "UNDO_BOARDED"
  | "OVERRIDE_TRAIN"
  | "UNDO_OVERRIDE"
  | "MADE_IT"
  | "SWITCH_TO_STANDBY"
  | "ARRIVED"
  | "MISSED_STOP"
  | "UNDO_TRANSFER";

export async function fetchOverrideTrains(
  code: string,
  riderId: string,
  riderToken: string,
  opts?: { signal?: AbortSignal },
): Promise<{
  stationId: StationId;
  trains: OverrideTrainCandidate[];
  snapshot: SnapshotMeta;
}> {
  return requestJson<{
    stationId: StationId;
    trains: OverrideTrainCandidate[];
    snapshot: SnapshotMeta;
  }>(`/v1/sync/${encodeCode(code)}/riders/${encodeURIComponent(riderId)}/override-trains`, {
    headers: tokenHeaders(riderToken),
    signal: opts?.signal,
  });
}

export async function submitSyncRiderProgress(
  code: string,
  riderId: string,
  riderToken: string,
  payload: {
    action: SyncRiderProgressAction;
    tripId?: string;
    carPosition?: SyncCarPosition | null;
  },
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}/riders/${encodeURIComponent(riderId)}/progress`,
    {
      method: "POST",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify(payload),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}

export async function nudgeSyncRider(
  code: string,
  targetRiderId: string,
  riderToken: string,
): Promise<{ session: SyncSession; snapshot: SnapshotMeta }> {
  return requestJson<{ session: SyncSession; snapshot: SnapshotMeta }>(
    `/v1/sync/${encodeCode(code)}/riders/${encodeURIComponent(targetRiderId)}/nudge`,
    {
      method: "POST",
      headers: tokenHeaders(riderToken),
    },
  );
}

export async function planSyncSession(
  code: string,
  params?: {
    destination?: StationId;
    nexusHint?: StationId;
    priority?: SyncPriority;
    padding?: SyncPadding;
    fareCategory?: FareCategoryKey;
  },
  riderToken?: string | null,
): Promise<{
  session: SyncSession;
  itinerary: SyncItinerary | null;
  snapshot: SnapshotMeta;
}> {
  return requestJson<{
    session: SyncSession;
    itinerary: SyncItinerary | null;
    snapshot: SnapshotMeta;
  }>(
    `/v1/sync/${encodeCode(code)}/plan`,
    {
      method: "POST",
      headers: tokenHeaders(riderToken),
      body: JSON.stringify(params ?? {}),
    },
    SYNC_MUTATION_TIMEOUT_MS,
  );
}
