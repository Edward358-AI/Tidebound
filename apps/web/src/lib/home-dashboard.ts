import type { StationId } from "@tidebound/bart-data";
import { STORAGE_KEYS } from "@tidebound/bart-ui";

import { formatClockTime } from "./format";
import { pickLocalRiderPlan } from "./sync-perspective";
import type { SyncSession } from "./types";

export type ActiveSyncSummaryTone = "fine" | "muted" | "attention" | "critical";

export interface ActiveSyncSummary {
  tone: ActiveSyncSummaryTone;
  line: string;
}

/** Formats a single-line status summary for an active Train Sync session on the dashboard. */
export function formatActiveSyncSummary(
  session: SyncSession,
  opts: {
    myRiderId?: string | null;
    nowSec: number | null;
    getStationName: (id: StationId) => string;
  },
): ActiveSyncSummary {
  if (session.status === "WAITING") {
    return { tone: "muted", line: "Waiting for another rider" };
  }
  if (session.status === "PAUSED") {
    return { tone: "muted", line: "Sync paused" };
  }
  if (session.status === "NO_SERVICE") {
    return { tone: "critical", line: "No service right now" };
  }
  if (session.status === "NO_SERVICE_REMAINING") {
    return { tone: "critical", line: "No trains left tonight" };
  }
  if (session.status === "COMPLETED") {
    return { tone: "fine", line: "Arrived" };
  }
  if (session.status === "BROKEN") {
    return {
      tone: "critical",
      line: session.brokenReplacementItinerary
        ? "Plan broken, new train ready"
        : "Plan broken, needs replan",
    };
  }

  const tone: ActiveSyncSummaryTone = session.status === "ADJUSTED" ? "attention" : "fine";
  const localPlan = pickLocalRiderPlan(session.itinerary, opts.myRiderId);
  const firstLeg = localPlan?.legs[0];

  if (!session.itinerary || !localPlan) {
    return { tone, line: "In sync" };
  }

  if (opts.nowSec === null) {
    return { tone, line: `Board at ${formatClockTime(localPlan.departureSec)}` };
  }

  const boardDeltaSec = localPlan.departureSec - opts.nowSec;
  const meetDeltaSec = session.itinerary.meetTimeSec - opts.nowSec;
  const arriveDeltaSec = localPlan.finalArrivalSec - opts.nowSec;

  if (boardDeltaSec > 60) {
    const mins = Math.max(1, Math.round(boardDeltaSec / 60));
    if (session.status === "ADJUSTED") {
      return {
        tone,
        line: session.planChanged
          ? `New train, board in ${mins} min`
          : `Plan updated, board in ${mins} min`,
      };
    }
    return {
      tone,
      line: firstLeg?.originPlatformCode
        ? `Board in ${mins} min, Platform ${firstLeg.originPlatformCode}`
        : `Board in ${mins} min`,
    };
  }

  if (boardDeltaSec > -90) {
    if (session.status === "ADJUSTED") {
      return {
        tone,
        line: session.planChanged ? "New train, board now" : "Plan updated, board now",
      };
    }
    return {
      tone,
      line: firstLeg?.originPlatformCode
        ? `Board now, Platform ${firstLeg.originPlatformCode}`
        : "Board now",
    };
  }

  if (meetDeltaSec > 60) {
    const mins = Math.max(1, Math.round(meetDeltaSec / 60));
    return {
      tone,
      line: `Meeting at ${opts.getStationName(session.itinerary.meetStationId)} in ${mins} min`,
    };
  }

  if (arriveDeltaSec > 0) {
    const mins = Math.max(1, Math.round(arriveDeltaSec / 60));
    return { tone, line: `On board, ${mins} min left` };
  }

  return { tone, line: "Trip complete" };
}

/** Picks a random station ID from a list (post-mount to avoid SSR hydration mismatches). */
export function pickRandomStationId(
  stationIds: readonly StationId[],
  rng: () => number = Math.random,
): StationId | null {
  if (stationIds.length === 0) return null;
  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999999) : 0;
  const index = Math.floor(clamped * stationIds.length);
  return stationIds[index] ?? stationIds[0] ?? null;
}

/** Clamps a station carousel index into `[0, max(0, total - 1)]`. */
export function clampCarouselIndex(index: number, total: number): number {
  if (total <= 0 || !Number.isFinite(index)) return 0;
  const int = Math.trunc(index);
  return Math.min(Math.max(int, 0), total - 1);
}

/** Steps a station carousel index forward (`1`) or backward (`-1`), wrapping at both ends. */
export function stepCarouselIndex(current: number, delta: -1 | 1, total: number): number {
  if (total <= 1) return 0;
  const normalized = clampCarouselIndex(current, total);
  return (normalized + delta + total) % total;
}

/**
 * Resolves a touch drag delta into a carousel step (`1` next, `-1` previous, `0` ignore).
 * Horizontal motion must exceed `thresholdPx` and strictly dominate vertical scroll travel.
 */
export function resolveSwipeDelta(dx: number, dy: number, thresholdPx = 40): -1 | 0 | 1 {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
  if (Math.abs(dx) < thresholdPx) return 0;
  if (Math.abs(dy) >= Math.abs(dx)) return 0;
  return dx < 0 ? 1 : -1;
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readShowHomeFeatures(storage: Storage | null = defaultStorage()): boolean {
  if (!storage) return true;
  try {
    const raw = storage.getItem(STORAGE_KEYS.showHomeFeatures);
    if (raw === "0" || raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

export function writeShowHomeFeatures(
  show: boolean,
  storage: Storage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEYS.showHomeFeatures, show ? "1" : "0");
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function getManageStationsHref(hasSavedStations: boolean): string {
  return hasSavedStations ? "/departures?manage=1" : "/departures";
}

export function shouldOpenManageStationsSheet(search: string): boolean {
  return new URLSearchParams(search).get("manage") === "1";
}
