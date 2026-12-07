import { randomInt, timingSafeEqual } from "node:crypto";

import { DebouncedJsonPersister, readJsonFile } from "./file-state";
import type { SyncTransitionOp } from "./sync-transition-logger";
import type { SessionStore, SyncSession, SyncSessionRider, SyncSessionStatus } from "./types";

/** 32-character alphabet excluding visually ambiguous glyphs (`0`, `1`, `I`, `O`). */
export const SHARE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const SHARE_CODE_LENGTH = 6;

/** TTL for solo WAITING rooms (35 min) before a 2nd rider joins. */
export const SOLO_SESSION_TTL_MS = 35 * 60_000;

/** Post-arrival retention window (25 min) preserving 5-min undo + Return Sync. */
export const COMPLETED_SESSION_TTL_MS = 25 * 60_000;

const DEFAULT_GROUP_TTL_MS = 4 * 3600_000;

export function resolveSessionExpiresAtMs(
  now: number,
  sessionTtlMs: number,
  session: { riders: readonly unknown[]; status: SyncSessionStatus; expiresAtMs?: number },
): number {
  // Preserve explicit >4h TTL offsets used when the backend runs on a pinned historical clock.
  const clockShiftMs = Math.max(0, sessionTtlMs - DEFAULT_GROUP_TTL_MS);
  if (session.status === "COMPLETED") {
    const capped = now + Math.min(sessionTtlMs, COMPLETED_SESSION_TTL_MS + clockShiftMs);
    return session.expiresAtMs !== undefined ? Math.min(session.expiresAtMs, capped) : capped;
  }
  if (session.riders.length < 2) {
    const capped = now + Math.min(sessionTtlMs, SOLO_SESSION_TTL_MS + clockShiftMs);
    return session.expiresAtMs !== undefined ? Math.min(session.expiresAtMs, capped) : capped;
  }
  return now + sessionTtlMs;
}

export interface SessionStoreOptions {
  filePath?: string | null;
  nowMs?: () => number;
  persistDebounceMs?: number;
  onTransition?: (
    prev: SyncSession | null,
    next: SyncSession | null,
    op: SyncTransitionOp,
    nowMs: number,
  ) => void;
}

const VALID_SYNC_STATUSES = new Set<SyncSessionStatus>([
  "WAITING",
  "SYNC_OK",
  "ADJUSTED",
  "PAUSED",
  "BROKEN",
  "NO_SERVICE",
  "NO_SERVICE_REMAINING",
  "COMPLETED",
]);

function isValidPersistedSession(raw: unknown, nowMs: number): raw is SyncSession {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Record<string, unknown>;
  if (typeof s.code !== "string" || !s.code.trim()) return false;
  if (
    typeof s.createdAtMs !== "number" ||
    !Number.isFinite(s.createdAtMs) ||
    typeof s.updatedAtMs !== "number" ||
    !Number.isFinite(s.updatedAtMs) ||
    typeof s.expiresAtMs !== "number" ||
    !Number.isFinite(s.expiresAtMs) ||
    nowMs >= s.expiresAtMs
  ) {
    return false;
  }
  if (!Array.isArray(s.riders) || s.riders.length === 0) return false;
  if (!s.padding || typeof s.padding !== "object") return false;
  if (typeof s.status !== "string" || !VALID_SYNC_STATUSES.has(s.status as SyncSessionStatus)) {
    return false;
  }
  return true;
}

function sanitizeCarPosition(raw: unknown): SyncSessionRider["carPosition"] {
  if (!raw || typeof raw !== "object") return raw === null ? null : undefined;
  const c = raw as Record<string, unknown>;
  if (c.mode === "zone" && (c.value === "front" || c.value === "middle" || c.value === "back")) {
    return { mode: "zone", value: c.value };
  }
  if (
    c.mode === "car" &&
    typeof c.car === "number" &&
    typeof c.totalCars === "number" &&
    Number.isInteger(c.car) &&
    Number.isInteger(c.totalCars) &&
    c.car >= 1 &&
    c.totalCars >= c.car &&
    c.totalCars <= 12
  ) {
    return { mode: "car", car: c.car, totalCars: c.totalCars };
  }
  return undefined;
}

export function generateShareCode(exists?: (code: string) => boolean): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    let code = "";
    for (let i = 0; i < SHARE_CODE_LENGTH; i++) {
      code += SHARE_CODE_ALPHABET[randomInt(SHARE_CODE_ALPHABET.length)]!;
    }
    if (!exists || !exists(code)) {
      return code;
    }
  }
  throw new Error("Failed to generate a unique share code");
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SyncSession>();
  private readonly riderTokens = new Map<string, Map<string, string>>();
  private readonly nowMs: () => number;
  private readonly persister: DebouncedJsonPersister | null;
  private readonly onTransition?: SessionStoreOptions["onTransition"];

  constructor(options: SessionStoreOptions = {}) {
    this.nowMs = options.nowMs ?? Date.now;
    this.onTransition = options.onTransition;
    const filePath = options.filePath?.trim();
    if (filePath) {
      this.persister = new DebouncedJsonPersister(
        filePath,
        () => this.serializeActive(),
        options.persistDebounceMs ?? 200,
      );
      this.loadFromDisk(filePath);
    } else {
      this.persister = null;
    }
  }

  private normalizeCode(code: string): string {
    return code.trim().toUpperCase();
  }

  private loadFromDisk(filePath: string): void {
    const parsed = readJsonFile(filePath);
    if (!parsed || typeof parsed !== "object") return;
    const payload = parsed as { version?: unknown; sessions?: unknown; riderTokens?: unknown };
    if (payload.version !== 1 || !Array.isArray(payload.sessions)) return;

    const now = this.nowMs();
    for (const item of payload.sessions) {
      if (!isValidPersistedSession(item, now)) continue;
      const code = this.normalizeCode(item.code);
      const rawItem = item as SyncSession & Partial<Record<string, unknown>>;
      this.sessions.set(code, {
        ...item,
        code,
        riders: item.riders.map((r) => {
          const sanCar = sanitizeCarPosition((r as unknown as Record<string, unknown>).carPosition);
          if (sanCar !== undefined) {
            return { ...r, carPosition: sanCar };
          }
          const { carPosition: _drop, ...rest } = r as SyncSessionRider & { carPosition?: unknown };
          void _drop;
          return rest;
        }),
        hostRiderId:
          typeof rawItem.hostRiderId === "string" && rawItem.hostRiderId
            ? rawItem.hostRiderId
            : (item.riders[0]?.id ?? "rider-1"),
        isLocked: typeof rawItem.isLocked === "boolean" ? rawItem.isLocked : false,
        revision: typeof rawItem.revision === "number" ? rawItem.revision : 1,
        pendingRequests: Array.isArray(rawItem.pendingRequests) ? rawItem.pendingRequests : [],
        // Snapshots restart at version 0 after a process restart; ensure the first live poll re-evaluates.
        lastSnapshotVersion: 0,
      });
    }

    if (payload.riderTokens && typeof payload.riderTokens === "object") {
      for (const [rawCode, mapObj] of Object.entries(
        payload.riderTokens as Record<string, unknown>,
      )) {
        const code = this.normalizeCode(rawCode);
        if (!this.sessions.has(code) || !mapObj || typeof mapObj !== "object") continue;
        const inner = new Map<string, string>();
        for (const [riderId, tok] of Object.entries(mapObj as Record<string, unknown>)) {
          if (typeof tok === "string" && tok) {
            inner.set(riderId, tok);
          }
        }
        if (inner.size > 0) {
          this.riderTokens.set(code, inner);
        }
      }
    }
  }

  private serializeActive(): {
    version: 1;
    sessions: SyncSession[];
    riderTokens: Record<string, Record<string, string>>;
  } {
    const now = this.nowMs();
    const active: SyncSession[] = [];
    const tokens: Record<string, Record<string, string>> = {};
    for (const session of this.sessions.values()) {
      if (now < session.expiresAtMs) {
        active.push(session);
        const byRider = this.riderTokens.get(session.code);
        if (byRider && byRider.size > 0) {
          tokens[session.code] = Object.fromEntries(byRider.entries());
        }
      }
    }
    return { version: 1, sessions: active, riderTokens: tokens };
  }

  create(session: SyncSession): SyncSession {
    const code = this.normalizeCode(session.code);
    const stored: SyncSession = { ...session, code };
    this.sessions.set(code, stored);
    this.onTransition?.(null, stored, "create", this.nowMs());
    this.persister?.schedule();
    return stored;
  }

  get(code: string, nowMs: number = this.nowMs()): SyncSession | null {
    const key = this.normalizeCode(code);
    const session = this.sessions.get(key);
    if (!session) return null;
    if (nowMs >= session.expiresAtMs) {
      this.sessions.delete(key);
      this.riderTokens.delete(key);
      this.persister?.schedule();
      return null;
    }
    return session;
  }

  save(session: SyncSession): SyncSession {
    const code = this.normalizeCode(session.code);
    const prev = this.sessions.get(code) ?? null;
    const stored: SyncSession = { ...session, code };
    this.sessions.set(code, stored);
    this.onTransition?.(prev, stored, "save", this.nowMs());
    this.persister?.schedule();
    return stored;
  }

  delete(code: string): boolean {
    const key = this.normalizeCode(code);
    const prev = this.sessions.get(key) ?? null;
    const deleted = this.sessions.delete(key);
    const deletedTokens = this.riderTokens.delete(key);
    if (prev) {
      this.onTransition?.(prev, null, "delete", this.nowMs());
    }
    if (deleted || deletedTokens) {
      this.persister?.schedule();
    }
    return deleted;
  }

  listActive(nowMs: number = this.nowMs()): SyncSession[] {
    const active: SyncSession[] = [];
    let removed = false;
    for (const [key, session] of this.sessions) {
      if (nowMs >= session.expiresAtMs) {
        this.sessions.delete(key);
        this.riderTokens.delete(key);
        removed = true;
      } else {
        active.push(session);
      }
    }
    if (removed) {
      this.persister?.schedule();
    }
    return active;
  }

  pruneExpired(nowMs: number = this.nowMs()): number {
    let removed = 0;
    for (const [key, session] of this.sessions) {
      if (nowMs >= session.expiresAtMs) {
        this.sessions.delete(key);
        this.riderTokens.delete(key);
        removed++;
      }
    }
    if (removed > 0) {
      this.persister?.schedule();
    }
    return removed;
  }

  setRiderToken(code: string, riderId: string, token: string): void {
    const key = this.normalizeCode(code);
    let inner = this.riderTokens.get(key);
    if (!inner) {
      inner = new Map<string, string>();
      this.riderTokens.set(key, inner);
    }
    inner.set(riderId, token);
    this.persister?.schedule();
  }

  deleteRiderToken(code: string, riderId: string): void {
    const key = this.normalizeCode(code);
    const inner = this.riderTokens.get(key);
    if (!inner) return;
    if (inner.delete(riderId)) {
      if (inner.size === 0) {
        this.riderTokens.delete(key);
      }
      this.persister?.schedule();
    }
  }

  getRiderIdByToken(code: string, token: string): string | null {
    const key = this.normalizeCode(code);
    const inner = this.riderTokens.get(key);
    if (!inner || !token) return null;
    const suppliedBuf = Buffer.from(token, "utf8");
    for (const [riderId, expected] of inner.entries()) {
      const expectedBuf = Buffer.from(expected, "utf8");
      if (suppliedBuf.length === expectedBuf.length && timingSafeEqual(suppliedBuf, expectedBuf)) {
        return riderId;
      }
    }
    return null;
  }

  flush(): void {
    this.persister?.flush();
  }
}
