import { STORAGE_KEYS } from "@tidebound/bart-ui";

import { serverNowMs } from "./server-clock";

export interface ActiveSyncRecord {
  code: string;
  expiresAtMs: number;
}

export function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readActiveSync(
  nowMs: number = serverNowMs(),
  storage: Storage | null = getDefaultStorage(),
): ActiveSyncRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEYS.activeSync);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as { code?: unknown; expiresAtMs?: unknown };
    const code = typeof rec.code === "string" ? rec.code.trim().toUpperCase() : "";
    const expiresAtMs = rec.expiresAtMs;
    if (!code || typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs)) {
      return null;
    }
    if (expiresAtMs <= nowMs) {
      storage.removeItem(STORAGE_KEYS.activeSync);
      return null;
    }
    return { code, expiresAtMs };
  } catch {
    return null;
  }
}

export function writeActiveSync(
  code: string,
  expiresAtMs: number,
  storage: Storage | null = getDefaultStorage(),
): ActiveSyncRecord {
  const record: ActiveSyncRecord = {
    code: code.trim().toUpperCase(),
    expiresAtMs,
  };
  if (storage) {
    try {
      storage.setItem(STORAGE_KEYS.activeSync, JSON.stringify(record));
    } catch {
      // Ignore storage failures
    }
  }
  return record;
}

export function clearActiveSyncStorage(
  code?: string,
  storage: Storage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    if (code !== undefined) {
      const normalized = code.trim().toUpperCase();
      const raw = storage.getItem(STORAGE_KEYS.activeSync);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { code?: unknown } | null;
      const storedCode = typeof parsed?.code === "string" ? parsed.code.trim().toUpperCase() : "";
      if (storedCode !== normalized) return;
    }
    storage.removeItem(STORAGE_KEYS.activeSync);
  } catch {
    // Ignore storage failures
  }
}

const SYNC_EXPIRY_KEY = "tidebound.syncExpiry";
export const SYNC_CREDENTIALS_TTL_MS = 6 * 3600_000;
const MAX_SYNC_CREDENTIAL_ENTRIES = 20;

function readMap(key: string): Record<string, string> {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function readExpiryMap(): Record<string, number> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SYNC_EXPIRY_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function pruneExpiredSyncCredentials(nowMs: number = serverNowMs()): void {
  try {
    if (typeof window === "undefined") return;
    const riders = readMap(STORAGE_KEYS.syncRiders);
    const tokens = readMap(STORAGE_KEYS.syncTokens);
    const expiry = readExpiryMap();
    let changedRiders = false;
    let changedTokens = false;
    let changedExpiry = false;

    for (const [code, exp] of Object.entries(expiry)) {
      if (exp <= nowMs) {
        if (code in riders) {
          delete riders[code];
          changedRiders = true;
        }
        if (code in tokens) {
          delete tokens[code];
          changedTokens = true;
        }
        delete expiry[code];
        changedExpiry = true;
      }
    }

    const allCodes = Array.from(new Set([...Object.keys(riders), ...Object.keys(tokens)]));
    if (allCodes.length > MAX_SYNC_CREDENTIAL_ENTRIES) {
      allCodes.sort((a, b) => (expiry[a] ?? 0) - (expiry[b] ?? 0));
      for (const code of allCodes.slice(0, allCodes.length - MAX_SYNC_CREDENTIAL_ENTRIES)) {
        if (code in riders) {
          delete riders[code];
          changedRiders = true;
        }
        if (code in tokens) {
          delete tokens[code];
          changedTokens = true;
        }
        if (code in expiry) {
          delete expiry[code];
          changedExpiry = true;
        }
      }
    }

    if (changedRiders) {
      window.localStorage.setItem(STORAGE_KEYS.syncRiders, JSON.stringify(riders));
    }
    if (changedTokens) {
      window.localStorage.setItem(STORAGE_KEYS.syncTokens, JSON.stringify(tokens));
    }
    if (changedExpiry) {
      window.localStorage.setItem(SYNC_EXPIRY_KEY, JSON.stringify(expiry));
    }
  } catch {
    // Ignore storage failures
  }
}

export function readStoredRiderId(code: string, nowMs: number = serverNowMs()): string | null {
  pruneExpiredSyncCredentials(nowMs);
  return readMap(STORAGE_KEYS.syncRiders)[code.trim().toUpperCase()] ?? null;
}

export function writeStoredRiderId(
  code: string,
  riderId: string,
  expiresAtMs?: number,
  nowMs: number = serverNowMs(),
): void {
  try {
    pruneExpiredSyncCredentials(nowMs);
    const key = code.trim().toUpperCase();
    const stored = readMap(STORAGE_KEYS.syncRiders);
    stored[key] = riderId;
    window.localStorage.setItem(STORAGE_KEYS.syncRiders, JSON.stringify(stored));
    const expiry = readExpiryMap();
    expiry[key] = expiresAtMs ?? nowMs + SYNC_CREDENTIALS_TTL_MS;
    window.localStorage.setItem(SYNC_EXPIRY_KEY, JSON.stringify(expiry));
  } catch {
    // Ignore storage failures
  }
}

export function clearStoredRiderId(code: string): void {
  try {
    const key = code.trim().toUpperCase();
    const stored = readMap(STORAGE_KEYS.syncRiders);
    delete stored[key];
    window.localStorage.setItem(STORAGE_KEYS.syncRiders, JSON.stringify(stored));
  } catch {
    // Ignore storage failures
  }
}

export function readStoredRiderToken(code: string, nowMs: number = serverNowMs()): string | null {
  pruneExpiredSyncCredentials(nowMs);
  return readMap(STORAGE_KEYS.syncTokens)[code.trim().toUpperCase()] ?? null;
}

export function writeStoredRiderCredentials(
  code: string,
  riderId: string,
  riderToken?: string | null,
  expiresAtMs?: number,
  nowMs: number = serverNowMs(),
): void {
  const key = code.trim().toUpperCase();
  writeStoredRiderId(key, riderId, expiresAtMs, nowMs);
  if (!riderToken) return;
  try {
    const stored = readMap(STORAGE_KEYS.syncTokens);
    stored[key] = riderToken;
    window.localStorage.setItem(STORAGE_KEYS.syncTokens, JSON.stringify(stored));
  } catch {
    // Ignore storage failures
  }
}

export function clearStoredRiderCredentials(code: string): void {
  const key = code.trim().toUpperCase();
  clearStoredRiderId(key);
  try {
    const stored = readMap(STORAGE_KEYS.syncTokens);
    delete stored[key];
    window.localStorage.setItem(STORAGE_KEYS.syncTokens, JSON.stringify(stored));
    const expiry = readExpiryMap();
    if (key in expiry) {
      delete expiry[key];
      window.localStorage.setItem(SYNC_EXPIRY_KEY, JSON.stringify(expiry));
    }
  } catch {
    // Ignore storage failures
  }
}
