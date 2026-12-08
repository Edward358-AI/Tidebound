import { EMPTY_OVERLAY, type RealtimeOverlay } from "@tidebound/bart-math";
import { STORAGE_KEYS } from "@tidebound/bart-ui";

import type { LineHealth, PlannedAdvisory, ServiceAlert, SnapshotMeta, SyncSession } from "./types";

/** After 30 minutes without live data, cached delays are dropped in favor of the timetable. */
export const OVERLAY_MAX_AGE_MS = 30 * 60_000;

export interface StoredOverlayRecord {
  overlay: RealtimeOverlay;
  /** Device clock epoch ms when this overlay arrived. */
  receivedAtMs: number;
  /** Server's reported snapshot ageMs at arrival. */
  serverAgeMs: number;
}

export interface StoredAlertsRecord {
  alerts: ServiceAlert[];
  planned: PlannedAdvisory[];
  lineHealth?: LineHealth[];
  updatedAtMs: number | null;
  receivedAtMs: number;
}

export interface OfflineEstimateState {
  overlay: RealtimeOverlay;
  mode: "estimated" | "schedule-only";
  /** Effective age of the cached overlay in ms (`null` when using plain timetable). */
  ageMs: number | null;
}

/**
 * Resolves the overlay to use offline based on the device's own clock (never comparing device
 * clock against server `updatedAtMs`). Drops cached delays once older than 30 minutes.
 */
export function resolveOfflineOverlay(
  stored: StoredOverlayRecord | null,
  deviceNowMs: number = Date.now(),
): OfflineEstimateState {
  if (!stored || !stored.overlay || typeof stored.receivedAtMs !== "number") {
    return { overlay: EMPTY_OVERLAY, mode: "schedule-only", ageMs: null };
  }
  const serverAgeMs =
    typeof stored.serverAgeMs === "number" && Number.isFinite(stored.serverAgeMs)
      ? Math.max(0, stored.serverAgeMs)
      : 0;
  const ageMs = serverAgeMs + Math.max(0, deviceNowMs - stored.receivedAtMs);
  if (ageMs > OVERLAY_MAX_AGE_MS) {
    return { overlay: EMPTY_OVERLAY, mode: "schedule-only", ageMs: null };
  }
  return {
    overlay: stored.overlay,
    mode: "estimated",
    ageMs,
  };
}

export function readStoredOverlay(): StoredOverlayRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.offlineOverlay);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredOverlayRecord>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.overlay ||
      typeof parsed.overlay !== "object" ||
      !parsed.overlay.trips ||
      typeof parsed.receivedAtMs !== "number"
    ) {
      return null;
    }
    return {
      overlay: parsed.overlay,
      receivedAtMs: parsed.receivedAtMs,
      serverAgeMs: typeof parsed.serverAgeMs === "number" ? parsed.serverAgeMs : 0,
    };
  } catch {
    return null;
  }
}

export function writeStoredOverlay(
  overlay: RealtimeOverlay,
  snapshot: SnapshotMeta,
  deviceNowMs: number = Date.now(),
): StoredOverlayRecord {
  const cacheAgeMs =
    typeof snapshot.httpAgeMs === "number" &&
    Number.isFinite(snapshot.httpAgeMs) &&
    snapshot.httpAgeMs > 0
      ? snapshot.httpAgeMs
      : 0;
  const record: StoredOverlayRecord = {
    overlay,
    receivedAtMs: deviceNowMs,
    serverAgeMs: (snapshot.ageMs ?? 0) + cacheAgeMs,
  };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEYS.offlineOverlay, JSON.stringify(record));
    } catch {
      // Ignore quota errors in private browsing.
    }
  }
  return record;
}

export function readStoredAlerts(): StoredAlertsRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.offlineAlerts);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAlertsRecord>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.alerts)) {
      return null;
    }
    return {
      alerts: parsed.alerts,
      planned: Array.isArray(parsed.planned) ? parsed.planned : [],
      ...(Array.isArray(parsed.lineHealth) ? { lineHealth: parsed.lineHealth } : {}),
      updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : null,
      receivedAtMs: typeof parsed.receivedAtMs === "number" ? parsed.receivedAtMs : 0,
    };
  } catch {
    return null;
  }
}

export function writeStoredAlerts(
  alerts: readonly ServiceAlert[],
  planned: readonly PlannedAdvisory[],
  snapshot: SnapshotMeta,
  deviceNowMs: number = Date.now(),
  lineHealth?: readonly LineHealth[],
): StoredAlertsRecord {
  const record: StoredAlertsRecord = {
    alerts: [...alerts],
    planned: [...planned],
    ...(lineHealth ? { lineHealth: [...lineHealth] } : {}),
    updatedAtMs: snapshot.updatedAtMs,
    receivedAtMs: deviceNowMs,
  };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEYS.offlineAlerts, JSON.stringify(record));
    } catch {
      // Ignore quota errors.
    }
  }
  return record;
}

function syncCacheKey(code: string): string {
  return `tidebound.syncCache.${code.trim().toUpperCase()}`;
}

export function readStoredSyncSession(code: string): SyncSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(syncCacheKey(code));
    if (!raw) return null;
    return JSON.parse(raw) as SyncSession;
  } catch {
    return null;
  }
}

export function writeStoredSyncSession(session: SyncSession): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(syncCacheKey(session.code), JSON.stringify(session));
  } catch {
    // Ignore sessionStorage errors.
  }
}

export function clearStoredSyncSession(code: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(syncCacheKey(code));
  } catch {
    // Ignore sessionStorage errors.
  }
}
