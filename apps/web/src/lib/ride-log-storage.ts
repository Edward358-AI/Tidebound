import type { RideLogEntry } from "@tidebound/bart-math";
import { STORAGE_KEYS } from "@tidebound/bart-ui";

export const MAX_RIDE_LOG_ENTRIES = 1_000;
export const RIDE_LOGBOOK_EVENT = "tidebound:ride-logbook";

function getStorage(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (storage !== undefined) return storage;
  return typeof window !== "undefined" ? window.localStorage : null;
}

function isRideLogEntryLike(raw: unknown): raw is RideLogEntry {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    e.id.length > 0 &&
    e.version === 1 &&
    (e.mode === "solo" || e.mode === "sync") &&
    typeof e.serviceDate === "string" &&
    typeof e.originStationId === "string" &&
    typeof e.destinationStationId === "string" &&
    Array.isArray(e.legs) &&
    typeof e.completedAtMs === "number" &&
    Number.isFinite(e.completedAtMs)
  );
}

export function readRideLogbook(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): RideLogEntry[] {
  const store = getStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_KEYS.rideLogbook);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRideLogEntryLike);
  } catch {
    return [];
  }
}

export function writeRideLogbook(
  entries: readonly RideLogEntry[],
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): RideLogEntry[] {
  const store = getStorage(storage);
  const capped = [...entries]
    .sort((a, b) => b.completedAtMs - a.completedAtMs)
    .slice(0, MAX_RIDE_LOG_ENTRIES);
  if (store) {
    try {
      store.setItem(STORAGE_KEYS.rideLogbook, JSON.stringify(capped));
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(RIDE_LOGBOOK_EVENT));
      }
    } catch {
      // Ignore storage quota / private-browsing errors.
    }
  }
  return capped;
}

export function upsertRideLogEntry(
  entry: RideLogEntry,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): RideLogEntry[] {
  const existing = readRideLogbook(storage);
  const filtered = existing.filter((e) => e.id !== entry.id);
  return writeRideLogbook([entry, ...filtered], storage);
}

export function removeRideLogEntry(
  id: string,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): RideLogEntry[] {
  const existing = readRideLogbook(storage);
  return writeRideLogbook(
    existing.filter((e) => e.id !== id),
    storage,
  );
}
