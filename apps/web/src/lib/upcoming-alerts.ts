import type { StationId } from "@tidebound/bart-data";
import {
  BOARDING_LEAD_SEC,
  TRANSFER_LEAD_SEC,
  type ActiveTripPlanStatus,
  type ActiveTripSession,
  type RiderLegStatus,
} from "@tidebound/bart-math";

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

export interface ActiveTripBoardingAlertItem {
  kind: "active-trip-boarding";
  id: string;
  tripId: string;
  stationId: StationId;
  stationName: string;
  platformCode: string;
  ringSec: number;
  departureSec: number;
  href: string;
}

export interface ActiveTripTransferAlertItem {
  kind: "active-trip-transfer";
  id: string;
  legIndex: number;
  stationId: StationId;
  stationName: string;
  platformCode: string;
  ringSec: number;
  departureSec: number;
  href: string;
}

export interface ActiveTripLiveAlertItem {
  kind: "active-trip-live";
  id: string;
  originStationId: StationId;
  destinationStationId: StationId;
  originName: string;
  destinationName: string;
  planStatus: ActiveTripPlanStatus;
  progress: RiderLegStatus;
  tone: ActiveSyncSummaryTone;
  summary: string;
  urgent: boolean;
  ringSec: number | null;
  href: string;
}

export type UpcomingAlertItem =
  | StopAlarmAlertItem
  | SyncBoardingAlertItem
  | SyncTransferAlertItem
  | SyncRoomAlertItem
  | ActiveTripBoardingAlertItem
  | ActiveTripTransferAlertItem
  | ActiveTripLiveAlertItem;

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

function formatActiveTripSummary(
  trip: ActiveTripSession,
  getStationName: (id: StationId) => string,
): { tone: ActiveSyncSummaryTone; summary: string; urgent: boolean } {
  const destName = getStationName(trip.destinationStationId);
  if (trip.planStatus === "NO_SERVICE_REMAINING" || trip.planStatus === "BROKEN") {
    return {
      tone: "critical",
      summary: trip.lastChangeSummary ?? `Trip to ${destName} needs attention`,
      urgent: true,
    };
  }
  if (trip.progress === "MISSED_STOP") {
    return {
      tone: "critical",
      summary: trip.missedStopRecovery
        ? `Missed stop · exit at ${getStationName(trip.missedStopRecovery.overshootStationId)}`
        : `Missed stop · return to ${destName}`,
      urgent: true,
    };
  }
  if (trip.progress === "ASSUMED_MISSED") {
    return {
      tone: "attention",
      summary: "Did you miss your train? Next train ready",
      urgent: true,
    };
  }
  if (trip.progress === "BOARDED" || trip.progress === "ARRIVAL_PROMPT") {
    const nextName = trip.liveTrainStatus
      ? getStationName(trip.liveTrainStatus.nextStationId)
      : destName;
    return {
      tone: trip.planStatus === "ADJUSTED" ? "attention" : "fine",
      summary:
        trip.progress === "ARRIVAL_PROMPT"
          ? `Approaching ${destName}`
          : `On board · next ${nextName}`,
      urgent: false,
    };
  }
  const activeLeg = trip.itinerary.legs[trip.activeLegIndex];
  const originName = getStationName(activeLeg?.originStationId ?? trip.originStationId);
  return {
    tone: trip.planStatus === "ADJUSTED" ? "attention" : "fine",
    summary:
      trip.lastChangeSummary ??
      (activeLeg
        ? `Board at ${originName} · Platform ${activeLeg.originPlatformCode}`
        : `Trip to ${destName}`),
    urgent: false,
  };
}

export function buildUpcomingAlerts(opts: {
  stopAlarms: readonly StopAlarm[];
  activeSync: ActiveSyncRecord | null;
  syncSession: SyncSession | null;
  activeTrip?: ActiveTripSession | null;
  myRiderId: string | null;
  nowSec: number | null;
  syncOverrides?: SyncAlertOverrides;
  getStationName: (id: StationId) => string;
}): UpcomingAlertItem[] {
  const items: UpcomingAlertItem[] = [];
  const runningTrip =
    opts.activeTrip && opts.activeTrip.planStatus !== "COMPLETED" ? opts.activeTrip : null;

  for (const alarm of opts.stopAlarms) {
    if (alarm.state !== "ARMED" && alarm.state !== "FIRED") continue;
    // Suppress auto-managed active-trip exit alarms on / and /notifications (one clean card per journey)
    if (runningTrip && alarm.sourceActiveTripId === runningTrip.id) continue;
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
      href: alarm.returnPath === "trip" ? "/trip" : buildFollowTrainMapHref(alarm.tripId),
    });
  }

  if (runningTrip) {
    const legs = runningTrip.itinerary.legs;
    const legIdx = Math.min(Math.max(0, runningTrip.activeLegIndex), Math.max(0, legs.length - 1));
    const isAboard =
      runningTrip.progress === "BOARDED" || runningTrip.progress === "ARRIVAL_PROMPT";
    const isDone =
      runningTrip.progress === "ARRIVED" ||
      runningTrip.progress === "LIKELY_ARRIVED" ||
      runningTrip.progress === "MISSED_STOP";

    if (!isDone && legs.length > 0 && runningTrip.planStatus !== "NO_SERVICE_REMAINING") {
      const startIdx = isAboard ? legIdx + 1 : legIdx;
      for (let i = startIdx; i < legs.length; i++) {
        const leg = legs[i]!;
        if (i === 0) {
          items.push({
            kind: "active-trip-boarding",
            id: `active-trip-boarding:${runningTrip.id}`,
            tripId: leg.tripId,
            stationId: leg.originStationId,
            stationName: opts.getStationName(leg.originStationId),
            platformCode: leg.originPlatformCode,
            ringSec: leg.departureSec - BOARDING_LEAD_SEC,
            departureSec: leg.departureSec,
            href: "/trip",
          });
        } else {
          items.push({
            kind: "active-trip-transfer",
            id: `active-trip-transfer:${runningTrip.id}:${i}`,
            legIndex: i,
            stationId: leg.originStationId,
            stationName: opts.getStationName(leg.originStationId),
            platformCode: leg.originPlatformCode,
            ringSec: leg.departureSec - TRANSFER_LEAD_SEC,
            departureSec: leg.departureSec,
            href: "/trip",
          });
        }
      }
    }

    const formatted = formatActiveTripSummary(runningTrip, opts.getStationName);
    items.push({
      kind: "active-trip-live",
      id: `active-trip-live:${runningTrip.id}`,
      originStationId: runningTrip.originStationId,
      destinationStationId: runningTrip.destinationStationId,
      originName: opts.getStationName(runningTrip.originStationId),
      destinationName: opts.getStationName(runningTrip.destinationStationId),
      planStatus: runningTrip.planStatus,
      progress: runningTrip.progress,
      tone: formatted.tone,
      summary: formatted.summary,
      urgent: formatted.urgent,
      ringSec: null,
      href: "/trip",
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
  if ((item.kind === "sync-room" || item.kind === "active-trip-live") && item.urgent) return 1;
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
