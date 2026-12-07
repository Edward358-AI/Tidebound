import type { StationId } from "@tidebound/bart-data";
import { BOARDING_LEAD_SEC, TRANSFER_LEAD_SEC } from "@tidebound/bart-math";

import { formatActiveSyncSummary, type ActiveSyncSummaryTone } from "./home-dashboard";
import { buildFollowTrainMapHref } from "./map-url";
import type { SyncPushCategories } from "./push";
import type { NotificationPrefs } from "./settings-transfer";
import { pickLocalRiderPlan } from "./sync-perspective";
import type { ActiveSyncRecord } from "./sync-storage";
import type { StopAlarm, SyncSession, SyncSessionStatus } from "./types";

export const SYNC_ALERT_OVERRIDES_EVENT = "tidebound:sync-alert-overrides";

export interface SyncAlertOverrides {
  boardingMuted?: boolean;
  transferMuted?: boolean;
  criticalMuted?: boolean;
  updatesMuted?: boolean;
  canceledIds?: string[];
}

export interface StopAlarmAlertItem {
  kind: "stop-alarm";
  id: string;
  tripId: string;
  lineId: string;
  stationId: StationId;
  stationName: string;
  headsign: string;
  leadMinutes: 1 | 2 | 5;
  alarmSec: number;
  arrivalSec: number;
  state: "ARMED" | "FIRED";
  muted: boolean;
  pushRegistered: boolean;
  ringSec: number;
  href: string;
}

export interface SyncBoardingAlertItem {
  kind: "sync-boarding";
  id: string;
  code: string;
  stationId: StationId;
  stationName: string;
  platformCode: string;
  ringSec: number;
  departureSec: number;
  muted: boolean;
  href: string;
}

export interface SyncTransferAlertItem {
  kind: "sync-transfer";
  id: string;
  code: string;
  legIndex: number;
  stationId: StationId;
  stationName: string;
  platformCode: string;
  ringSec: number;
  departureSec: number;
  muted: boolean;
  href: string;
}

export interface SyncRoomAlertItem {
  kind: "sync-room";
  id: string;
  code: string;
  status: SyncSessionStatus | "LOADING";
  tone: ActiveSyncSummaryTone;
  summary: string;
  urgent: boolean;
  criticalMuted: boolean;
  updatesMuted: boolean;
  ringSec: number | null;
  href: string;
}

export type UpcomingAlertItem =
  StopAlarmAlertItem | SyncBoardingAlertItem | SyncTransferAlertItem | SyncRoomAlertItem;

function overrideStorageKey(code: string): string {
  return `tidebound.syncAlertOverrides.${code.trim().toUpperCase()}`;
}

export function readSyncAlertOverrides(
  code: string,
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): SyncAlertOverrides {
  if (!storage || !code.trim()) return {};
  try {
    const raw = storage.getItem(overrideStorageKey(code));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const obj = parsed as Record<string, unknown>;
    return {
      ...(typeof obj.boardingMuted === "boolean" ? { boardingMuted: obj.boardingMuted } : {}),
      ...(typeof obj.transferMuted === "boolean" ? { transferMuted: obj.transferMuted } : {}),
      ...(typeof obj.criticalMuted === "boolean" ? { criticalMuted: obj.criticalMuted } : {}),
      ...(typeof obj.updatesMuted === "boolean" ? { updatesMuted: obj.updatesMuted } : {}),
      ...(Array.isArray(obj.canceledIds)
        ? {
            canceledIds: obj.canceledIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            ),
          }
        : {}),
    };
  } catch {
    return {};
  }
}

export function writeSyncAlertOverrides(
  code: string,
  overrides: SyncAlertOverrides,
  storage: Pick<Storage, "setItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  const normalized = code.trim().toUpperCase();
  if (!storage || !normalized) return;
  try {
    storage.setItem(overrideStorageKey(normalized), JSON.stringify(overrides));
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(SYNC_ALERT_OVERRIDES_EVENT, { detail: { code: normalized } }),
      );
    }
  } catch {
    // Ignore storage failures.
  }
}

export function clearSyncAlertOverrides(
  code: string,
  storage: Pick<Storage, "removeItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  const normalized = code.trim().toUpperCase();
  if (!storage || !normalized) return;
  try {
    storage.removeItem(overrideStorageKey(normalized));
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(SYNC_ALERT_OVERRIDES_EVENT, { detail: { code: normalized } }),
      );
    }
  } catch {
    // Ignore storage failures.
  }
}

export function resolveEffectiveSyncCategories(
  prefs: Pick<NotificationPrefs, "enabled" | "syncCritical" | "syncUpdates">,
  overrides?: SyncAlertOverrides,
): SyncPushCategories {
  if (!prefs.enabled) {
    return { critical: false, updates: false, boarding: false, transfer: false };
  }
  const critical = prefs.syncCritical && !overrides?.criticalMuted;
  const updates = prefs.syncUpdates && !overrides?.updatesMuted;
  return {
    critical,
    updates,
    boarding: critical && !overrides?.boardingMuted,
    transfer: critical && !overrides?.transferMuted,
  };
}

export function buildUpcomingAlerts(opts: {
  stopAlarms: readonly StopAlarm[];
  activeSync: ActiveSyncRecord | null;
  syncSession: SyncSession | null;
  myRiderId: string | null;
  nowSec: number | null;
  syncOverrides?: SyncAlertOverrides;
  getStationName: (id: StationId) => string;
}): UpcomingAlertItem[] {
  const items: UpcomingAlertItem[] = [];

  for (const alarm of opts.stopAlarms) {
    if (alarm.state !== "ARMED" && alarm.state !== "FIRED") continue;
    items.push({
      kind: "stop-alarm",
      id: `stop-alarm:${alarm.id}`,
      tripId: alarm.tripId,
      lineId: alarm.lineId,
      stationId: alarm.stationId,
      stationName: opts.getStationName(alarm.stationId),
      headsign: alarm.headsign,
      leadMinutes: alarm.leadMinutes,
      alarmSec: alarm.alarmSec,
      arrivalSec: alarm.arrivalSec,
      state: alarm.state,
      muted: Boolean(alarm.muted),
      pushRegistered: Boolean(alarm.pushRegistrationId),
      ringSec: alarm.alarmSec,
      href: buildFollowTrainMapHref(alarm.tripId),
    });
  }

  if (opts.activeSync) {
    const code = opts.activeSync.code.trim().toUpperCase();
    const session = opts.syncSession?.code.trim().toUpperCase() === code ? opts.syncSession : null;
    if (!session || session.status !== "COMPLETED") {
      const overrides = opts.syncOverrides ?? {};
      const canceled = new Set(overrides.canceledIds ?? []);
      const localPlan = session ? pickLocalRiderPlan(session.itinerary, opts.myRiderId) : null;
      const myRider =
        session && opts.myRiderId
          ? (session.riders.find((r) => r.id === opts.myRiderId) ?? null)
          : null;

      if (session && session.status !== "PAUSED" && localPlan && localPlan.legs.length > 0) {
        const legIdx = Math.min(
          Math.max(0, myRider?.activeLegIndex ?? 0),
          localPlan.legs.length - 1,
        );
        const isAboard = myRider?.progress === "BOARDED" || myRider?.progress === "ARRIVAL_PROMPT";
        const isDone =
          myRider?.progress === "ARRIVED" ||
          myRider?.progress === "LIKELY_ARRIVED" ||
          myRider?.progress === "MISSED_STOP";

        if (!isDone) {
          const startIdx = isAboard ? legIdx + 1 : legIdx;
          for (let i = startIdx; i < localPlan.legs.length; i++) {
            const leg = localPlan.legs[i]!;
            if (i === 0) {
              const id = `sync-boarding:${code}`;
              if (!canceled.has(id)) {
                items.push({
                  kind: "sync-boarding",
                  id,
                  code,
                  stationId: leg.originStationId,
                  stationName: opts.getStationName(leg.originStationId),
                  platformCode: leg.originPlatformCode,
                  ringSec: leg.departureSec - BOARDING_LEAD_SEC,
                  departureSec: leg.departureSec,
                  muted: Boolean(overrides.boardingMuted),
                  href: `/sync/${code}`,
                });
              }
            } else {
              const id = `sync-transfer:${code}:${i}`;
              if (!canceled.has(id)) {
                items.push({
                  kind: "sync-transfer",
                  id,
                  code,
                  legIndex: i,
                  stationId: leg.originStationId,
                  stationName: opts.getStationName(leg.originStationId),
                  platformCode: leg.originPlatformCode,
                  ringSec: leg.departureSec - TRANSFER_LEAD_SEC,
                  departureSec: leg.departureSec,
                  muted: Boolean(overrides.transferMuted),
                  href: `/sync/${code}`,
                });
              }
            }
          }
        }
      }

      const summary = session
        ? formatActiveSyncSummary(session, {
            myRiderId: opts.myRiderId,
            nowSec: opts.nowSec,
            getStationName: opts.getStationName,
          })
        : { tone: "fine" as const, line: "Loading sync plan..." };
      const urgent =
        session?.status === "BROKEN" ||
        session?.status === "NO_SERVICE" ||
        session?.status === "NO_SERVICE_REMAINING";
      items.push({
        kind: "sync-room",
        id: `sync-room:${code}`,
        code,
        status: session ? session.status : "LOADING",
        tone: summary.tone,
        summary: summary.line,
        urgent,
        criticalMuted: Boolean(overrides.criticalMuted),
        updatesMuted: Boolean(overrides.updatesMuted),
        ringSec: null,
        href: `/sync/${code}`,
      });
    }
  }

  return sortUpcomingAlerts(items);
}

function itemUrgencyRank(item: UpcomingAlertItem): number {
  if (item.kind === "stop-alarm" && item.state === "FIRED") return 0;
  if (item.kind === "sync-room" && item.urgent) return 1;
  if (item.ringSec !== null) return 2;
  return 3;
}

export function sortUpcomingAlerts(items: readonly UpcomingAlertItem[]): UpcomingAlertItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = itemUrgencyRank(a) - itemUrgencyRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (a.ringSec !== null && b.ringSec !== null && a.ringSec !== b.ringSec) {
      return a.ringSec - b.ringSec;
    }
    return a.id.localeCompare(b.id);
  });
}

export function pickNearestUpcomingAlert(
  items: readonly UpcomingAlertItem[],
): { nearest: UpcomingAlertItem; totalCount: number } | null {
  if (items.length === 0) return null;
  const sorted = sortUpcomingAlerts(items);
  return { nearest: sorted[0]!, totalCount: sorted.length };
}
