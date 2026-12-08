import { rideLogImportSchema } from "@tidebound/bart-data/schemas";
import type { RideLogEntry } from "@tidebound/bart-math";
import { STORAGE_KEYS } from "@tidebound/bart-ui";

export const MAX_RIDE_LOG_ENTRIES = 1_000;
export const MAX_DISMISSED_SYNC_RECEIPTS = 50;
export const RIDE_LOGBOOK_EVENT = "tidebound:ride-logbook";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getStorage(storage?: StorageLike | null): StorageLike | null {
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

function emitLogbookChange() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(RIDE_LOGBOOK_EVENT));
  }
}

export function buildSyncReceiptId(code: string, serviceDate: string, riderId: string): string {
  return `sync:${code}:${serviceDate}:${riderId}`;
}

export function readRideLogbook(storage?: StorageLike | null): RideLogEntry[] {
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
  storage?: StorageLike | null,
): RideLogEntry[] {
  const store = getStorage(storage);
  const capped = [...entries]
    .sort((a, b) => b.completedAtMs - a.completedAtMs)
    .slice(0, MAX_RIDE_LOG_ENTRIES);
  if (store) {
    try {
      store.setItem(STORAGE_KEYS.rideLogbook, JSON.stringify(capped));
      emitLogbookChange();
    } catch {
      // Ignore storage quota / private-browsing errors.
    }
  }
  return capped;
}

export function upsertRideLogEntry(
  entry: RideLogEntry,
  storage?: StorageLike | null,
): RideLogEntry[] {
  const existing = readRideLogbook(storage);
  const filtered = existing.filter((e) => e.id !== entry.id);
  return writeRideLogbook([entry, ...filtered], storage);
}

export function removeRideLogEntry(id: string, storage?: StorageLike | null): RideLogEntry[] {
  const existing = readRideLogbook(storage);
  return writeRideLogbook(
    existing.filter((e) => e.id !== id),
    storage,
  );
}

export function clearRideLogbook(storage?: StorageLike | null): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    store.removeItem(STORAGE_KEYS.rideLogbook);
    emitLogbookChange();
  } catch {
    // Ignore storage errors.
  }
}

export function readDismissedSyncReceipts(storage?: StorageLike | null): string[] {
  const store = getStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_KEYS.dismissedSyncReceipts);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .slice(0, MAX_DISMISSED_SYNC_RECEIPTS);
  } catch {
    return [];
  }
}

export function isSyncReceiptDismissed(id: string, storage?: StorageLike | null): boolean {
  return readDismissedSyncReceipts(storage).includes(id);
}

export function dismissSyncReceipt(id: string, storage?: StorageLike | null): string[] {
  const store = getStorage(storage);
  const next = [id, ...readDismissedSyncReceipts(storage).filter((x) => x !== id)].slice(
    0,
    MAX_DISMISSED_SYNC_RECEIPTS,
  );
  if (store) {
    try {
      store.setItem(STORAGE_KEYS.dismissedSyncReceipts, JSON.stringify(next));
    } catch {
      // Ignore storage errors.
    }
  }
  return next;
}

export function undismissSyncReceipt(id: string, storage?: StorageLike | null): string[] {
  const store = getStorage(storage);
  const next = readDismissedSyncReceipts(storage).filter((x) => x !== id);
  if (store) {
    try {
      store.setItem(STORAGE_KEYS.dismissedSyncReceipts, JSON.stringify(next));
    } catch {
      // Ignore storage errors.
    }
  }
  return next;
}

export function subscribeRideLogbook(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEYS.rideLogbook || e.key === null) listener();
  };
  window.addEventListener(RIDE_LOGBOOK_EVENT, listener);
  window.addEventListener("storage", onStorage);
  window.addEventListener("tidebound:reset-local-data", listener);
  return () => {
    window.removeEventListener(RIDE_LOGBOOK_EVENT, listener);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("tidebound:reset-local-data", listener);
  };
}

export function serializeRideLogbookExport(entries: readonly RideLogEntry[]): string {
  return JSON.stringify(
    {
      version: 1 as const,
      exportedAt: new Date().toISOString(),
      entries,
    },
    null,
    2,
  );
}

export type RideLogImportResult =
  | {
      ok: true;
      merged: RideLogEntry[];
      addedCount: number;
      skippedCount: number;
    }
  | {
      ok: false;
      error: string;
    };

export function parseAndMergeRideLogbookImport(
  rawJson: string,
  existingEntries: readonly RideLogEntry[],
): RideLogImportResult {
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "File is not valid JSON." };
  }

  const validated = rideLogImportSchema.safeParse(rawParsed);
  if (!validated.success) {
    return {
      ok: false,
      error: "File does not match Tidebound's ride logbook format.",
    };
  }

  const incoming = Array.isArray(validated.data) ? validated.data : validated.data.entries;
  const seenIds = new Set(existingEntries.map((e) => e.id));
  const added: RideLogEntry[] = [];
  let skippedCount = 0;

  for (const entry of incoming) {
    if (seenIds.has(entry.id)) {
      skippedCount++;
      continue;
    }
    seenIds.add(entry.id);
    added.push(entry);
  }

  const merged = [...existingEntries, ...added]
    .sort((a, b) => b.completedAtMs - a.completedAtMs)
    .slice(0, MAX_RIDE_LOG_ENTRIES);

  return {
    ok: true,
    merged,
    addedCount: added.length,
    skippedCount,
  };
}
