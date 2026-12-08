"use client";

import { computeLogbookStats, type FareCategoryKey, type RideLogEntry } from "@tidebound/bart-math";
import type { ThemeMode } from "@tidebound/bart-ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { SavedStationsSheet } from "@/components/transit/SavedStationsSheet";
import { Button } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { allStations, railLines } from "@/lib/bart-static";
import {
  clearRideLogbook,
  parseAndMergeRideLogbookImport,
  readRideLogbook,
  serializeRideLogbookExport,
  subscribeRideLogbook,
  writeRideLogbook,
} from "@/lib/ride-log-storage";
import { SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import {
  cancelOfflineMapDownload,
  DEFAULT_OFFLINE_MAP_BYTES,
  fetchOfflineMapSize,
  formatMb,
  getOfflineMapDownloadState,
  getOfflineMapStatus,
  isIosSafariNotStandalone,
  onOfflineMapChange,
  reconcileOfflineMapDownload,
  removeOfflineMap,
  startOfflineMapDownload,
  subscribeOfflineMapDownload,
  type OfflineMapDownloadState,
  type OfflineMapStatus,
} from "@/lib/offline-map";
import { applyResolvedTheme, usePreferences } from "@/lib/preferences";
import {
  detectPushEnvironment,
  ensurePushSubscription,
  ensurePushSubscriptionWithResult,
  registerAlarmPush,
  registerSyncPush,
  sendTestPushNotification,
  unregisterAlarmPush,
  unregisterSyncPush,
  unsubscribePushSubscription,
  type PushEnvironment,
} from "@/lib/push";
import {
  decodeSettingsBackup,
  encodeSettingsBackup,
  type AlarmLeadMinutes,
  type ExportedSettingsData,
} from "@/lib/settings-transfer";
import { clearAppCaches } from "@/lib/sw-client";
import { readStoredRiderId } from "@/lib/sync-storage";
import { readSyncAlertOverrides, resolveEffectiveSyncCategories } from "@/lib/upcoming-alerts";

import styles from "./SettingsView.module.css";

const VALID_STATION_IDS = new Set<string>(allStations.map((s) => s.id));

const THEME_OPTIONS = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "system", label: "System" },
] as const;

const FARE_OPTIONS = [
  { value: "clipper", label: "Clipper" },
  { value: "youth", label: "Youth" },
  { value: "senior", label: "Senior" },
  { value: "start", label: "START" },
] as const;

const LEAD_OPTIONS = [
  { value: "1", label: "1 min" },
  { value: "2", label: "2 min" },
  { value: "5", label: "5 min" },
] as const;

interface SwitchRowProps {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

function SwitchRow({
  id,
  label,
  description,
  checked,
  disabled = false,
  onToggle,
}: SwitchRowProps) {
  return (
    <div className={styles.row}>
      <div className={styles.rowCopy}>
        <label htmlFor={id} className="type-small-strong" style={{ color: "var(--text-1)" }}>
          {label}
        </label>
        <p className="type-small" style={{ color: "var(--text-2)" }}>
          {description}
        </p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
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

export function SettingsView() {
  const {
    hydrated,
    themeMode,
    setThemeMode,
    savedStations,
    recentStations,
    clearRecentStations,
    dismissedAlerts,
    clearDismissedAlerts,
    fareCategory,
    setFareCategory,
    defaultAlarmLeadMin,
    setDefaultAlarmLeadMin,
    showHomeFeatures,
    setShowHomeFeatures,
    notificationPrefs,
    setNotificationPrefs,
    stopAlarms,
    updateStopAlarm,
    activeSync,
    applyImportedSettings,
    resetAllLocalData,
    showToast,
  } = usePreferences();

  const masterId = useId();
  const stopAlarmCatId = useId();
  const syncCritCatId = useId();
  const syncUpdCatId = useId();
  const homeGuideId = useId();
  const exportFieldId = useId();
  const importFieldId = useId();

  // Notifications state
  const [pushEnv, setPushEnv] = useState<PushEnvironment>("unsupported");
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(
    null,
  );

  // Offline street map state (backed by singleton manager so downloads survive navigation/sleep)
  const [offlineStatus, setOfflineStatus] = useState<OfflineMapStatus>({
    saved: false,
    bytes: null,
    backend: null,
  });
  const [offlineSizeBytes, setOfflineSizeBytes] = useState(DEFAULT_OFFLINE_MAP_BYTES);
  const [downloadState, setDownloadState] = useState<OfflineMapDownloadState>(() =>
    getOfflineMapDownloadState(),
  );
  const [iosSafariHint, setIosSafariHint] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Export / import / reset state
  const [showExportCode, setShowExportCode] = useState(false);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<{
    data: ExportedSettingsData;
    summary: string;
  } | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [logbookEntries, setLogbookEntries] = useState<RideLogEntry[]>([]);
  const [logbookFeedback, setLogbookFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(
    null,
  );
  const [confirmClearLogbookOpen, setConfirmClearLogbookOpen] = useState(false);
  const logbookFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const sync = () => setLogbookEntries(readRideLogbook());
    sync();
    return subscribeRideLogbook(sync);
  }, []);

  const logbookStats = useMemo(
    () => computeLogbookStats({ stations: allStations, lines: railLines }, logbookEntries),
    [logbookEntries],
  );

  const handleExportLogbookJson = () => {
    if (logbookEntries.length === 0 || typeof document === "undefined") return;
    const json = serializeRideLogbookExport(logbookEntries);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tidebound-logbook-${today}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Ride logbook exported");
  };

  const handleImportLogbookFile = async (file: File | null) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setLogbookFeedback({ tone: "err", text: "File is too large (max 5 MB)." });
      if (logbookFileInputRef.current) logbookFileInputRef.current.value = "";
      return;
    }
    try {
      const text = await file.text();
      const res = parseAndMergeRideLogbookImport(text, readRideLogbook());
      if (!res.ok) {
        setLogbookFeedback({ tone: "err", text: res.error });
        return;
      }
      const next = writeRideLogbook(res.merged);
      setLogbookEntries(next);
      setLogbookFeedback({
        tone: "ok",
        text: `Added ${res.addedCount} ${res.addedCount === 1 ? "ride" : "rides"} (${res.skippedCount} ${res.skippedCount === 1 ? "duplicate" : "duplicates"} skipped)`,
      });
    } catch {
      setLogbookFeedback({ tone: "err", text: "Could not read the selected file." });
    } finally {
      if (logbookFileInputRef.current) {
        logbookFileInputRef.current.value = "";
      }
    }
  };

  const handleConfirmClearLogbook = () => {
    setConfirmClearLogbookOpen(false);
    clearRideLogbook();
    setLogbookEntries([]);
    setLogbookFeedback(null);
    showToast("Ride logbook cleared");
  };
  const [savedStationsSheetOpen, setSavedStationsSheetOpen] = useState(false);

  useEffect(() => {
    setPushEnv(detectPushEnvironment());
    setIosSafariHint(isIosSafariNotStandalone());
    let active = true;
    const refreshMapStatus = () => {
      void getOfflineMapStatus().then((st) => {
        if (active) setOfflineStatus(st);
      });
    };
    refreshMapStatus();
    setDownloadState(getOfflineMapDownloadState());
    void reconcileOfflineMapDownload().then((st) => {
      if (active) setDownloadState(st);
    });
    const ac = new AbortController();
    void fetchOfflineMapSize(ac.signal).then((bytes) => {
      if (active) setOfflineSizeBytes(bytes);
    });
    const unsubStatus = onOfflineMapChange(refreshMapStatus);
    const unsubDownload = subscribeOfflineMapDownload((next) => {
      if (active) setDownloadState(next);
    });
    return () => {
      active = false;
      ac.abort();
      unsubStatus();
      unsubDownload();
    };
  }, []);

  const backupCode = useMemo(() => {
    if (!hydrated) return "";
    return encodeSettingsBackup({
      theme: themeMode,
      savedStations,
      recentStations,
      dismissedAlerts,
      fareCategory,
      showHomeFeatures,
      defaultAlarmLeadMin,
      notificationPrefs,
    });
  }, [
    defaultAlarmLeadMin,
    dismissedAlerts,
    fareCategory,
    hydrated,
    notificationPrefs,
    recentStations,
    savedStations,
    showHomeFeatures,
    themeMode,
  ]);

  const syncArmedAlarmsPush = async (enableStopAlarmPush: boolean) => {
    if (SAMPLE_DATA_ONLY) return;
    const armed = stopAlarms.filter((a) => a.state === "ARMED");
    if (!enableStopAlarmPush) {
      await Promise.all(
        armed.map(async (alarm) => {
          await unregisterAlarmPush({ id: alarm.pushRegistrationId, tripId: alarm.tripId });
          updateStopAlarm(alarm.tripId, (cur) => ({ ...cur, pushRegistrationId: undefined }));
        }),
      );
      return;
    }

    await Promise.all(
      armed.map(async (alarm) => {
        if (alarm.muted) {
          if (alarm.pushRegistrationId) {
            await unregisterAlarmPush({ id: alarm.pushRegistrationId, tripId: alarm.tripId });
            updateStopAlarm(alarm.tripId, (cur) => ({ ...cur, pushRegistrationId: undefined }));
          }
          return;
        }
        if (alarm.pushRegistrationId) return;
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
      }),
    );
  };

  const syncActiveRoomPush = async (prefs: {
    enabled: boolean;
    syncCritical: boolean;
    syncUpdates: boolean;
  }) => {
    if (SAMPLE_DATA_ONLY || !activeSync) return;
    if (!prefs.enabled) {
      await unregisterSyncPush(activeSync.code);
      return;
    }
    const effective = resolveEffectiveSyncCategories(
      prefs,
      readSyncAlertOverrides(activeSync.code),
    );
    if (!effective.critical && !effective.updates && !effective.boarding && !effective.transfer) {
      await unregisterSyncPush(activeSync.code);
      return;
    }
    const myRiderId = readStoredRiderId(activeSync.code);
    await registerSyncPush(activeSync.code, myRiderId, {
      requestPermission: false,
      syncCategories: effective,
    });
  };

  const handleToggleMasterNotifications = async () => {
    if (SAMPLE_DATA_ONLY || pushBusy) return;
    setPushFeedback(null);
    setPushBusy(true);

    try {
      if (notificationPrefs.enabled) {
        setNotificationPrefs((cur) => ({ ...cur, enabled: false }));
        await syncArmedAlarmsPush(false);
        await syncActiveRoomPush({
          enabled: false,
          syncCritical: notificationPrefs.syncCritical,
          syncUpdates: notificationPrefs.syncUpdates,
        });
        await unsubscribePushSubscription();
        setPushEnv(detectPushEnvironment());
        showToast("Background alerts turned off");
        return;
      }

      const result = await ensurePushSubscriptionWithResult({ requestPermission: true });
      const nextEnv = detectPushEnvironment();
      setPushEnv(nextEnv);
      if (!result.ok) {
        setPushFeedback({ tone: "err", text: result.reason });
        return;
      }

      const nextPrefs = { ...notificationPrefs, enabled: true };
      setNotificationPrefs(nextPrefs);
      await Promise.all([syncArmedAlarmsPush(nextPrefs.stopAlarms), syncActiveRoomPush(nextPrefs)]);
      setPushFeedback({ tone: "ok", text: "Background alerts active on this device." });
    } finally {
      setPushBusy(false);
    }
  };

  const handleToggleCategory = async (key: "stopAlarms" | "syncCritical" | "syncUpdates") => {
    const nextPrefs = { ...notificationPrefs, [key]: !notificationPrefs[key] };
    setNotificationPrefs(nextPrefs);
    if (!nextPrefs.enabled) return;
    if (key === "stopAlarms") {
      await syncArmedAlarmsPush(nextPrefs.stopAlarms);
    } else {
      await syncActiveRoomPush(nextPrefs);
    }
  };

  const handleSendTestPush = async () => {
    setPushBusy(true);
    setPushFeedback(null);
    try {
      const res = await sendTestPushNotification();
      setPushEnv(detectPushEnvironment());
      if (res.ok) {
        setPushFeedback({
          tone: "ok",
          text: "Test alert sent. Lock your screen or switch apps to verify.",
        });
      } else {
        setPushFeedback({ tone: "err", text: res.reason });
      }
    } finally {
      setPushBusy(false);
    }
  };

  const handleThemeChange = (val: string) => {
    const next = val as ThemeMode;
    const prefersLight = window.matchMedia("(prefers-color-scheme: light)").matches;
    const resolved = next === "system" ? (prefersLight ? "light" : "dark") : next;
    applyResolvedTheme(resolved);
    setThemeMode(next);
  };

  const handleSaveOfflineMap = (resume = true) => {
    void startOfflineMapDownload({ resume, expectedBytes: offlineSizeBytes });
  };

  const handleCancelOfflineSave = () => {
    void cancelOfflineMapDownload();
  };

  const handleRemoveOfflineMap = async () => {
    await removeOfflineMap();
    setOfflineStatus({ saved: false, bytes: null, backend: null });
    showToast("Offline map removed");
  };

  const handleCopyBackup = async () => {
    if (!backupCode) return;
    try {
      await navigator.clipboard.writeText(backupCode);
      showToast("Backup code copied");
    } catch {
      setShowExportCode(true);
      showToast("Select and copy the code below");
    }
  };

  const handlePreviewImport = () => {
    setImportError(null);
    const res = decodeSettingsBackup(importText, VALID_STATION_IDS);
    if (!res.ok) {
      setImportPreview(null);
      setImportError(res.error);
      return;
    }
    setImportPreview({ data: res.data, summary: res.summary });
  };

  const handleApplyImport = async () => {
    if (!importPreview) return;
    const { data } = importPreview;
    const { needsPushPermission } = applyImportedSettings(data);
    setImportPreview(null);
    setImportText("");
    setImportError(null);

    if (!SAMPLE_DATA_ONLY && !needsPushPermission && data.notificationPrefs.enabled) {
      await ensurePushSubscription({ requestPermission: false });
      await Promise.all([
        syncArmedAlarmsPush(data.notificationPrefs.stopAlarms),
        syncActiveRoomPush(data.notificationPrefs),
      ]);
    } else if (!data.notificationPrefs.enabled) {
      await syncArmedAlarmsPush(false);
      await syncActiveRoomPush({ enabled: false, syncCritical: false, syncUpdates: false });
    }

    if (needsPushPermission) {
      setPushFeedback({
        tone: "ok",
        text: "Imported alert categories. Turn on Background alerts above to authorize this device.",
      });
    }
    showToast("Settings imported");
  };

  const handleClearAppCache = async () => {
    if (clearingCache) return;
    setClearingCache(true);
    try {
      await clearAppCaches();
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    } finally {
      if (mountedRef.current) {
        setClearingCache(false);
      }
    }
  };

  const handleConfirmReset = async () => {
    setConfirmResetOpen(false);
    if (!SAMPLE_DATA_ONLY) {
      await syncArmedAlarmsPush(false);
      await syncActiveRoomPush({ enabled: false, syncCritical: false, syncUpdates: false });
      await unsubscribePushSubscription();
    }
    resetAllLocalData();
    setImportText("");
    setImportError(null);
    setImportPreview(null);
    setPushFeedback(null);
    setLogbookFeedback(null);
    setConfirmClearLogbookOpen(false);
    showToast("Local data cleared");
  };

  const masterChecked = !SAMPLE_DATA_ONLY && pushEnv === "supported" && notificationPrefs.enabled;
  const masterDescription = SAMPLE_DATA_ONLY
    ? "Unavailable while running on sample data."
    : pushEnv === "ios-install-required"
      ? "On iPhone or iPad, add Tidebound to your Home Screen (Share -> Add to Home Screen) first."
      : pushEnv === "denied"
        ? "Blocked in browser settings. Allow notifications for Tidebound to turn this on."
        : pushEnv === "unsupported"
          ? "Background web push is not supported in this browser."
          : masterChecked
            ? "Active on this device. Works with the screen locked."
            : "Off. Alerts only appear while Tidebound is open.";

  const masterDisabled = SAMPLE_DATA_ONLY || pushBusy || pushEnv !== "supported";
  const categoriesDisabled = !masterChecked;

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.header}>
        <h1 className="type-title">Settings</h1>
        <p className="type-small" style={{ color: "var(--text-2)" }}>
          Stored on this device only. No account or server profile.
        </p>
      </header>

      {/* 1. Notifications */}
      <section
        id="notifications"
        className={styles.section}
        aria-labelledby="settings-notif-heading"
      >
        <h2 id="settings-notif-heading" className={`type-subheading ${styles.sectionTitle}`}>
          Notifications
        </h2>

        <SwitchRow
          id={masterId}
          label="Background alerts"
          description={masterDescription}
          checked={masterChecked}
          disabled={masterDisabled}
          onToggle={() => void handleToggleMasterNotifications()}
        />

        <div
          className={`${styles.categoryList} ${categoriesDisabled ? styles.categoryDisabled : ""}`}
        >
          <SwitchRow
            id={stopAlarmCatId}
            label="Stop alarms"
            description="Arrival alerts (1/2/5 min before your stop), 3+ min delay shifts, skipped stops, and canceled trains."
            checked={notificationPrefs.stopAlarms}
            disabled={categoriesDisabled}
            onToggle={() => void handleToggleCategory("stopAlarms")}
          />
          <SwitchRow
            id={syncCritCatId}
            label="Train Sync — Critical & boarding"
            description="Broken plans, missed or canceled trains, no remaining service, 10-min boarding reminders, and host nudges."
            checked={notificationPrefs.syncCritical}
            disabled={categoriesDisabled}
            onToggle={() => void handleToggleCategory("syncCritical")}
          />
          <SwitchRow
            id={syncUpdCatId}
            label="Train Sync — Room updates"
            description="Riders joining or leaving, destination suggestions, room settings changes, and routine replans."
            checked={notificationPrefs.syncUpdates}
            disabled={categoriesDisabled}
            onToggle={() => void handleToggleCategory("syncUpdates")}
          />
        </div>

        {!SAMPLE_DATA_ONLY && masterChecked && (
          <div className={styles.actionsRow}>
            <Button
              variant="secondary"
              onClick={() => void handleSendTestPush()}
              disabled={pushBusy}
            >
              {pushBusy ? "Sending..." : "Send test alert"}
            </Button>
          </div>
        )}

        {pushFeedback && (
          <p
            className="type-small"
            role={pushFeedback.tone === "err" ? "alert" : "status"}
            style={{
              color: pushFeedback.tone === "err" ? "var(--signal-critical)" : "var(--text-1)",
            }}
          >
            {pushFeedback.text}
          </p>
        )}
      </section>

      {/* 2. Appearance & defaults */}
      <section className={styles.section} aria-labelledby="settings-defaults-heading">
        <h2 id="settings-defaults-heading" className={`type-subheading ${styles.sectionTitle}`}>
          Appearance &amp; defaults
        </h2>

        <div className={styles.rowStack}>
          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
            Theme
          </span>
          <div className={styles.controlWrap}>
            <SegmentedControl
              ariaLabel="Theme mode"
              options={THEME_OPTIONS}
              value={themeMode}
              onChange={handleThemeChange}
            />
          </div>
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.rowStack}>
          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
            Default fare
          </span>
          <div className={styles.controlWrap}>
            <SegmentedControl
              ariaLabel="Default fare category"
              options={FARE_OPTIONS}
              value={fareCategory}
              onChange={(val) => setFareCategory(val as FareCategoryKey)}
            />
          </div>
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.rowStack}>
          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
            Default stop alarm lead time
          </span>
          <div className={styles.controlWrap}>
            <SegmentedControl
              ariaLabel="Default stop alarm lead time"
              options={LEAD_OPTIONS}
              value={String(defaultAlarmLeadMin) as "1" | "2" | "5"}
              onChange={(val) => setDefaultAlarmLeadMin(Number(val) as AlarmLeadMinutes)}
            />
          </div>
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <SwitchRow
          id={homeGuideId}
          label='Show "What Tidebound does" on Home'
          description="Display the interactive feature overview card on the main dashboard."
          checked={showHomeFeatures}
          onToggle={() => setShowHomeFeatures(!showHomeFeatures)}
        />
      </section>

      {/* 3. Offline & saved data */}
      <section id="data" className={styles.section} aria-labelledby="settings-offline-heading">
        <h2 id="settings-offline-heading" className={`type-subheading ${styles.sectionTitle}`}>
          Offline &amp; saved data
        </h2>

        <div className={styles.rowStack}>
          {(() => {
            const isDownloading = downloadState.phase === "downloading";
            const isSaving = downloadState.phase === "saving";
            const isPaused = downloadState.phase === "paused";
            const isActiveTransfer = isDownloading || isSaving;
            const totalMb = formatMb(downloadState.totalBytes || offlineSizeBytes);
            const loadedMb = formatMb(downloadState.loadedBytes);
            const showBar = isActiveTransfer || isPaused;

            return (
              <>
                <div className={styles.row}>
                  <div className={styles.rowCopy}>
                    <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                      Offline street map
                    </span>
                    <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                      {isDownloading
                        ? downloadState.mode === "background-fetch"
                          ? `Downloading in background... ${downloadState.pct}% (${loadedMb} / ${totalMb})`
                          : `Saving map tiles... ${downloadState.pct}% (${loadedMb} / ${totalMb})`
                        : isSaving
                          ? "Verifying and saving map..."
                          : isPaused
                            ? `Download paused at ${downloadState.pct}% (${loadedMb} / ${totalMb})`
                            : offlineStatus.saved
                              ? `Saved (${formatMb(offlineStatus.bytes ?? offlineSizeBytes)})`
                              : `Not saved (${formatMb(offlineSizeBytes)} download)`}
                    </span>
                  </div>
                  {isActiveTransfer ? (
                    <Button variant="quiet" onClick={handleCancelOfflineSave}>
                      Cancel
                    </Button>
                  ) : isPaused ? (
                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      <Button variant="secondary" onClick={() => handleSaveOfflineMap(true)}>
                        Resume
                      </Button>
                      <Button variant="quiet" onClick={handleCancelOfflineSave}>
                        Cancel
                      </Button>
                    </div>
                  ) : offlineStatus.saved ? (
                    <Button variant="quiet" onClick={() => void handleRemoveOfflineMap()}>
                      Remove
                    </Button>
                  ) : (
                    <Button variant="secondary" onClick={() => handleSaveOfflineMap(true)}>
                      {downloadState.phase === "error" ? "Retry" : "Save map"}
                    </Button>
                  )}
                </div>

                {showBar && (
                  <div
                    className={styles.progressTrack}
                    role="progressbar"
                    aria-valuenow={downloadState.pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className={styles.progressFill}
                      style={{ width: `${downloadState.pct}%` }}
                    />
                  </div>
                )}

                {isDownloading && (
                  <p className="type-small" style={{ color: "var(--text-3)" }}>
                    {downloadState.mode === "background-fetch"
                      ? "Continues downloading even if you switch pages, lock your phone, or close Tidebound."
                      : "Continues downloading if you leave this page; progress resumes automatically after brief drops."}
                  </p>
                )}

                {iosSafariHint && (
                  <p className="type-small" style={{ color: "var(--text-3)" }}>
                    Safari may clear cached map files after 7 days without a visit. Add Tidebound to
                    your Home Screen to keep them.
                  </p>
                )}
                {downloadState.error && (
                  <p
                    className="type-small"
                    role="alert"
                    style={{ color: "var(--signal-critical)" }}
                  >
                    {downloadState.error}
                  </p>
                )}
              </>
            );
          })()}
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.row}>
          <div className={styles.rowCopy}>
            <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
              Saved stations
            </span>
            <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
              {savedStations.length} pinned on this device
            </span>
          </div>
          <Button variant="quiet" onClick={() => setSavedStationsSheetOpen(true)}>
            Manage
          </Button>
        </div>

        <div className={styles.actionsRow}>
          <Button
            variant="secondary"
            disabled={recentStations.length === 0}
            onClick={() => {
              clearRecentStations();
              showToast("Recent stations cleared");
            }}
          >
            Clear recent stations ({recentStations.length})
          </Button>
          <Button
            variant="secondary"
            disabled={dismissedAlerts.length === 0}
            onClick={() => {
              clearDismissedAlerts();
              showToast("Dismissed advisories restored");
            }}
          >
            Restore advisories ({dismissedAlerts.length})
          </Button>
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.rowStack}>
          <div className={styles.rowCopy}>
            <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
              Ride logbook
            </span>
            <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
              {logbookStats.rideCount} {logbookStats.rideCount === 1 ? "ride" : "rides"} ·{" "}
              {logbookStats.visitedCount} of {logbookStats.totalStations} stations
            </span>
          </div>
          <input
            ref={logbookFileInputRef}
            type="file"
            accept="application/json,.json"
            aria-label="Import ride logbook JSON"
            style={{ display: "none" }}
            onChange={(e) => void handleImportLogbookFile(e.target.files?.[0] ?? null)}
          />
          <div className={styles.actionsRow}>
            <Button
              variant="secondary"
              disabled={logbookEntries.length === 0}
              onClick={handleExportLogbookJson}
            >
              Export JSON
            </Button>
            <Button
              variant="secondary"
              onClick={() => logbookFileInputRef.current?.click()}
            >
              Import JSON
            </Button>
            {confirmClearLogbookOpen ? (
              <>
                <Button variant="primary" onClick={handleConfirmClearLogbook}>
                  Confirm clear
                </Button>
                <Button variant="quiet" onClick={() => setConfirmClearLogbookOpen(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                variant="quiet"
                disabled={logbookEntries.length === 0}
                onClick={() => setConfirmClearLogbookOpen(true)}
              >
                Clear logbook
              </Button>
            )}
          </div>
          {logbookFeedback && (
            <p
              className="type-small"
              role={logbookFeedback.tone === "err" ? "alert" : "status"}
              style={{
                color: logbookFeedback.tone === "err" ? "var(--signal-critical)" : "var(--text-1)",
              }}
            >
              {logbookFeedback.text}
            </p>
          )}
        </div>
      </section>

      {/* 4. Export / import (Base64) & reset */}
      <section className={styles.section} aria-labelledby="settings-transfer-heading">
        <h2 id="settings-transfer-heading" className={`type-subheading ${styles.sectionTitle}`}>
          Transfer &amp; reset
        </h2>

        <div className={styles.rowStack}>
          <div className={styles.rowCopy}>
            <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
              Export backup code
            </span>
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              Copies your saved stations, theme, fare, and alert preferences as a Base64 code.
              Active sync tokens and live alarms are excluded.
            </p>
          </div>
          <div className={styles.actionsRow}>
            <Button
              variant="secondary"
              disabled={!hydrated}
              onClick={() => void handleCopyBackup()}
            >
              Copy backup code
            </Button>
            <Button variant="quiet" onClick={() => setShowExportCode((v) => !v)}>
              {showExportCode ? "Hide code" : "Show code"}
            </Button>
          </div>
          {showExportCode && (
            <textarea
              id={exportFieldId}
              readOnly
              rows={3}
              aria-label="Encoded settings backup"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={backupCode}
              onFocus={(e) => e.currentTarget.select()}
              className={styles.codeBox}
            />
          )}
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.rowStack}>
          <label
            htmlFor={importFieldId}
            className="type-small-strong"
            style={{ color: "var(--text-1)" }}
          >
            Import backup code
          </label>
          <textarea
            id={importFieldId}
            rows={3}
            placeholder="Paste a TB1:... backup code"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={importText}
            onChange={(e) => {
              setImportText(e.target.value);
              setImportError(null);
              setImportPreview(null);
            }}
            className={styles.importInput}
          />
          <div className={styles.actionsRow}>
            <Button variant="secondary" disabled={!importText.trim()} onClick={handlePreviewImport}>
              Preview import
            </Button>
          </div>
          {importError && (
            <p className="type-small" role="alert" style={{ color: "var(--signal-critical)" }}>
              {importError}
            </p>
          )}
          {importPreview && (
            <div className={styles.importPreview}>
              <span className="type-small" style={{ color: "var(--text-1)" }}>
                Ready: {importPreview.summary}
              </span>
              <div className={styles.actionsRow}>
                <Button variant="primary" onClick={() => void handleApplyImport()}>
                  Apply import
                </Button>
                <Button variant="quiet" onClick={() => setImportPreview(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.row}>
          <div className={styles.rowCopy}>
            <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
              Clear app cache
            </span>
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              Clear cached pages and styles and reload. Keeps saved stations, offline map, alarms,
              and settings.
            </p>
          </div>
          <Button
            variant="secondary"
            disabled={clearingCache}
            onClick={() => void handleClearAppCache()}
          >
            {clearingCache ? "Clearing..." : "Clear cache"}
          </Button>
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.row}>
          <div className={styles.rowCopy}>
            <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
              Reset local data
            </span>
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              Clear saved stations, alarms, active trip, ride logbook, active sync links, and alert
              settings on this device.
            </p>
          </div>
          {confirmResetOpen ? (
            <div className={styles.actionsRow}>
              <Button variant="primary" onClick={() => void handleConfirmReset()}>
                Confirm reset
              </Button>
              <Button variant="quiet" onClick={() => setConfirmResetOpen(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button variant="quiet" onClick={() => setConfirmResetOpen(true)}>
              Reset
            </Button>
          )}
        </div>
      </section>

      <SavedStationsSheet
        open={savedStationsSheetOpen}
        onClose={() => setSavedStationsSheetOpen(false)}
        defaultEditMode
      />
    </div>
  );
}
