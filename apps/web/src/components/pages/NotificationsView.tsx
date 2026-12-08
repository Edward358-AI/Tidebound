"use client";

import { toServiceClock } from "@tidebound/bart-math";
import Link from "next/link";
import { useEffect, useId, useMemo, useState } from "react";

import { Button, ButtonLink } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { useActiveTrip } from "@/lib/active-trip";
import { ApiError, getSyncSession, removeSyncRider } from "@/lib/api";
import { getStationName } from "@/lib/bart-static";
import { formatClockTime, formatShareCode } from "@/lib/format";
import { useLiveData } from "@/lib/live-data";
import { readStoredSyncSession, writeStoredSyncSession } from "@/lib/offline-store";
import { useClockNowMs, useElapsedTickSec, usePreferences } from "@/lib/preferences";
import {
  registerAlarmPush,
  registerSyncPush,
  unregisterAlarmPush,
  unregisterSyncPush,
} from "@/lib/push";
import { subscribeSyncSession } from "@/lib/realtime";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import {
  isStopAlarmLeadSelectable,
  STOP_ALARM_LEAD_OPTIONS,
  type StopAlarmLeadMinutes,
} from "@/lib/stop-alarm-logic";
import {
  clearStoredRiderCredentials,
  readStoredRiderId,
  readStoredRiderToken,
} from "@/lib/sync-storage";
import type { StopAlarm, SyncSession } from "@/lib/types";
import {
  buildUpcomingAlerts,
  clearSyncAlertOverrides,
  readSyncAlertOverrides,
  resolveEffectiveSyncCategories,
  SYNC_ALERT_OVERRIDES_EVENT,
  writeSyncAlertOverrides,
  type SyncAlertOverrides,
} from "@/lib/upcoming-alerts";

import styles from "./NotificationsView.module.css";

function RingSwitch({
  id,
  label,
  checked,
  disabled = false,
  onToggle,
}: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={styles.toggleCol}>
      <label htmlFor={id} className="type-small" style={{ color: "var(--text-2)" }}>
        {checked ? "Ring" : "Muted"}
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-label={label}
        aria-checked={checked}
        disabled={disabled}
        onClick={onToggle}
        className={styles.switchBtn}
      >
        <span className={styles.switchThumb} aria-hidden="true" />
      </button>
    </div>
  );
}

export function NotificationsView() {
  const baseId = useId();
  const { alerts, reportSnapshot } = useLiveData();
  const { activeTrip } = useActiveTrip();
  const {
    hydrated,
    stopAlarms,
    updateStopAlarm,
    cancelStopAlarm,
    activeSync,
    setActiveSync,
    clearActiveSync,
    notificationPrefs,
    showToast,
  } = usePreferences();
  const nowMs = useClockNowMs();
  const elapsedTickSec = useElapsedTickSec();
  const [syncSession, setSyncSession] = useState<SyncSession | null>(null);
  const [syncOverrides, setSyncOverrides] = useState<SyncAlertOverrides>({});
  const [leaveBusy, setLeaveBusy] = useState(false);

  const validActiveSync =
    hydrated && activeSync && (nowMs <= 0 || activeSync.expiresAtMs > nowMs) ? activeSync : null;
  const activeSyncCode = validActiveSync ? validActiveSync.code.trim().toUpperCase() : null;

  useEffect(() => {
    if (!activeSyncCode) {
      setSyncOverrides({});
      return;
    }
    const refresh = () => setSyncOverrides(readSyncAlertOverrides(activeSyncCode));
    refresh();
    window.addEventListener(SYNC_ALERT_OVERRIDES_EVENT, refresh);
    return () => window.removeEventListener(SYNC_ALERT_OVERRIDES_EVENT, refresh);
  }, [activeSyncCode]);

  useEffect(() => {
    if (!activeSyncCode) {
      setSyncSession(null);
      return;
    }

    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("@/lib/mock-data").then((m) => {
        if (!cancelled) setSyncSession(m.MOCK_SYNC_SESSIONS[activeSyncCode] ?? null);
      });
      return () => {
        cancelled = true;
      };
    }

    const cached = readStoredSyncSession(activeSyncCode);
    setSyncSession(cached);

    let cancelled = false;
    const controller = new AbortController();

    void getSyncSession(activeSyncCode, { signal: controller.signal })
      .then((res) => {
        if (cancelled) return;
        reportSnapshot(res.snapshot);
        const storedRider = readStoredRiderId(activeSyncCode);
        if (storedRider && !res.session.riders.some((r) => r.id === storedRider)) {
          clearActiveSync(activeSyncCode);
          clearStoredRiderCredentials(activeSyncCode);
          clearSyncAlertOverrides(activeSyncCode);
          setSyncSession(null);
          return;
        }
        writeStoredSyncSession(res.session);
        setActiveSync(res.session.code, res.session.expiresAtMs);
        setSyncSession(res.session);
      })
      .catch((err: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 404) {
          clearActiveSync(activeSyncCode);
          clearStoredRiderCredentials(activeSyncCode);
          clearSyncAlertOverrides(activeSyncCode);
          setSyncSession(null);
        }
      });

    const unsub = subscribeSyncSession(activeSyncCode, {
      onState: (payload) => {
        if (cancelled) return;
        reportSnapshot(payload.snapshot);
        writeStoredSyncSession(payload.session);
        setSyncSession(payload.session);
      },
      onUpdate: (payload) => {
        if (cancelled) return;
        reportSnapshot(payload.snapshot);
        const storedRider = readStoredRiderId(activeSyncCode);
        if (
          payload.event === "ROOM_ENDED" ||
          (payload.event === "RIDER_KICKED" &&
            payload.kickedRiderId &&
            payload.kickedRiderId === storedRider)
        ) {
          clearActiveSync(activeSyncCode);
          clearStoredRiderCredentials(activeSyncCode);
          clearSyncAlertOverrides(activeSyncCode);
          setSyncSession(null);
          return;
        }
        writeStoredSyncSession(payload.session);
        setSyncSession(payload.session);
      },
    });

    return () => {
      cancelled = true;
      controller.abort();
      unsub();
    };
  }, [activeSyncCode, clearActiveSync, reportSnapshot, setActiveSync]);

  const nowSec = SAMPLE_DATA_ONLY
    ? MOCK_NOW_SEC + elapsedTickSec
    : nowMs > 0
      ? toServiceClock(new Date(nowMs)).timeSec
      : null;

  const upcomingAlerts = useMemo(() => {
    if (!hydrated) return [];
    const myRiderId = activeSyncCode ? readStoredRiderId(activeSyncCode) : null;
    return buildUpcomingAlerts({
      stopAlarms,
      activeSync: validActiveSync,
      syncSession,
      activeTrip,
      myRiderId,
      nowSec,
      syncOverrides,
      getStationName,
    });
  }, [
    activeSyncCode,
    activeTrip,
    hydrated,
    nowSec,
    stopAlarms,
    syncOverrides,
    syncSession,
    validActiveSync,
  ]);

  const canceledAlarms = useMemo(
    () => (hydrated ? stopAlarms.filter((a) => a.state === "CANCELED") : []),
    [hydrated, stopAlarms],
  );

  const alarmById = useMemo(() => new Map(stopAlarms.map((a) => [a.id, a])), [stopAlarms]);

  const handleToggleStopAlarmRing = async (alarm: StopAlarm) => {
    const nextMuted = !alarm.muted;
    updateStopAlarm(alarm.tripId, (cur) => ({ ...cur, muted: nextMuted }));

    if (SAMPLE_DATA_ONLY) return;

    if (nextMuted) {
      if (alarm.pushRegistrationId) {
        await unregisterAlarmPush({ id: alarm.pushRegistrationId, tripId: alarm.tripId });
        updateStopAlarm(alarm.tripId, (cur) => ({ ...cur, pushRegistrationId: undefined }));
      }
      showToast(`Muted alarm for ${getStationName(alarm.stationId)}`);
      return;
    }

    if (notificationPrefs.enabled && notificationPrefs.stopAlarms) {
      const reg = await registerAlarmPush(
        {
          tripId: alarm.tripId,
          stationId: alarm.stationId,
          leadMinutes: alarm.leadMinutes,
          lineId: alarm.lineId,
          headsign: alarm.headsign,
          serviceDate: alarm.serviceDate,
          arrivalSec: alarm.arrivalSec,
        },
        { requestPermission: false },
      );
      if (reg) {
        updateStopAlarm(alarm.tripId, (cur) => ({ ...cur, pushRegistrationId: reg.id }));
      }
    }
    showToast(`Alert will ring for ${getStationName(alarm.stationId)}`);
  };

  const handleCancelStopAlarm = (alarm: StopAlarm, opts?: { silent?: boolean }) => {
    cancelStopAlarm(alarm.tripId, opts);
    if (!SAMPLE_DATA_ONLY && alarm.pushRegistrationId) {
      void unregisterAlarmPush({ id: alarm.pushRegistrationId, tripId: alarm.tripId });
    }
  };

  const handleChangeStopAlarmLead = async (
    alarm: StopAlarm,
    nextLead: StopAlarmLeadMinutes,
  ) => {
    if (
      nextLead === alarm.leadMinutes ||
      !isStopAlarmLeadSelectable(alarm.arrivalSec, nextLead, nowSec)
    ) {
      return;
    }
    updateStopAlarm(alarm.tripId, (cur) => ({
      ...cur,
      leadMinutes: nextLead,
      alarmSec: cur.arrivalSec - nextLead * 60,
      movedFromSec: undefined,
    }));
    showToast(`Alarm set for ${nextLead} min before ${getStationName(alarm.stationId)}`);

    if (
      SAMPLE_DATA_ONLY ||
      alarm.muted ||
      !notificationPrefs.enabled ||
      !notificationPrefs.stopAlarms
    ) {
      return;
    }
    if (alarm.pushRegistrationId) {
      await unregisterAlarmPush({ id: alarm.pushRegistrationId, tripId: alarm.tripId });
    }
    const reg = await registerAlarmPush(
      {
        tripId: alarm.tripId,
        stationId: alarm.stationId,
        leadMinutes: nextLead,
        lineId: alarm.lineId,
        headsign: alarm.headsign,
        serviceDate: alarm.serviceDate,
        arrivalSec: alarm.arrivalSec,
      },
      { requestPermission: false },
    );
    if (reg) {
      updateStopAlarm(alarm.tripId, (cur) =>
        cur.leadMinutes === nextLead ? { ...cur, pushRegistrationId: reg.id } : cur,
      );
    }
  };

  const applySyncOverrideUpdate = async (
    code: string,
    patch: Partial<SyncAlertOverrides>,
    toastMsg?: string,
  ) => {
    const current = readSyncAlertOverrides(code);
    const next: SyncAlertOverrides = { ...current, ...patch };
    writeSyncAlertOverrides(code, next);
    setSyncOverrides(next);

    if (!SAMPLE_DATA_ONLY && notificationPrefs.enabled) {
      const effective = resolveEffectiveSyncCategories(notificationPrefs, next);
      const myRiderId = readStoredRiderId(code);
      await registerSyncPush(code, myRiderId, {
        requestPermission: false,
        syncCategories: effective,
      });
    }
    if (toastMsg) {
      showToast(toastMsg);
    }
  };

  const handleLeaveSync = async (code: string) => {
    setLeaveBusy(true);
    try {
      if (!SAMPLE_DATA_ONLY) {
        await unregisterSyncPush(code);
        const rId = readStoredRiderId(code);
        const rTok = readStoredRiderToken(code);
        if (rId && rTok) {
          await removeSyncRider(code, rId, rTok).catch(() => {});
        }
      }
      clearStoredRiderCredentials(code);
      clearSyncAlertOverrides(code);
      clearActiveSync(code);
      setSyncSession(null);
      showToast("Left sync");
    } finally {
      setLeaveBusy(false);
    }
  };

  const hasCanceledSyncAlerts = Boolean(
    activeSyncCode && (syncOverrides.canceledIds?.length ?? 0) > 0,
  );

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.header}>
        <div className={styles.headerTitle}>
          <h1 className="type-title">Alerts</h1>
          <p className="type-small tnum" style={{ color: "var(--text-2)" }}>
            {upcomingAlerts.length === 0
              ? "No upcoming stop alarms or Train Sync alerts."
              : `${upcomingAlerts.length} active ${upcomingAlerts.length === 1 ? "alert" : "alerts"} · sorted soonest first`}
          </p>
        </div>
        <Link href="/settings#notifications" className="type-small-strong hairline-link">
          Notification settings
        </Link>
      </header>

      {hydrated && !notificationPrefs.enabled && upcomingAlerts.length > 0 && (
        <div className={styles.callout} role="status">
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            Background alerts are turned off on this device. Stop alarms still chime while a tab is
            open unless muted below.
          </p>
          <Link href="/settings#notifications" className="type-small-strong hairline-link">
            Enable in Settings
          </Link>
        </div>
      )}

      {upcomingAlerts.length > 0 ? (
        <div className={styles.list} role="list" aria-label="Upcoming alerts">
          {upcomingAlerts.map((item) => {
            if (item.kind === "stop-alarm") {
              const alarm = alarmById.get(item.id.replace(/^stop-alarm:/, ""));
              const deltaMin = nowSec !== null ? Math.round((item.alarmSec - nowSec) / 60) : null;
              const timingLabel =
                item.state === "FIRED" || (deltaMin !== null && deltaMin <= 0)
                  ? `Now · ${formatClockTime(item.arrivalSec)}`
                  : deltaMin !== null
                    ? `In ${deltaMin} min · ${formatClockTime(item.arrivalSec)}`
                    : formatClockTime(item.arrivalSec);

              return (
                <article
                  key={item.id}
                  role="listitem"
                  className={`${styles.card} ${item.state === "FIRED" ? styles.cardAttention : ""}`}
                >
                  <div className={styles.cardTop}>
                    <div className={styles.cardMain}>
                      <div className={styles.titleRow}>
                        <LineTag lineId={item.lineId} variant="bar" />
                        <span className="type-subheading" style={{ color: "var(--text-1)" }}>
                          Stop alarm · {item.stationName}
                        </span>
                      </div>
                      <div className={styles.metaRow}>
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          {timingLabel}
                        </span>
                        <span className="type-small" style={{ color: "var(--text-3)" }}>
                          ·
                        </span>
                        <span className="type-small" style={{ color: "var(--text-2)" }}>
                          Toward {item.headsign} ({item.leadMinutes} min lead)
                        </span>
                      </div>
                      <span className="type-micro" style={{ color: "var(--text-3)" }}>
                        {item.muted
                          ? "Muted — will not chime or push"
                          : item.pushRegistered
                            ? "Rings with sound + background push"
                            : notificationPrefs.enabled && notificationPrefs.stopAlarms
                              ? "Rings in open tab"
                              : "Rings in open tab only"}
                      </span>
                    </div>

                    {alarm && item.state === "ARMED" && (
                      <RingSwitch
                        id={`${baseId}-${item.id}`}
                        label={`Ring alert for ${item.stationName}`}
                        checked={!item.muted}
                        onToggle={() => void handleToggleStopAlarmRing(alarm)}
                      />
                    )}
                  </div>

                  {alarm && item.state === "ARMED" && (
                    <div className={styles.leadRow}>
                      <span className="type-small" style={{ color: "var(--text-2)" }}>
                        Lead time
                      </span>
                      <SegmentedControl
                        ariaLabel={`Alert lead time for ${item.stationName}`}
                        options={STOP_ALARM_LEAD_OPTIONS.map((mins) => ({
                          value: String(mins) as `${StopAlarmLeadMinutes}`,
                          label: `${mins} min`,
                          disabled: !isStopAlarmLeadSelectable(alarm.arrivalSec, mins, nowSec),
                        }))}
                        value={String(alarm.leadMinutes) as `${StopAlarmLeadMinutes}`}
                        onChange={(val) =>
                          void handleChangeStopAlarmLead(
                            alarm,
                            Number(val) as StopAlarmLeadMinutes,
                          )
                        }
                      />
                    </div>
                  )}

                  <div className={styles.actionsRow}>
                    <div className={styles.actionsLeft}>
                      <Link href={item.href} className="type-small-strong hairline-link">
                        Track train
                      </Link>
                    </div>
                    <div className={styles.actionsRight}>
                      {alarm && (
                        <Button
                          variant="quiet"
                          onClick={() =>
                            handleCancelStopAlarm(alarm, { silent: item.state === "FIRED" })
                          }
                        >
                          {item.state === "FIRED" ? "Dismiss" : "Cancel"}
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              );
            }

            if (item.kind === "sync-boarding" || item.kind === "sync-transfer") {
              const isTransfer = item.kind === "sync-transfer";
              const deltaMin = nowSec !== null ? Math.round((item.ringSec - nowSec) / 60) : null;
              const timingLabel =
                deltaMin === null
                  ? formatClockTime(item.departureSec)
                  : deltaMin <= 0
                    ? `Due now · Departs ${formatClockTime(item.departureSec)}`
                    : `In ${deltaMin} min · Departs ${formatClockTime(item.departureSec)}`;

              return (
                <article key={item.id} role="listitem" className={styles.card}>
                  <div className={styles.cardTop}>
                    <div className={styles.cardMain}>
                      <div className={styles.titleRow}>
                        <SignalGlyph tone={item.muted ? "muted" : "fine"} size={9} />
                        <span className="type-subheading" style={{ color: "var(--text-1)" }}>
                          {isTransfer ? "Transfer alert" : "Boarding alert"} · {item.stationName}
                        </span>
                      </div>
                      <div className={styles.metaRow}>
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          {timingLabel}
                        </span>
                        <span className="type-small" style={{ color: "var(--text-3)" }}>
                          ·
                        </span>
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          Platform {item.platformCode} · Sync {formatShareCode(item.code)}
                        </span>
                      </div>
                      <span className="type-micro" style={{ color: "var(--text-3)" }}>
                        {item.muted
                          ? "Muted — no push notification before departure"
                          : notificationPrefs.enabled && notificationPrefs.syncCritical
                            ? "Pushes ~10 min before departure"
                            : "In-app check-in only (background alerts disabled)"}
                      </span>
                    </div>

                    <RingSwitch
                      id={`${baseId}-${item.id}`}
                      label={`Ring ${isTransfer ? "transfer" : "boarding"} alert for ${item.stationName}`}
                      checked={!item.muted}
                      onToggle={() =>
                        void applySyncOverrideUpdate(
                          item.code,
                          isTransfer
                            ? { transferMuted: !item.muted }
                            : { boardingMuted: !item.muted },
                          !item.muted
                            ? `Muted ${isTransfer ? "transfer" : "boarding"} alert`
                            : `Enabled ${isTransfer ? "transfer" : "boarding"} alert`,
                        )
                      }
                    />
                  </div>

                  <div className={styles.actionsRow}>
                    <div className={styles.actionsLeft}>
                      <Link href={item.href} className="type-small-strong hairline-link">
                        Open sync
                      </Link>
                    </div>
                    <div className={styles.actionsRight}>
                      <Button
                        variant="quiet"
                        onClick={() => {
                          const existing = readSyncAlertOverrides(item.code).canceledIds ?? [];
                          const nextIds = existing.includes(item.id)
                            ? existing
                            : [...existing, item.id];
                          void applySyncOverrideUpdate(
                            item.code,
                            {
                              canceledIds: nextIds,
                              ...(isTransfer ? { transferMuted: true } : { boardingMuted: true }),
                            },
                            `Canceled ${isTransfer ? "transfer" : "boarding"} alert`,
                          );
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                </article>
              );
            }

            if (item.kind === "active-trip-boarding" || item.kind === "active-trip-transfer") {
              const isTransfer = item.kind === "active-trip-transfer";
              const deltaMin = nowSec !== null ? Math.round((item.ringSec - nowSec) / 60) : null;
              const timingLabel =
                deltaMin === null
                  ? formatClockTime(item.departureSec)
                  : deltaMin <= 0
                    ? `Due now · Departs ${formatClockTime(item.departureSec)}`
                    : `In ${deltaMin} min · Departs ${formatClockTime(item.departureSec)}`;
              return (
                <article key={item.id} role="listitem" className={styles.card}>
                  <div className={styles.cardTop}>
                    <div className={styles.cardMain}>
                      <div className={styles.titleRow}>
                        <SignalGlyph tone="fine" size={9} />
                        <span className="type-subheading" style={{ color: "var(--text-1)" }}>
                          {isTransfer ? "Trip transfer" : "Trip boarding"} · {item.stationName}
                        </span>
                      </div>
                      <div className={styles.metaRow}>
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          {timingLabel}
                        </span>
                        <span className="type-small" style={{ color: "var(--text-3)" }}>
                          ·
                        </span>
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          Platform {item.platformCode}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className={styles.actionsRow}>
                    <div className={styles.actionsLeft}>
                      <Link href={item.href} className="type-small-strong hairline-link">
                        Open trip
                      </Link>
                    </div>
                  </div>
                </article>
              );
            }

            if (item.kind === "active-trip-live") {
              return (
                <article
                  key={item.id}
                  role="listitem"
                  className={`${styles.card} ${
                    item.tone === "attention"
                      ? styles.cardAttention
                      : item.tone === "critical"
                        ? styles.cardCritical
                        : ""
                  }`}
                >
                  <div className={styles.cardTop}>
                    <div className={styles.cardMain}>
                      <div className={styles.titleRow}>
                        <SignalGlyph tone={item.tone} size={9} />
                        <span className="type-subheading" style={{ color: "var(--text-1)" }}>
                          Active trip · {item.originName} → {item.destinationName}
                        </span>
                      </div>
                      <p className="type-small tnum" style={{ color: "var(--text-2)" }}>
                        {item.summary}
                      </p>
                    </div>
                  </div>
                  <div className={styles.actionsRow}>
                    <div className={styles.actionsLeft}>
                      <Link href={item.href} className="type-small-strong hairline-link">
                        Open trip
                      </Link>
                    </div>
                  </div>
                </article>
              );
            }

            // sync-room
            return (
              <article
                key={item.id}
                role="listitem"
                className={`${styles.card} ${
                  item.tone === "attention"
                    ? styles.cardAttention
                    : item.tone === "critical"
                      ? styles.cardCritical
                      : ""
                }`}
              >
                <div className={styles.cardTop}>
                  <div className={styles.cardMain}>
                    <div className={styles.titleRow}>
                      <SignalGlyph tone={item.tone} size={9} />
                      <span className="type-subheading" style={{ color: "var(--text-1)" }}>
                        Train Sync · <span className="tnum">{formatShareCode(item.code)}</span>
                      </span>
                    </div>
                    <p className="type-small tnum" style={{ color: "var(--text-2)" }}>
                      {item.summary}
                    </p>
                  </div>
                </div>

                <div className={styles.roomControls}>
                  <div className={styles.roomControlRow}>
                    <span className="type-small" style={{ color: "var(--text-2)" }}>
                      Critical sync alerts (broken plan, nudge, kicked)
                    </span>
                    <RingSwitch
                      id={`${baseId}-${item.id}-crit`}
                      label="Ring critical sync alerts"
                      checked={!item.criticalMuted}
                      onToggle={() =>
                        void applySyncOverrideUpdate(
                          item.code,
                          { criticalMuted: !item.criticalMuted },
                          !item.criticalMuted
                            ? "Muted critical sync alerts"
                            : "Enabled critical sync alerts",
                        )
                      }
                    />
                  </div>
                  <div className={styles.roomControlRow}>
                    <span className="type-small" style={{ color: "var(--text-2)" }}>
                      Room updates (joins, timing shifts, buffer/destination changes)
                    </span>
                    <RingSwitch
                      id={`${baseId}-${item.id}-upd`}
                      label="Ring room update alerts"
                      checked={!item.updatesMuted}
                      onToggle={() =>
                        void applySyncOverrideUpdate(
                          item.code,
                          { updatesMuted: !item.updatesMuted },
                          !item.updatesMuted ? "Muted room updates" : "Enabled room updates",
                        )
                      }
                    />
                  </div>
                </div>

                <div className={styles.actionsRow}>
                  <div className={styles.actionsLeft}>
                    <Link href={item.href} className="type-small-strong hairline-link">
                      Open sync
                    </Link>
                    {hasCanceledSyncAlerts && (
                      <Button
                        variant="quiet"
                        onClick={() =>
                          void applySyncOverrideUpdate(
                            item.code,
                            { canceledIds: [], boardingMuted: false, transferMuted: false },
                            "Restored boarding and transfer alerts",
                          )
                        }
                      >
                        Restore canceled alerts
                      </Button>
                    )}
                  </div>
                  <div className={styles.actionsRight}>
                    <Button
                      variant="quiet"
                      disabled={leaveBusy}
                      onClick={() => void handleLeaveSync(item.code)}
                    >
                      {leaveBusy ? "Leaving..." : "Leave sync"}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className={styles.empty}>
          <p className="type-body" style={{ color: "var(--text-2)" }}>
            You don&apos;t have any upcoming Stop Alarms or Train Sync alerts. Arm a stop alarm
            while tracking a train on the Map, or start a Train Sync.
          </p>
          <div className={styles.emptyActions}>
            <ButtonLink href="/map" variant="secondary">
              Open live map
            </ButtonLink>
            <ButtonLink href="/sync" variant="secondary">
              Train Sync
            </ButtonLink>
          </div>
        </div>
      )}

      {canceledAlarms.length > 0 && (
        <>
          <h2 className={`type-small-strong ${styles.sectionTitle}`}>Canceled stop alarms</h2>
          <div className={styles.list}>
            {canceledAlarms.map((alarm) => (
              <div key={alarm.id} className={`${styles.card} ${styles.cardCritical}`}>
                <div className={styles.cardTop}>
                  <div className={styles.cardMain}>
                    <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                      Stop alarm canceled · {getStationName(alarm.stationId)}
                    </span>
                    <span className="type-small" style={{ color: "var(--text-2)" }}>
                      {alarm.cancelReason ?? "Service updated."}
                    </span>
                  </div>
                  <Button
                    variant="quiet"
                    onClick={() => handleCancelStopAlarm(alarm, { silent: true })}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <div className={styles.callout}>
        <div className={styles.cardMain}>
          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
            BART service advisories
          </span>
          <span className="type-small" style={{ color: "var(--text-2)" }}>
            {alerts.length > 0
              ? `${alerts.length} active BART service or elevator ${alerts.length === 1 ? "advisory" : "advisories"} (shown live in-app).`
              : "No active BART advisories right now."}
          </span>
        </div>
        <Link href="/alerts" className="type-small-strong hairline-link">
          View advisories
        </Link>
      </div>
    </div>
  );
}
