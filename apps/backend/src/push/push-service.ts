import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

import {
  deriveUpcomingStops,
  formatServiceTime,
  getTransitIndex,
  resolveTripSchedule,
  toServiceClock,
  type BartStaticData,
  type SyncBreakReason,
  type SyncItinerary,
} from "@tidebound/bart-math";
import type * as WebPushNs from "web-push";
import { z } from "zod";

import { SlidingWindowLimiter } from "../rate-limit";
import { DebouncedJsonPersister, readJsonFile } from "../stores/file-state";
import type { SnapshotStore, SyncSession } from "../stores/types";

const require = createRequire(import.meta.url);
const webpush = require("web-push") as typeof WebPushNs;

export const MAX_PUSH_ALARMS = 2_000;
export const MAX_PUSH_SYNC_WATCHERS = 2_000;
export const MAX_PUSH_SYNC_WATCHERS_PER_ROOM = 15;
export const PUSH_ALARM_TTL_MS = 4 * 3600_000;
export const TEST_PUSH_WINDOW_MS = 5 * 60_000;
export const TEST_PUSH_MAX_PER_WINDOW = 5;
export const SYNC_ROOM_PUSH_WINDOW_MS = 60_000;
export const SYNC_ROOM_PUSH_MAX_PER_WINDOW = 6;

function isCriticalSyncPush(evt: PushSyncEvent): boolean {
  if (
    evt.event === "BROKEN" ||
    evt.event === "NO_SERVICE_REMAINING" ||
    evt.event === "ROOM_ENDED" ||
    evt.event === "RIDER_KICKED" ||
    evt.event === "COMPLETED"
  ) {
    return true;
  }
  if (
    evt.event === "RIDER_PROGRESS" &&
    (evt.pushSubKind === "NUDGE" ||
      evt.pushSubKind === "BOARDING_10M" ||
      evt.pushSubKind === "TRANSFER_10M")
  ) {
    return true;
  }
  return false;
}

const ALLOWED_EXACT_PUSH_HOSTS = new Set(["fcm.googleapis.com", "android.googleapis.com"]);
const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
] as const;

/**
 * Allowlist standard HTTPS push service endpoints (FCM, Mozilla, Apple, WNS) to prevent SSRF.
 */
export function isAllowedPushEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return false;
    if (ALLOWED_EXACT_PUSH_HOSTS.has(host)) return true;
    return ALLOWED_PUSH_HOST_SUFFIXES.some(
      (suffix) => host.length > suffix.length && host.endsWith(suffix),
    );
  } catch {
    return false;
  }
}

export const pushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .url()
    .max(2048)
    .refine(
      isAllowedPushEndpoint,
      "Push endpoint must use a supported browser push service over HTTPS",
    ),
  keys: z.object({
    p256dh: z.string().trim().min(1).max(512),
    auth: z.string().trim().min(1).max(256),
  }),
});

export type PushSubscriptionData = z.infer<typeof pushSubscriptionSchema>;

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  kind: "stop-alarm" | "sync" | "test";
}

export interface PushSendOptions {
  TTL?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
}

export type PushSendFn = (
  subscription: PushSubscriptionData,
  payload: string,
  options: PushSendOptions,
) => Promise<void>;

export type SyncUpdateKind =
  | "PLANNED"
  | "ADJUSTED"
  | "BROKEN"
  | "RIDER_JOINED"
  | "RIDER_LEFT"
  | "RIDER_KICKED"
  | "HOST_CHANGED"
  | "ROOM_LOCKED"
  | "SETTINGS_UPDATED"
  | "CHANGE_REQUESTED"
  | "CHANGE_REQUEST_RESOLVED"
  | "RIDER_PROGRESS"
  | "NO_SERVICE_REMAINING"
  | "COMPLETED"
  | "ROOM_ENDED";

export type PushSyncEvent =
  | {
      event: "PLANNED";
      code: string;
      session: SyncSession;
      itinerary: SyncItinerary | null;
    }
  | {
      event: "ADJUSTED";
      code: string;
      session: SyncSession;
      itinerary: SyncItinerary;
      planChanged: boolean;
      maxTimeShiftSec: number;
    }
  | {
      event: "BROKEN";
      code: string;
      session: SyncSession;
      itinerary: SyncItinerary | null;
      brokenItinerary: SyncItinerary;
      reasons: SyncBreakReason[];
    }
  | {
      event: Exclude<SyncUpdateKind, "PLANNED" | "ADJUSTED" | "BROKEN">;
      code: string;
      session: SyncSession;
      itinerary: SyncItinerary | null;
      kickedRiderId?: string;
      kickedByLabel?: string;
      nudgedRiderId?: string;
      nudgedByLabel?: string;
      targetRiderId?: string;
      pushSubKind?: "BOARDING_10M" | "TRANSFER_10M" | "NUDGE" | "STATUS";
      actorLabel?: string;
      changeSummary?: string;
    };

export type PushAlarmKind = "arrival" | "boarding";
export type PushAlarmReturnPath = "map" | "trip";

export interface RegisterAlarmInput {
  subscription: PushSubscriptionData;
  tripId: string;
  stationId: string;
  kind?: PushAlarmKind;
  leadMinutes: 1 | 2 | 5 | 10;
  platformCode?: string;
  returnPath?: PushAlarmReturnPath;
  lineId?: string;
  headsign?: string;
  serviceDate?: string;
  arrivalSec?: number;
}

export class PushRateLimitError extends Error {
  constructor(message = "Too many test alerts for this device. Try again in a few minutes.") {
    super(message);
    this.name = "PushRateLimitError";
  }
}

export class PushCapacityError extends Error {
  constructor(message = "Too many active push registrations. Try again shortly.") {
    super(message);
    this.name = "PushCapacityError";
  }
}

interface AlarmRegistration {
  id: string;
  subscription: PushSubscriptionData;
  tripId: string;
  stationId: string;
  kind: PushAlarmKind;
  leadMinutes: 1 | 2 | 5 | 10;
  platformCode?: string;
  returnPath?: PushAlarmReturnPath;
  lineId: string;
  headsign: string;
  serviceDate: string;
  lastArrivalSec: number | null;
  lastMovedNotifiedSec: number | null;
  sawActiveTrip: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface SyncPushCategories {
  critical: boolean;
  updates: boolean;
  boarding?: boolean;
  transfer?: boolean;
}

export const DEFAULT_SYNC_PUSH_CATEGORIES: SyncPushCategories = {
  critical: true,
  updates: true,
  boarding: true,
  transfer: true,
};

function normalizeSyncPushCategories(raw: unknown): SyncPushCategories {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_SYNC_PUSH_CATEGORIES };
  }
  const obj = raw as Record<string, unknown>;
  return {
    critical: typeof obj.critical === "boolean" ? obj.critical : true,
    updates: typeof obj.updates === "boolean" ? obj.updates : true,
    boarding: typeof obj.boarding === "boolean" ? obj.boarding : true,
    transfer: typeof obj.transfer === "boolean" ? obj.transfer : true,
  };
}

interface SyncWatcherRegistration {
  code: string;
  riderId?: string;
  subscription: PushSubscriptionData;
  syncCategories: SyncPushCategories;
  createdAtMs: number;
  expiresAtMs: number;
}

function formatClockTime12h(timeSec: number): string {
  const hhmm = formatServiceTime(timeSec);
  const [rawHour = "00", rawMin = "00"] = hhmm.split(":");
  const hour24 = Number(rawHour) % 24;
  const suffix = hour24 >= 12 ? "pm" : "am";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${rawMin} ${suffix}`;
}

function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const status = (err as { statusCode?: unknown }).statusCode;
  return typeof status === "number" ? status : null;
}

function formatSyncBreakPushText(
  reasons: readonly SyncBreakReason[],
  stationNameFn: (id: string) => string,
  session: SyncSession,
  riderId?: string,
): string {
  const reason = reasons[0];
  if (!reason) return "A delay broke your planned connection.";
  const selfId = riderId ?? session.riders[0]?.id;
  const isSelf = selfId ? reason.riderId === selfId : false;
  const actor =
    session.riders.find((r) => r.id === reason.riderId) ??
    session.riders.find((r) => r.id !== selfId);
  const friend = isSelf ? session.riders.find((r) => r.id !== selfId) : actor;
  const trainSubject = isSelf
    ? "Your train"
    : friend?.label
      ? `${friend.label}'s train`
      : "Your friend's train";
  const riderSubject = isSelf ? "You" : friend?.label ? friend.label : "Your friend";
  const station = reason.stationId ? stationNameFn(reason.stationId) : "your transfer station";

  switch (reason.kind) {
    case "TRIP_CANCELED":
      return `${trainSubject} was canceled.`;
    case "TRIP_UNCONFIRMED_LIVE":
      return `${trainSubject} disappeared from live arrivals.`;
    case "STOP_SKIPPED":
      return `${trainSubject} will skip ${station}.`;
    case "MISSED_TRANSFER":
      return `Not enough time to change trains at ${station}.`;
    case "MISSED_MEET_TRAIN":
      return `${riderSubject} can't reach ${station} in time.`;
  }
}

export interface WebPushServiceOptions {
  staticData: BartStaticData;
  snapshotStore: SnapshotStore;
  nowMs?: () => number;
  enabled?: boolean;
  vapidPublicKey?: string | null;
  vapidPrivateKey?: string | null;
  vapidSubject?: string;
  sendFn?: PushSendFn;
  evalIntervalMs?: number;
  stateFilePath?: string | null;
  persistDebounceMs?: number;
}

export class WebPushService {
  private readonly staticData: BartStaticData;
  private readonly index: ReturnType<typeof getTransitIndex>;
  private readonly snapshotStore: SnapshotStore;
  private readonly nowMs: () => number;
  private readonly enabled: boolean;
  private readonly publicKey: string | null;
  private readonly sendFn: PushSendFn | null;
  private readonly evalIntervalMs: number;

  private readonly alarms = new Map<string, AlarmRegistration>();
  private readonly syncWatchers = new Map<string, Map<string, SyncWatcherRegistration>>();
  private readonly testWindows = new Map<string, number[]>();
  private readonly syncRoomPushLimiter = new SlidingWindowLimiter({
    maxRequests: SYNC_ROOM_PUSH_MAX_PER_WINDOW,
    windowMs: SYNC_ROOM_PUSH_WINDOW_MS,
  });
  private readonly persister: DebouncedJsonPersister | null;

  private unsubscribeSnapshot: (() => void) | null = null;
  private evalTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: WebPushServiceOptions) {
    this.staticData = options.staticData;
    this.index = getTransitIndex(options.staticData);
    this.snapshotStore = options.snapshotStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.enabled = options.enabled ?? true;
    this.evalIntervalMs = options.evalIntervalMs ?? 10_000;

    if (!this.enabled) {
      this.publicKey = null;
      this.sendFn = null;
      this.persister = null;
      return;
    }

    const explicitPub = options.vapidPublicKey?.trim();
    const explicitPriv = options.vapidPrivateKey?.trim();
    const hasPersistentVapid = Boolean(explicitPub && explicitPriv);
    const vapidKeys =
      explicitPub && explicitPriv
        ? { publicKey: explicitPub, privateKey: explicitPriv }
        : webpush.generateVAPIDKeys();
    const subject = options.vapidSubject?.trim() || "https://tidebound.org";

    this.publicKey = vapidKeys.publicKey;
    this.sendFn =
      options.sendFn ??
      (async (subscription, payload, pushOptions) => {
        await webpush.sendNotification(subscription, payload, {
          vapidDetails: {
            subject,
            publicKey: vapidKeys.publicKey,
            privateKey: vapidKeys.privateKey,
          },
          TTL: pushOptions.TTL,
          urgency: pushOptions.urgency,
        });
      });

    const stateFilePath = options.stateFilePath?.trim();
    if (stateFilePath) {
      if (!hasPersistentVapid && !process.env.VITEST) {
        console.warn(
          "[push] STATE_DIR is active without VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY; set both in the environment so saved push subscriptions survive restarts.",
        );
      }
      this.persister = new DebouncedJsonPersister(
        stateFilePath,
        () => this.serializeState(),
        options.persistDebounceMs ?? 200,
      );
      this.loadFromDisk(stateFilePath, hasPersistentVapid);
    } else {
      this.persister = null;
    }
  }

  isEnabled(): boolean {
    return this.enabled && this.publicKey !== null && this.sendFn !== null;
  }

  getPublicKey(): string | null {
    return this.publicKey;
  }

  start(): void {
    if (!this.isEnabled()) return;
    if (!this.unsubscribeSnapshot) {
      this.unsubscribeSnapshot = this.snapshotStore.subscribe(() => {
        void this.evaluateAlarms();
      });
    }
    if (!this.evalTimer) {
      this.evalTimer = setInterval(() => {
        void this.evaluateAlarms();
      }, this.evalIntervalMs);
      this.evalTimer.unref?.();
    }
  }

  stop(): void {
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = null;
    if (this.evalTimer) {
      clearInterval(this.evalTimer);
      this.evalTimer = null;
    }
    this.flush();
  }

  flush(): void {
    this.persister?.flush();
  }

  private loadFromDisk(filePath: string, hasPersistentVapid: boolean): void {
    const parsed = readJsonFile(filePath);
    if (!parsed || typeof parsed !== "object") return;
    const payload = parsed as {
      version?: unknown;
      vapidPublicKey?: unknown;
      alarms?: unknown;
      syncWatchers?: unknown;
    };
    if (payload.version !== 1) return;
    if (!hasPersistentVapid) return;
    if (typeof payload.vapidPublicKey === "string" && payload.vapidPublicKey !== this.publicKey) {
      return;
    }

    const now = this.nowMs();

    if (Array.isArray(payload.alarms)) {
      for (const raw of payload.alarms) {
        if (this.alarms.size >= MAX_PUSH_ALARMS) break;
        if (!raw || typeof raw !== "object") continue;
        const a = raw as Record<string, unknown>;
        const subResult = pushSubscriptionSchema.safeParse(a.subscription);
        if (!subResult.success) continue;
        const kind: PushAlarmKind = a.kind === "boarding" ? "boarding" : "arrival";
        const validLead =
          kind === "boarding"
            ? a.leadMinutes === 10
            : a.leadMinutes === 1 || a.leadMinutes === 2 || a.leadMinutes === 5;
        if (
          typeof a.id !== "string" ||
          !a.id ||
          typeof a.tripId !== "string" ||
          !a.tripId ||
          typeof a.stationId !== "string" ||
          !a.stationId ||
          typeof a.serviceDate !== "string" ||
          !a.serviceDate ||
          !validLead ||
          typeof a.expiresAtMs !== "number" ||
          !Number.isFinite(a.expiresAtMs) ||
          a.expiresAtMs <= now
        ) {
          continue;
        }
        const returnPath: PushAlarmReturnPath | undefined =
          a.returnPath === "trip" || a.returnPath === "map" ? a.returnPath : undefined;
        this.alarms.set(a.id, {
          id: a.id,
          subscription: subResult.data,
          tripId: a.tripId,
          stationId: a.stationId,
          kind,
          leadMinutes: a.leadMinutes as 1 | 2 | 5 | 10,
          ...(typeof a.platformCode === "string" && a.platformCode
            ? { platformCode: a.platformCode }
            : {}),
          ...(returnPath ? { returnPath } : {}),
          lineId: typeof a.lineId === "string" ? a.lineId : "",
          headsign: typeof a.headsign === "string" ? a.headsign : "destination",
          serviceDate: a.serviceDate,
          lastArrivalSec:
            typeof a.lastArrivalSec === "number" && Number.isFinite(a.lastArrivalSec)
              ? a.lastArrivalSec
              : null,
          lastMovedNotifiedSec:
            typeof a.lastMovedNotifiedSec === "number" && Number.isFinite(a.lastMovedNotifiedSec)
              ? a.lastMovedNotifiedSec
              : null,
          sawActiveTrip: Boolean(a.sawActiveTrip),
          createdAtMs:
            typeof a.createdAtMs === "number" && Number.isFinite(a.createdAtMs)
              ? a.createdAtMs
              : now,
          expiresAtMs: a.expiresAtMs,
        });
      }
    }

    if (Array.isArray(payload.syncWatchers)) {
      for (const raw of payload.syncWatchers) {
        if (this.countSyncWatchers() >= MAX_PUSH_SYNC_WATCHERS) break;
        if (!raw || typeof raw !== "object") continue;
        const w = raw as Record<string, unknown>;
        const subResult = pushSubscriptionSchema.safeParse(w.subscription);
        if (!subResult.success) continue;
        if (
          typeof w.code !== "string" ||
          !w.code.trim() ||
          typeof w.expiresAtMs !== "number" ||
          !Number.isFinite(w.expiresAtMs) ||
          w.expiresAtMs <= now
        ) {
          continue;
        }
        const code = w.code.trim().toUpperCase();
        let byEndpoint = this.syncWatchers.get(code);
        if (!byEndpoint) {
          byEndpoint = new Map();
          this.syncWatchers.set(code, byEndpoint);
        }
        byEndpoint.set(subResult.data.endpoint, {
          code,
          riderId: typeof w.riderId === "string" && w.riderId ? w.riderId : undefined,
          subscription: subResult.data,
          syncCategories: normalizeSyncPushCategories(w.syncCategories),
          createdAtMs:
            typeof w.createdAtMs === "number" && Number.isFinite(w.createdAtMs)
              ? w.createdAtMs
              : now,
          expiresAtMs: w.expiresAtMs,
        });
      }
    }
  }

  private serializeState(): {
    version: 1;
    vapidPublicKey: string | null;
    alarms: AlarmRegistration[];
    syncWatchers: SyncWatcherRegistration[];
  } {
    const now = this.nowMs();
    const alarms: AlarmRegistration[] = [];
    for (const reg of this.alarms.values()) {
      if (reg.expiresAtMs > now) {
        alarms.push(reg);
      }
    }
    const syncWatchers: SyncWatcherRegistration[] = [];
    for (const byEndpoint of this.syncWatchers.values()) {
      for (const watcher of byEndpoint.values()) {
        if (watcher.expiresAtMs > now) {
          syncWatchers.push(watcher);
        }
      }
    }
    return { version: 1, vapidPublicKey: this.publicKey, alarms, syncWatchers };
  }

  registerAlarm(input: RegisterAlarmInput): { id: string; expiresAtMs: number } {
    const now = this.nowMs();
    this.pruneExpired(now);
    const kind: PushAlarmKind = input.kind ?? "arrival";

    for (const existing of this.alarms.values()) {
      if (
        existing.subscription.endpoint === input.subscription.endpoint &&
        existing.tripId === input.tripId &&
        existing.kind === kind
      ) {
        existing.subscription = input.subscription;
        existing.stationId = input.stationId;
        existing.leadMinutes = input.leadMinutes;
        existing.platformCode = input.platformCode ?? existing.platformCode;
        existing.returnPath = input.returnPath ?? existing.returnPath;
        existing.lineId = input.lineId ?? existing.lineId;
        existing.headsign = input.headsign ?? existing.headsign;
        existing.serviceDate = input.serviceDate ?? toServiceClock(new Date(now)).serviceDate;
        if (input.arrivalSec !== undefined) {
          existing.lastArrivalSec = input.arrivalSec;
          existing.lastMovedNotifiedSec = input.arrivalSec;
        }
        existing.expiresAtMs = now + PUSH_ALARM_TTL_MS;
        this.persister?.schedule();
        return { id: existing.id, expiresAtMs: existing.expiresAtMs };
      }
    }

    if (this.alarms.size >= MAX_PUSH_ALARMS) {
      throw new PushCapacityError();
    }

    const id = randomUUID();
    const expiresAtMs = now + PUSH_ALARM_TTL_MS;
    const serviceDate = input.serviceDate ?? toServiceClock(new Date(now)).serviceDate;
    this.alarms.set(id, {
      id,
      subscription: input.subscription,
      tripId: input.tripId,
      stationId: input.stationId,
      kind,
      leadMinutes: input.leadMinutes,
      ...(input.platformCode ? { platformCode: input.platformCode } : {}),
      ...(input.returnPath ? { returnPath: input.returnPath } : {}),
      lineId: input.lineId ?? "",
      headsign: input.headsign ?? "destination",
      serviceDate,
      lastArrivalSec: input.arrivalSec ?? null,
      lastMovedNotifiedSec: input.arrivalSec ?? null,
      sawActiveTrip: false,
      createdAtMs: now,
      expiresAtMs,
    });
    this.persister?.schedule();
    return { id, expiresAtMs };
  }

  removeAlarmById(id: string): boolean {
    const removed = this.alarms.delete(id);
    if (removed) {
      this.persister?.schedule();
    }
    return removed;
  }

  removeAlarmByTrip(endpoint: string, tripId: string, kind?: PushAlarmKind): boolean {
    let removed = false;
    for (const [id, reg] of this.alarms.entries()) {
      if (
        reg.subscription.endpoint === endpoint &&
        reg.tripId === tripId &&
        (kind === undefined || reg.kind === kind)
      ) {
        this.alarms.delete(id);
        removed = true;
      }
    }
    if (removed) {
      this.persister?.schedule();
    }
    return removed;
  }

  registerSyncWatcher(input: {
    code: string;
    riderId?: string;
    subscription: PushSubscriptionData;
    syncCategories?: SyncPushCategories;
    expiresAtMs: number;
  }): void {
    const now = this.nowMs();
    this.pruneExpired(now);
    const code = input.code.trim().toUpperCase();
    let byEndpoint = this.syncWatchers.get(code);
    if (!byEndpoint) {
      if (this.countSyncWatchers() >= MAX_PUSH_SYNC_WATCHERS) {
        throw new PushCapacityError();
      }
      byEndpoint = new Map();
      this.syncWatchers.set(code, byEndpoint);
    } else if (
      !byEndpoint.has(input.subscription.endpoint) &&
      byEndpoint.size >= MAX_PUSH_SYNC_WATCHERS_PER_ROOM
    ) {
      throw new PushCapacityError("Push watcher limit reached for this sync room.");
    } else if (
      !byEndpoint.has(input.subscription.endpoint) &&
      this.countSyncWatchers() >= MAX_PUSH_SYNC_WATCHERS
    ) {
      throw new PushCapacityError();
    }

    byEndpoint.set(input.subscription.endpoint, {
      code,
      riderId: input.riderId,
      subscription: input.subscription,
      syncCategories: normalizeSyncPushCategories(input.syncCategories),
      createdAtMs: now,
      expiresAtMs: input.expiresAtMs,
    });
    this.persister?.schedule();
  }

  removeSyncWatcher(code: string, endpoint: string): boolean {
    const normalized = code.trim().toUpperCase();
    const byEndpoint = this.syncWatchers.get(normalized);
    if (!byEndpoint) return false;
    const deleted = byEndpoint.delete(endpoint);
    if (byEndpoint.size === 0) {
      this.syncWatchers.delete(normalized);
    }
    if (deleted) {
      this.persister?.schedule();
    }
    return deleted;
  }

  removeSyncWatchersForCode(code: string): boolean {
    const normalized = code.trim().toUpperCase();
    this.syncRoomPushLimiter.delete(normalized);
    const deleted = this.syncWatchers.delete(normalized);
    if (deleted) {
      this.persister?.schedule();
    }
    return deleted;
  }

  removeSyncWatchersForRider(code: string, riderId: string): number {
    const normalized = code.trim().toUpperCase();
    const byEndpoint = this.syncWatchers.get(normalized);
    if (!byEndpoint) return 0;
    let removed = 0;
    for (const [endpoint, watcher] of byEndpoint.entries()) {
      if (watcher.riderId === riderId) {
        byEndpoint.delete(endpoint);
        removed++;
      }
    }
    if (byEndpoint.size === 0) {
      this.syncWatchers.delete(normalized);
    }
    if (removed > 0) {
      this.persister?.schedule();
    }
    return removed;
  }

  async sendTestPush(subscription: PushSubscriptionData): Promise<void> {
    if (!this.isEnabled() || !this.sendFn) {
      throw new Error("Push notifications are disabled.");
    }
    const now = this.nowMs();
    const recent = (this.testWindows.get(subscription.endpoint) ?? []).filter(
      (ts) => now - ts < TEST_PUSH_WINDOW_MS,
    );
    if (recent.length >= TEST_PUSH_MAX_PER_WINDOW) {
      throw new PushRateLimitError();
    }
    recent.push(now);
    this.testWindows.set(subscription.endpoint, recent);

    await this.deliver(
      subscription,
      {
        title: "Tidebound notifications active",
        body: "Background stop alarms and Train Sync alerts are ready.",
        url: "/",
        tag: "tidebound-test",
        kind: "test",
      },
      { TTL: 60, urgency: "high" },
    );
  }

  async evaluateAlarms(): Promise<void> {
    if (!this.isEnabled() || this.alarms.size === 0) return;

    const now = this.nowMs();
    this.pruneExpired(now);
    const snapshot = this.snapshotStore.get();
    const clock = toServiceClock(new Date(now));
    const sends: Promise<void>[] = [];
    let mutated = false;

    for (const reg of [...this.alarms.values()]) {
      if (reg.serviceDate < clock.serviceDate) {
        this.alarms.delete(reg.id);
        mutated = true;
        continue;
      }
      if (reg.serviceDate > clock.serviceDate) {
        continue;
      }

      const stationName = this.index.stationById.get(reg.stationId)?.name ?? reg.stationId;
      const isBoarding = reg.kind === "boarding";
      const clickUrl =
        isBoarding || reg.returnPath === "trip"
          ? "/trip"
          : `/map?train=${encodeURIComponent(reg.tripId)}`;
      const cancelUrl = isBoarding || reg.returnPath === "trip" ? "/trip" : "/map";
      const tag = isBoarding ? `tidebound-boarding-${reg.tripId}` : `tidebound-alarm-${reg.tripId}`;
      const tripOverlay = snapshot.overlay.trips[reg.tripId];

      if (isBoarding) {
        const staticTrip = this.index.tripById.get(reg.tripId);
        if (!staticTrip) {
          this.alarms.delete(reg.id);
          mutated = true;
          if (reg.sawActiveTrip || tripOverlay?.canceled) {
            sends.push(
              this.deliverSafely(
                reg.subscription,
                {
                  title: `Boarding alert canceled for ${stationName}`,
                  body: "Your train was canceled or is no longer active.",
                  url: cancelUrl,
                  tag,
                  kind: "stop-alarm",
                },
                { TTL: 120, urgency: "high" },
              ),
            );
          }
          continue;
        }
        const resolved = resolveTripSchedule(staticTrip, this.index, snapshot.overlay, reg.serviceDate);
        if (resolved.canceled) {
          this.alarms.delete(reg.id);
          mutated = true;
          sends.push(
            this.deliverSafely(
              reg.subscription,
              {
                title: `Boarding alert canceled for ${stationName}`,
                body: "Your train was canceled or is no longer active.",
                url: cancelUrl,
                tag,
                kind: "stop-alarm",
              },
              { TTL: 120, urgency: "high" },
            ),
          );
          continue;
        }
        if (!reg.sawActiveTrip) {
          reg.sawActiveTrip = true;
          mutated = true;
        }
        const match = resolved.stops.find((s) => s.stationId === reg.stationId);
        if (!match) {
          this.alarms.delete(reg.id);
          mutated = true;
          continue;
        }
        if (match.skipped) {
          this.alarms.delete(reg.id);
          mutated = true;
          sends.push(
            this.deliverSafely(
              reg.subscription,
              {
                title: `Train skipping ${stationName}`,
                body: `Your train will skip ${stationName}.`,
                url: clickUrl,
                tag,
                kind: "stop-alarm",
              },
              { TTL: 120, urgency: "high" },
            ),
          );
          continue;
        }
        const targetSec = match.departureSec ?? match.arrivalSec;
        if (clock.timeSec > targetSec + 120) {
          this.alarms.delete(reg.id);
          mutated = true;
          continue;
        }
        const alarmSec = targetSec - reg.leadMinutes * 60;
        if (alarmSec <= clock.timeSec) {
          this.alarms.delete(reg.id);
          mutated = true;
          const plat = reg.platformCode ?? match.platformCode;
          sends.push(
            this.deliverSafely(
              reg.subscription,
              {
                title: `Board in ~${reg.leadMinutes} min · ${stationName}`,
                body: `${plat ? `Platform ${plat} · ` : ""}toward ${reg.headsign} (${formatClockTime12h(targetSec)})`,
                url: clickUrl,
                tag,
                kind: "stop-alarm",
              },
              { TTL: 120, urgency: "high" },
            ),
          );
          continue;
        }
        if (reg.lastArrivalSec === null) {
          reg.lastArrivalSec = targetSec;
          reg.lastMovedNotifiedSec = targetSec;
          mutated = true;
        } else {
          if (reg.lastArrivalSec !== targetSec) {
            reg.lastArrivalSec = targetSec;
            mutated = true;
          }
          if (
            reg.lastMovedNotifiedSec !== null &&
            Math.abs(targetSec - reg.lastMovedNotifiedSec) >= 180
          ) {
            reg.lastMovedNotifiedSec = targetSec;
            mutated = true;
            sends.push(
              this.deliverSafely(
                reg.subscription,
                {
                  title: "Boarding time shifted",
                  body: `${stationName} departure moved to ${formatClockTime12h(targetSec)}.`,
                  url: clickUrl,
                  tag,
                  kind: "stop-alarm",
                },
                { TTL: 180, urgency: "normal" },
              ),
            );
          }
        }
        continue;
      }

      const stops = deriveUpcomingStops(
        this.staticData,
        snapshot.overlay,
        reg.tripId,
        new Date(now),
      );

      if (!stops || stops.length === 0) {
        if (reg.sawActiveTrip || tripOverlay?.canceled) {
          this.alarms.delete(reg.id);
          mutated = true;
          sends.push(
            this.deliverSafely(
              reg.subscription,
              {
                title: `Stop alarm canceled for ${stationName}`,
                body: "Train canceled or no longer active.",
                url: cancelUrl,
                tag,
                kind: "stop-alarm",
              },
              { TTL: 120, urgency: "high" },
            ),
          );
        }
        continue;
      }

      if (!reg.sawActiveTrip) {
        reg.sawActiveTrip = true;
        mutated = true;
      }
      const match = stops.find((s) => s.stationId === reg.stationId);
      if (!match) {
        this.alarms.delete(reg.id);
        mutated = true;
        continue;
      }

      if (match.skipped) {
        this.alarms.delete(reg.id);
        mutated = true;
        sends.push(
          this.deliverSafely(
            reg.subscription,
            {
              title: `Train skipping ${stationName}`,
              body: `Your train will skip ${stationName}.`,
              url: clickUrl,
              tag,
              kind: "stop-alarm",
            },
            { TTL: 120, urgency: "high" },
          ),
        );
        continue;
      }

      const alarmSec = match.arrivalSec - reg.leadMinutes * 60;
      if (alarmSec <= clock.timeSec) {
        this.alarms.delete(reg.id);
        mutated = true;
        sends.push(
          this.deliverSafely(
            reg.subscription,
            {
              title: `Get ready for ${stationName}`,
              body: `~${reg.leadMinutes} min before ${stationName} (toward ${reg.headsign})`,
              url: clickUrl,
              tag,
              kind: "stop-alarm",
            },
            { TTL: 120, urgency: "high" },
          ),
        );
        continue;
      }

      if (reg.lastArrivalSec === null) {
        reg.lastArrivalSec = match.arrivalSec;
        reg.lastMovedNotifiedSec = match.arrivalSec;
        mutated = true;
      } else {
        if (reg.lastArrivalSec !== match.arrivalSec) {
          reg.lastArrivalSec = match.arrivalSec;
          mutated = true;
        }
        if (
          reg.lastMovedNotifiedSec !== null &&
          Math.abs(match.arrivalSec - reg.lastMovedNotifiedSec) >= 180
        ) {
          reg.lastMovedNotifiedSec = match.arrivalSec;
          mutated = true;
          sends.push(
            this.deliverSafely(
              reg.subscription,
              {
                title: "Stop alarm shifted",
                body: `${stationName} alarm moved to ${formatClockTime12h(alarmSec)}.`,
                url: clickUrl,
                tag,
                kind: "stop-alarm",
              },
              { TTL: 180, urgency: "normal" },
            ),
          );
        }
      }
    }

    if (mutated) {
      this.persister?.schedule();
    }

    await Promise.all(sends);
  }

  async notifySyncEvent(evt: PushSyncEvent): Promise<void> {
    if (!this.isEnabled()) return;
    if (evt.event === "ADJUSTED" && !evt.planChanged && evt.maxTimeShiftSec < 60) {
      return;
    }

    const code = evt.code.trim().toUpperCase();
    const byEndpoint = this.syncWatchers.get(code);
    if (!byEndpoint || byEndpoint.size === 0) return;

    const now = this.nowMs();
    const critical = isCriticalSyncPush(evt);
    const stationNameFn = (id: string) => this.index.stationById.get(id)?.name ?? id;
    const deliveries: Array<{
      subscription: PushSubscriptionData;
      payload: PushNotificationPayload;
    }> = [];
    let pruned = false;

    for (const watcher of [...byEndpoint.values()]) {
      if (watcher.expiresAtMs <= now) {
        byEndpoint.delete(watcher.subscription.endpoint);
        pruned = true;
        continue;
      }

      if (critical ? !watcher.syncCategories.critical : !watcher.syncCategories.updates) {
        continue;
      }
      if (
        evt.event === "RIDER_PROGRESS" &&
        evt.pushSubKind === "BOARDING_10M" &&
        watcher.syncCategories.boarding === false
      ) {
        continue;
      }
      if (
        evt.event === "RIDER_PROGRESS" &&
        evt.pushSubKind === "TRANSFER_10M" &&
        watcher.syncCategories.transfer === false
      ) {
        continue;
      }

      const payload = this.buildSyncPayload(evt, watcher.riderId, stationNameFn);
      if (payload) {
        deliveries.push({ subscription: watcher.subscription, payload });
      }
    }

    if (byEndpoint.size === 0) {
      this.syncWatchers.delete(code);
    }
    if (pruned) {
      this.persister?.schedule();
    }

    if (deliveries.length === 0) return;
    if (!critical && !this.syncRoomPushLimiter.consume(code, now).allowed) {
      return;
    }

    await Promise.all(
      deliveries.map((d) =>
        this.deliverSafely(d.subscription, d.payload, { TTL: 180, urgency: "high" }),
      ),
    );
  }

  pruneExpired(now: number = this.nowMs()): void {
    let stateChanged = false;
    for (const [id, reg] of this.alarms.entries()) {
      if (reg.expiresAtMs <= now) {
        this.alarms.delete(id);
        stateChanged = true;
      }
    }
    for (const [code, byEndpoint] of this.syncWatchers.entries()) {
      for (const [endpoint, watcher] of byEndpoint.entries()) {
        if (watcher.expiresAtMs <= now) {
          byEndpoint.delete(endpoint);
          stateChanged = true;
        }
      }
      if (byEndpoint.size === 0) {
        this.syncWatchers.delete(code);
      }
    }
    if (stateChanged) {
      this.persister?.schedule();
    }
    for (const [endpoint, timestamps] of this.testWindows.entries()) {
      const active = timestamps.filter((ts) => now - ts < TEST_PUSH_WINDOW_MS);
      if (active.length === 0) {
        this.testWindows.delete(endpoint);
      } else {
        this.testWindows.set(endpoint, active);
      }
    }
    this.syncRoomPushLimiter.prune(now);
  }

  alarmCount(): number {
    return this.alarms.size;
  }

  syncWatcherCount(code?: string): number {
    if (code !== undefined) {
      return this.syncWatchers.get(code.trim().toUpperCase())?.size ?? 0;
    }
    return this.countSyncWatchers();
  }

  private countSyncWatchers(): number {
    let total = 0;
    for (const byEndpoint of this.syncWatchers.values()) {
      total += byEndpoint.size;
    }
    return total;
  }

  private deleteEndpoint(endpoint: string): void {
    let removed = false;
    for (const [id, reg] of this.alarms.entries()) {
      if (reg.subscription.endpoint === endpoint) {
        this.alarms.delete(id);
        removed = true;
      }
    }
    for (const [code, byEndpoint] of this.syncWatchers.entries()) {
      if (byEndpoint.delete(endpoint)) {
        removed = true;
      }
      if (byEndpoint.size === 0) {
        this.syncWatchers.delete(code);
      }
    }
    if (removed) {
      this.persister?.schedule();
    }
  }

  private buildSyncPayload(
    evt: PushSyncEvent,
    riderId: string | undefined,
    stationNameFn: (id: string) => string,
  ): PushNotificationPayload | null {
    const code = evt.code.trim().toUpperCase();
    const url = `/sync/${code}`;
    const tag = `tidebound-sync-${code}`;

    if (evt.event === "BROKEN") {
      const body = formatSyncBreakPushText(evt.reasons, stationNameFn, evt.session, riderId);
      return {
        title: "Train Sync plan broken",
        body,
        url,
        tag,
        kind: "sync",
      };
    }

    if (evt.event === "ROOM_ENDED") {
      return {
        title: "Train Sync ended",
        body: evt.changeSummary ?? "The host ended this sync.",
        url: "/sync",
        tag,
        kind: "sync",
      };
    }

    if (evt.event === "CHANGE_REQUESTED") {
      // Only notify the host's device of an incoming destination suggestion.
      if (!riderId || riderId !== evt.session.hostRiderId) {
        return null;
      }
      return {
        title: "Destination suggestion",
        body: evt.changeSummary ?? "A rider suggested a new destination.",
        url,
        tag,
        kind: "sync",
      };
    }

    if (evt.event === "ROOM_LOCKED" || evt.event === "HOST_CHANGED") {
      return null;
    }

    if (
      evt.event === "RIDER_JOINED" ||
      evt.event === "RIDER_LEFT" ||
      evt.event === "RIDER_KICKED" ||
      evt.event === "SETTINGS_UPDATED" ||
      evt.event === "CHANGE_REQUEST_RESOLVED"
    ) {
      if (evt.event === "RIDER_KICKED" && riderId && riderId === evt.kickedRiderId) {
        return {
          title: "Removed from Train Sync",
          body: evt.kickedByLabel
            ? `Removed by ${evt.kickedByLabel}.`
            : "You were removed from this sync.",
          url: "/sync",
          tag,
          kind: "sync",
        };
      }
      if (!evt.changeSummary && !evt.itinerary) {
        return null;
      }
      if (evt.changeSummary) {
        return {
          title: "Train Sync updated",
          body: evt.changeSummary,
          url,
          tag,
          kind: "sync",
        };
      }
    }

    if (evt.event === "NO_SERVICE_REMAINING" || evt.session.status === "NO_SERVICE") {
      const noRem =
        evt.event === "NO_SERVICE_REMAINING" || evt.session.status === "NO_SERVICE_REMAINING";
      return {
        title: noRem ? "No trains remaining tonight" : "No service right now",
        body:
          evt.session.unplannableReason?.message ??
          ("changeSummary" in evt ? evt.changeSummary : undefined) ??
          evt.session.lastChangeSummary ??
          "No matching trains are running right now.",
        url,
        tag,
        kind: "sync",
      };
    }

    if (evt.event === "COMPLETED") {
      return {
        title: "Everyone arrived",
        body: evt.changeSummary ?? "All riders reached the destination.",
        url,
        tag,
        kind: "sync",
      };
    }

    if (evt.event === "RIDER_PROGRESS") {
      if (evt.nudgedRiderId) {
        if (!riderId || riderId !== evt.nudgedRiderId) return null;
        return {
          title: "Did you make the train?",
          body: evt.changeSummary ?? "Your host checked in on you.",
          url,
          tag,
          kind: "sync",
        };
      }
      if (evt.pushSubKind === "BOARDING_10M" && evt.targetRiderId) {
        if (!riderId || riderId !== evt.targetRiderId) return null;
        return {
          title: "Train arriving soon",
          body: evt.changeSummary ?? "Leaving in ~10 min — tap Boarded or Missed",
          url,
          tag,
          kind: "sync",
        };
      }
      if (evt.pushSubKind === "TRANSFER_10M" && evt.targetRiderId) {
        if (!riderId || riderId !== evt.targetRiderId) return null;
        return {
          title: "Transfer coming up",
          body:
            evt.changeSummary ?? "Your transfer train departs in ~10 min — tap Boarded or Missed.",
          url,
          tag,
          kind: "sync",
        };
      }
      if (evt.pushSubKind === "STATUS" && evt.changeSummary) {
        return {
          title: "Train Sync check-in",
          body: evt.changeSummary,
          url,
          tag,
          kind: "sync",
        };
      }
      return null;
    }

    const itinerary = evt.itinerary;
    const localPlan =
      (riderId ? itinerary?.riders.find((r) => r.riderId === riderId) : undefined) ??
      itinerary?.riders[0];
    const firstLeg = localPlan?.legs[0];

    if (!itinerary || !localPlan || !firstLeg) {
      return {
        title: evt.event === "PLANNED" ? "Train Sync ready" : "Train Sync updated",
        body: "Tap to view your meeting plan.",
        url,
        tag,
        kind: "sync",
      };
    }

    const originName = stationNameFn(localPlan.origin);
    const meetName = stationNameFn(itinerary.meetStationId);
    const depTime = formatClockTime12h(localPlan.departureSec);

    if (evt.event === "PLANNED") {
      return {
        title: "Train Sync ready",
        body: `Board at ${originName} (${depTime}, Platform ${firstLeg.originPlatformCode}) to meet at ${meetName}.`,
        url,
        tag,
        kind: "sync",
      };
    }

    if (evt.event === "ADJUSTED" && evt.planChanged) {
      const lineName = this.index.lineById.get(firstLeg.lineId)?.name ?? firstLeg.lineId;
      return {
        title: "New Train Sync train",
        body: `Board the ${depTime} ${lineName} train at ${originName}, Platform ${firstLeg.originPlatformCode}.`,
        url,
        tag,
        kind: "sync",
      };
    }

    const schedTime = formatClockTime12h(firstLeg.scheduledDepartureSec);
    const riderState = riderId ? evt.session.riders.find((r) => r.id === riderId) : undefined;
    if (
      riderState?.progress === "BOARDED" ||
      riderState?.progress === "ARRIVAL_PROMPT" ||
      depTime === schedTime
    ) {
      return {
        title: "Train Sync updated",
        body:
          evt.session.lastChangeSummary ??
          `Your group's meet time shifted — still boarding at ${depTime} from ${originName}.`,
        url,
        tag,
        kind: "sync",
      };
    }

    return {
      title: "Train Sync updated",
      body: `Board at ${depTime} from ${originName} instead of ${schedTime}.`,
      url,
      tag,
      kind: "sync",
    };
  }

  private async deliver(
    subscription: PushSubscriptionData,
    payload: PushNotificationPayload,
    options: PushSendOptions,
  ): Promise<void> {
    if (!this.sendFn) return;
    try {
      await this.sendFn(subscription, JSON.stringify(payload), options);
    } catch (err) {
      const status = extractHttpStatus(err);
      if (status === 401 || status === 403 || status === 404 || status === 410) {
        this.deleteEndpoint(subscription.endpoint);
      }
      throw err;
    }
  }

  private async deliverSafely(
    subscription: PushSubscriptionData,
    payload: PushNotificationPayload,
    options: PushSendOptions,
  ): Promise<void> {
    try {
      await this.deliver(subscription, payload, options);
    } catch {
      // Errors (including 404/410 endpoint pruning) are handled without disrupting background loops.
    }
  }
}
