"use client";

import { useEffect, useMemo, useRef } from "react";

import { Button } from "@/components/ui/Button";
import { getStationName } from "@/lib/bart-static";
import { formatClockTime } from "@/lib/format";
import { useLiveData } from "@/lib/live-data";
import { SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { loadOfflineEngine } from "@/lib/offline-loader";
import { readStoredOverlay, resolveOfflineOverlay } from "@/lib/offline-store";
import { useClockNowMs, usePreferences } from "@/lib/preferences";
import { getRealtimeSocket, subscribeTrain } from "@/lib/realtime";
import { unregisterAlarmPush } from "@/lib/push";
import { serverNowMs } from "@/lib/server-clock";
import { evaluateStopAlarms } from "@/lib/stop-alarm-logic";

function playAlarmChime(): void {
  if (typeof window === "undefined") return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [880, 1174.66];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.18);
      gain.gain.setValueAtTime(0.001, now + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.12, now + i * 0.18 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.18 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.18);
      osc.stop(now + i * 0.18 + 0.36);
    });
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 1000);
  } catch {
    // Audio playback can be blocked before user interaction; banner still shows.
  }
}

function sendStopNotification(title: string, body: string, tag: string): void {
  if (typeof window === "undefined" || typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  try {
    new Notification(title, { body, tag });
  } catch {
    // Ignore browser notification errors.
  }
}

export function StopAlarmMonitor() {
  const { stopAlarms, notificationPrefs, updateStopAlarm, cancelStopAlarm, showToast } =
    usePreferences();
  const { reportSnapshot, offline, storedOverlay } = useLiveData();
  const nowMs = useClockNowMs();
  const storedOverlayRef = useRef(storedOverlay);
  storedOverlayRef.current = storedOverlay;

  const armedAlarms = useMemo(() => stopAlarms.filter((a) => a.state === "ARMED"), [stopAlarms]);
  const bannerAlarms = useMemo(
    () => stopAlarms.filter((a) => a.state === "FIRED" || a.state === "CANCELED"),
    [stopAlarms],
  );

  // Keep latest alarms accessible inside socket callbacks without resubscribing every tick.
  const alarmsRef = useRef(stopAlarms);
  alarmsRef.current = stopAlarms;

  const armedTripKey = useMemo(
    () =>
      armedAlarms
        .map((a) => a.tripId)
        .sort()
        .join(","),
    [armedAlarms],
  );

  // Subscribe each armed trip over socket.io for skip/cancel/delay updates.
  useEffect(() => {
    if (SAMPLE_DATA_ONLY || !armedTripKey) return;

    const tripIds = armedTripKey.split(",").filter(Boolean);
    const unsubs = tripIds.map((tripId) =>
      subscribeTrain(tripId, (payload) => {
        reportSnapshot(payload.snapshot);
        const alarm = alarmsRef.current.find((a) => a.tripId === tripId && a.state === "ARMED");
        if (!alarm) return;

        if (!payload.train) {
          updateStopAlarm(tripId, (cur) => ({
            ...cur,
            state: "CANCELED",
            cancelReason: "Train canceled or no longer active.",
          }));
          return;
        }

        const stops = payload.train.upcomingStops ?? [];
        const match = stops.find((s) => s.stationId === alarm.stationId);
        if (!match) return;

        if (match.skipped) {
          const stationName = getStationName(alarm.stationId);
          updateStopAlarm(tripId, (cur) => ({
            ...cur,
            state: "CANCELED",
            cancelReason: `Train is skipping ${stationName}.`,
          }));
          return;
        }

        const newAlarmSec = match.arrivalSec - alarm.leadMinutes * 60;
        if (Math.abs(match.arrivalSec - alarm.arrivalSec) >= 60) {
          updateStopAlarm(tripId, (cur) => ({
            ...cur,
            movedFromSec: cur.alarmSec,
            arrivalSec: match.arrivalSec,
            delaySec: match.delaySec,
            alarmSec: match.arrivalSec - cur.leadMinutes * 60,
          }));
          showToast(`Alarm moved to ${formatClockTime(newAlarmSec)}`);
        } else if (match.delaySec !== alarm.delaySec || match.arrivalSec !== alarm.arrivalSec) {
          updateStopAlarm(tripId, (cur) => ({
            ...cur,
            arrivalSec: match.arrivalSec,
            delaySec: match.delaySec,
            alarmSec: newAlarmSec,
          }));
        }
      }),
    );

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [armedTripKey, reportSnapshot, showToast, updateStopAlarm]);

  // Keep armed alarms updating from the local timetable + cached delays while socket is down.
  useEffect(() => {
    if (SAMPLE_DATA_ONLY || !armedTripKey) return;
    let cancelled = false;

    const refreshOfflineStops = async () => {
      const socket = getRealtimeSocket();
      if (!offline && socket?.connected) return;
      try {
        const engine = await loadOfflineEngine();
        if (cancelled) return;
        const resolved = resolveOfflineOverlay(storedOverlayRef.current ?? readStoredOverlay());
        const now = serverNowMs();
        for (const alarm of alarmsRef.current) {
          if (alarm.state !== "ARMED") continue;
          const stops = engine.estimateUpcomingStopsOffline(alarm.tripId, resolved.overlay, now);
          const match = stops.find((s) => s.stationId === alarm.stationId);
          if (!match) continue;
          const newAlarmSec = match.arrivalSec - alarm.leadMinutes * 60;
          if (
            match.arrivalSec !== alarm.arrivalSec ||
            match.delaySec !== alarm.delaySec ||
            newAlarmSec !== alarm.alarmSec
          ) {
            updateStopAlarm(alarm.tripId, (cur) => ({
              ...cur,
              arrivalSec: match.arrivalSec,
              delaySec: match.delaySec,
              alarmSec: newAlarmSec,
            }));
          }
        }
      } catch {
        // Keep the existing armed alarm timing if engine loading fails cleanly.
      }
    };

    void refreshOfflineStops();
    const timer = window.setInterval(() => {
      void refreshOfflineStops();
    }, 15_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [armedTripKey, offline, updateStopAlarm]);

  // Trigger armed alarms when the live Pacific service clock reaches alarmSec, dropping yesterday's stale alarms.
  useEffect(() => {
    if (SAMPLE_DATA_ONLY || nowMs <= 0 || armedAlarms.length === 0) return;

    const { expiredTripIds, dueAlarms } = evaluateStopAlarms(armedAlarms, nowMs);
    for (const tripId of expiredTripIds) {
      const expired = armedAlarms.find((a) => a.tripId === tripId);
      cancelStopAlarm(tripId, { silent: true });
      if (expired?.pushRegistrationId) {
        void unregisterAlarmPush({ id: expired.pushRegistrationId, tripId });
      }
    }
    for (const alarm of dueAlarms) {
      const stationName = getStationName(alarm.stationId);
      updateStopAlarm(alarm.tripId, (cur) =>
        cur.state === "ARMED" ? { ...cur, state: "FIRED" } : cur,
      );
      if (!alarm.muted) {
        playAlarmChime();
        if (notificationPrefs.enabled && notificationPrefs.stopAlarms) {
          sendStopNotification(
            `Get ready for ${stationName}`,
            `${alarm.leadMinutes} min before ${stationName} (toward ${alarm.headsign})`,
            `tidebound-alarm-${alarm.tripId}`,
          );
        }
      }
    }
  }, [
    armedAlarms,
    cancelStopAlarm,
    notificationPrefs.enabled,
    notificationPrefs.stopAlarms,
    nowMs,
    updateStopAlarm,
  ]);

  if (bannerAlarms.length === 0) return null;

  return (
    <div role="alert" aria-live="assertive">
      {bannerAlarms.map((alarm) => {
        const stationName = getStationName(alarm.stationId);
        const isCanceled = alarm.state === "CANCELED";
        return (
          <div
            key={alarm.id}
            style={{
              borderBottom: "1px solid var(--border-strong)",
              background: "var(--surface-2)",
              padding: "10px 16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
            }}
          >
            <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
              {isCanceled
                ? `Stop alarm canceled for ${stationName}: ${alarm.cancelReason ?? "Service updated."}`
                : `Stop alarm: approaching ${stationName} in ~${alarm.leadMinutes} min (toward ${alarm.headsign}).`}
            </span>
            <Button
              variant="quiet"
              onClick={() => {
                cancelStopAlarm(alarm.tripId, { silent: true });
                if (alarm.pushRegistrationId) {
                  void unregisterAlarmPush({ id: alarm.pushRegistrationId, tripId: alarm.tripId });
                }
              }}
            >
              Dismiss
            </Button>
          </div>
        );
      })}
    </div>
  );
}
