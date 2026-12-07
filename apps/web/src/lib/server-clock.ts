import { STORAGE_KEYS } from "@tidebound/bart-ui";

import type { SnapshotMeta } from "./types";

// Countdowns compare server times with "now", so a device clock that runs a few minutes fast
// shows every train as "Leaving". Every response carries the server's time
// (`updatedAtMs + ageMs`); "now" is the device clock plus the gap measured at the last one
// (OFFLINE.md §4.5). Network latency makes it a fraction of a second behind, which is fine.
let offsetMs = 0;
let hydrated = false;

function hydrateOffset(): void {
  if (hydrated) return;
  hydrated = true;
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.serverClockOffset);
    if (!raw) return;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      offsetMs = parsed;
    }
  } catch {
    // Ignore storage access errors in private browsing or restricted contexts.
  }
}

/** Record the server's clock from a response's snapshot, received at `deviceNowMs`. */
export function noteServerTime(
  snapshot: SnapshotMeta,
  deviceNowMs: number = Date.now(),
  httpAgeMs: number = 0,
): void {
  if (snapshot.updatedAtMs === null || snapshot.ageMs === null) return;
  const extraAgeMs = Math.max(
    Number.isFinite(httpAgeMs) && httpAgeMs > 0 ? httpAgeMs : 0,
    typeof snapshot.httpAgeMs === "number" &&
      Number.isFinite(snapshot.httpAgeMs) &&
      snapshot.httpAgeMs > 0
      ? snapshot.httpAgeMs
      : 0,
  );
  offsetMs = snapshot.updatedAtMs + snapshot.ageMs + extraAgeMs - deviceNowMs;
  hydrated = true;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEYS.serverClockOffset, String(offsetMs));
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }
}

/** The server's "now" in epoch ms, from the device clock plus the last measured offset. */
export function serverNowMs(deviceNowMs: number = Date.now()): number {
  hydrateOffset();
  return deviceNowMs + offsetMs;
}

/** Test hook to reset in-memory clock offset and re-read from localStorage on next call. */
export function resetServerClockForTest(): void {
  offsetMs = 0;
  hydrated = false;
}
