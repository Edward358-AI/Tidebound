"use client";

import type { StationId } from "@tidebound/bart-data";
import { toServiceClock, type FareCategoryKey } from "@tidebound/bart-math";
import {
  DISCLAIMER_VERSION,
  STORAGE_KEYS,
  type ResolvedTheme,
  type ThemeMode,
} from "@tidebound/bart-ui";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { getStationName } from "./bart-static";
import { readShowHomeFeatures, writeShowHomeFeatures } from "./home-dashboard";
import { clearPageState, subscribeSpaStateReset } from "./page-state";
import { detectPushEnvironment, getExistingPushEndpoint } from "./push";
import { serverNowMs } from "./server-clock";
import {
  DEFAULT_NOTIFICATION_PREFS,
  parseAlarmLeadMinutes,
  parseNotificationPrefs,
  type AlarmLeadMinutes,
  type ExportedSettingsData,
  type NotificationPrefs,
} from "./settings-transfer";
import {
  clearActiveSyncStorage,
  readActiveSync,
  writeActiveSync,
  type ActiveSyncRecord,
} from "./sync-storage";
import type { StopAlarm } from "./types";

export interface ToastMessage {
  id: number;
  text: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface PreferencesContextValue {
  hydrated: boolean;
  themeMode: ThemeMode;
  resolvedTheme: ResolvedTheme;
  setThemeMode: (mode: ThemeMode) => void;
  disclaimerAccepted: boolean;
  disclaimerOpen: boolean;
  disclaimerFirstVisit: boolean;
  acceptDisclaimer: () => void;
  openDisclaimerModal: () => void;
  closeDisclaimerModal: () => void;
  savedStations: StationId[];
  isStationSaved: (id: StationId) => boolean;
  toggleSavedStation: (id: StationId) => void;
  addSavedStation: (id: StationId) => void;
  removeSavedStation: (id: StationId, withUndo?: boolean) => void;
  reorderSavedStations: (fromIdx: number, toIdx: number) => void;
  recentStations: StationId[];
  recordRecentStation: (id: StationId) => void;
  clearRecentStations: () => void;
  dismissedAlerts: string[];
  dismissAlert: (alertId: string) => void;
  clearDismissedAlerts: () => void;
  fareCategory: FareCategoryKey;
  setFareCategory: (cat: FareCategoryKey) => void;
  defaultAlarmLeadMin: AlarmLeadMinutes;
  setDefaultAlarmLeadMin: (lead: AlarmLeadMinutes) => void;
  showHomeFeatures: boolean;
  setShowHomeFeatures: (show: boolean) => void;
  notificationPrefs: NotificationPrefs;
  setNotificationPrefs: (
    next: NotificationPrefs | ((prev: NotificationPrefs) => NotificationPrefs),
  ) => void;
  applyImportedSettings: (data: ExportedSettingsData) => { needsPushPermission: boolean };
  resetAllLocalData: () => void;
  stopAlarms: StopAlarm[];
  armStopAlarm: (
    alarm: Omit<StopAlarm, "id" | "createdAtMs" | "state">,
    opts?: { silent?: boolean },
  ) => void;
  updateStopAlarm: (tripId: string, updater: (alarm: StopAlarm) => StopAlarm) => void;
  cancelStopAlarm: (tripId: string, opts?: { silent?: boolean }) => void;
  activeSync: ActiveSyncRecord | null;
  setActiveSync: (code: string, expiresAtMs: number) => void;
  clearActiveSync: (code?: string) => void;
  toast: ToastMessage | null;
  showToast: (
    text: string,
    opts?: { durationMs?: number; actionLabel?: string; onAction?: () => void },
  ) => void;
  dismissToast: () => void;
}

const DEFAULT_SAVED_STATIONS: StationId[] = [];
const MAX_SAVED_STATIONS = 10;
const MAX_RECENT_STATIONS = 5;

const PreferencesContext = createContext<PreferencesContextValue | null>(null);
const ClockContext = createContext<{ elapsedTickSec: number; nowMs: number }>({
  elapsedTickSec: 0,
  nowMs: 0,
});

function ClockProvider({ children }: { children: ReactNode }) {
  const [clock, setClock] = useState<{ elapsedTickSec: number; nowMs: number }>({
    elapsedTickSec: 0,
    nowMs: 0,
  });

  // Shared 1-second ticker for departure countdowns and stop-alarm monitoring (DESIGN.md §10.6, §13).
  useEffect(() => {
    setClock((prev) => ({ ...prev, nowMs: Date.now() }));
    const timer = window.setInterval(() => {
      setClock((prev) => ({
        elapsedTickSec: (prev.elapsedTickSec + 1) % 60,
        nowMs: Date.now(),
      }));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  return <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>;
}

export function useElapsedTickSec(): number {
  return useContext(ClockContext).elapsedTickSec;
}

/** "Now" on the server's clock (see server-clock.ts), ticking every second; 0 before mount. */
export function useClockNowMs(): number {
  const { nowMs } = useContext(ClockContext);
  return nowMs > 0 ? serverNowMs(nowMs) : 0;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = readStorage(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors in private browsing.
  }
}

/** Writes the theme to the page. The theme toggle calls it directly inside a view transition. */
export function applyResolvedTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", theme === "light" ? "#FFFFFF" : "#000000");
}
export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [hydrated, setHydrated] = useState(false);
  const [themeMode, setThemeModeState] = useState<ThemeMode>("dark");
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>("dark");
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(true);
  const [disclaimerModalOpen, setDisclaimerModalOpen] = useState(false);
  const [disclaimerFirstVisit, setDisclaimerFirstVisit] = useState(false);

  const [savedStations, setSavedStations] = useState<StationId[]>(DEFAULT_SAVED_STATIONS);
  const [recentStations, setRecentStations] = useState<StationId[]>([]);
  const [dismissedAlerts, setDismissedAlerts] = useState<string[]>([]);
  const [fareCategory, setFareCategoryState] = useState<FareCategoryKey>("clipper");
  const [defaultAlarmLeadMin, setDefaultAlarmLeadMinState] = useState<AlarmLeadMinutes>(2);
  const [showHomeFeatures, setShowHomeFeaturesState] = useState(true);
  const [notificationPrefs, setNotificationPrefsState] = useState<NotificationPrefs>(
    DEFAULT_NOTIFICATION_PREFS,
  );
  const notifPrefsDirtyRef = useRef(false);
  const [stopAlarms, setStopAlarms] = useState<StopAlarm[]>([]);
  const [activeSync, setActiveSyncState] = useState<ActiveSyncRecord | null>(null);

  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Hydrate persisted client preferences once on mount.
  useEffect(() => {
    const storedTheme = readStorage(STORAGE_KEYS.theme) as ThemeMode | null;
    if (storedTheme === "dark" || storedTheme === "light" || storedTheme === "system") {
      setThemeModeState(storedTheme);
    }

    const acceptedVer = readStorage(STORAGE_KEYS.disclaimer);
    if (acceptedVer !== DISCLAIMER_VERSION) {
      setDisclaimerAccepted(false);
      setDisclaimerFirstVisit(true);
      setDisclaimerModalOpen(true);
    } else {
      setDisclaimerAccepted(true);
      setDisclaimerFirstVisit(false);
    }

    const storedSavedRaw = readStorage(STORAGE_KEYS.savedStations);
    if (storedSavedRaw !== null) {
      setSavedStations(readJson<StationId[]>(STORAGE_KEYS.savedStations, []));
    }

    setRecentStations(readJson<StationId[]>(STORAGE_KEYS.recentStations, []));
    setDismissedAlerts(readJson<string[]>(STORAGE_KEYS.dismissedAlerts, []));

    const storedFare = readStorage(STORAGE_KEYS.fareCategory) as FareCategoryKey | null;
    if (
      storedFare === "clipper" ||
      storedFare === "youth" ||
      storedFare === "senior" ||
      storedFare === "start"
    ) {
      setFareCategoryState(storedFare);
    }

    setDefaultAlarmLeadMinState(
      parseAlarmLeadMinutes(readStorage(STORAGE_KEYS.defaultAlarmLeadMin)),
    );
    setShowHomeFeaturesState(readShowHomeFeatures());

    const storedNotifRaw = readStorage(STORAGE_KEYS.notificationPrefs);
    if (storedNotifRaw !== null) {
      setNotificationPrefsState(
        parseNotificationPrefs(readJson<unknown>(STORAGE_KEYS.notificationPrefs, null)),
      );
    } else if (
      detectPushEnvironment() === "supported" &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      void getExistingPushEndpoint().then((ep) => {
        if (!ep || notifPrefsDirtyRef.current) return;
        setNotificationPrefsState((cur) => {
          const next = { ...cur, enabled: true };
          writeJson(STORAGE_KEYS.notificationPrefs, next);
          return next;
        });
      });
    }

    setStopAlarms(readJson<StopAlarm[]>(STORAGE_KEYS.stopAlarms, []));
    setActiveSyncState(readActiveSync(serverNowMs()));
    setHydrated(true);
  }, []);

  // Keep standalone iOS PWA background-resume monitor alive across all routes.
  useEffect(() => subscribeSpaStateReset(() => {}), []);

  // Sync theme attribute, color-scheme, and meta theme-color.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const nextResolved: ResolvedTheme =
        themeMode === "system" ? (mq.matches ? "light" : "dark") : themeMode;
      setResolvedTheme(nextResolved);
      applyResolvedTheme(nextResolved);
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeMode]);

  const showToast = useCallback(
    (text: string, opts?: { durationMs?: number; actionLabel?: string; onAction?: () => void }) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      const id = Date.now();
      setToast({
        id,
        text,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
      });
      const duration = opts?.durationMs ?? 3000;
      toastTimerRef.current = window.setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, duration);
    },
    [],
  );

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast(null);
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
    try {
      window.localStorage.setItem(STORAGE_KEYS.theme, mode);
    } catch {
      // Ignore
    }
  }, []);

  const acceptDisclaimer = useCallback(() => {
    setDisclaimerAccepted(true);
    setDisclaimerFirstVisit(false);
    setDisclaimerModalOpen(false);
    try {
      window.localStorage.setItem(STORAGE_KEYS.disclaimer, DISCLAIMER_VERSION);
    } catch {
      // Ignore
    }
  }, []);

  const openDisclaimerModal = useCallback(() => {
    setDisclaimerModalOpen(true);
  }, []);

  const closeDisclaimerModal = useCallback(() => {
    if (!disclaimerFirstVisit) {
      setDisclaimerModalOpen(false);
    }
  }, [disclaimerFirstVisit]);

  const isStationSaved = useCallback(
    (id: StationId) => savedStations.includes(id),
    [savedStations],
  );

  const addSavedStation = useCallback(
    (id: StationId) => {
      setSavedStations((prev) => {
        if (prev.includes(id)) return prev;
        if (prev.length >= MAX_SAVED_STATIONS) {
          showToast("Maximum 10 saved stations.");
          return prev;
        }
        const next = [...prev, id];
        writeJson(STORAGE_KEYS.savedStations, next);
        showToast("Saved");
        return next;
      });
    },
    [showToast],
  );

  const removeSavedStation = useCallback(
    (id: StationId, withUndo = true) => {
      setSavedStations((prev) => {
        const idx = prev.indexOf(id);
        if (idx === -1) return prev;
        const next = prev.filter((item) => item !== id);
        writeJson(STORAGE_KEYS.savedStations, next);

        if (withUndo) {
          const stationName = getStationName(id);
          showToast(`Removed ${stationName}`, {
            durationMs: 5000,
            actionLabel: "Undo",
            onAction: () => {
              setSavedStations((cur) => {
                if (cur.includes(id)) return cur;
                const restored = [...cur];
                restored.splice(Math.min(idx, restored.length), 0, id);
                const capped = restored.slice(0, MAX_SAVED_STATIONS);
                writeJson(STORAGE_KEYS.savedStations, capped);
                return capped;
              });
              dismissToast();
            },
          });
        }
        return next;
      });
    },
    [dismissToast, showToast],
  );

  const toggleSavedStation = useCallback(
    (id: StationId) => {
      if (savedStations.includes(id)) {
        removeSavedStation(id, true);
      } else {
        addSavedStation(id);
      }
    },
    [addSavedStation, removeSavedStation, savedStations],
  );

  const reorderSavedStations = useCallback((fromIdx: number, toIdx: number) => {
    setSavedStations((prev) => {
      if (
        fromIdx < 0 ||
        toIdx < 0 ||
        fromIdx >= prev.length ||
        toIdx >= prev.length ||
        fromIdx === toIdx
      ) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (!moved) return prev;
      next.splice(toIdx, 0, moved);
      writeJson(STORAGE_KEYS.savedStations, next);
      return next;
    });
  }, []);

  const recordRecentStation = useCallback((id: StationId) => {
    setRecentStations((prev) => {
      const next = [id, ...prev.filter((item) => item !== id)].slice(0, MAX_RECENT_STATIONS);
      writeJson(STORAGE_KEYS.recentStations, next);
      return next;
    });
  }, []);

  const clearRecentStations = useCallback(() => {
    setRecentStations([]);
    try {
      window.localStorage.removeItem(STORAGE_KEYS.recentStations);
    } catch {
      // Ignore
    }
  }, []);

  const dismissAlert = useCallback((alertId: string) => {
    setDismissedAlerts((prev) => {
      if (prev.includes(alertId)) return prev;
      const next = [...prev, alertId];
      writeJson(STORAGE_KEYS.dismissedAlerts, next);
      return next;
    });
  }, []);

  const clearDismissedAlerts = useCallback(() => {
    setDismissedAlerts([]);
    try {
      window.localStorage.removeItem(STORAGE_KEYS.dismissedAlerts);
    } catch {
      // Ignore
    }
  }, []);

  const setFareCategory = useCallback((cat: FareCategoryKey) => {
    setFareCategoryState(cat);
    try {
      window.localStorage.setItem(STORAGE_KEYS.fareCategory, cat);
    } catch {
      // Ignore
    }
  }, []);

  const setDefaultAlarmLeadMin = useCallback((lead: AlarmLeadMinutes) => {
    setDefaultAlarmLeadMinState(lead);
    try {
      window.localStorage.setItem(STORAGE_KEYS.defaultAlarmLeadMin, String(lead));
    } catch {
      // Ignore
    }
  }, []);

  const setShowHomeFeatures = useCallback((show: boolean) => {
    setShowHomeFeaturesState(show);
    writeShowHomeFeatures(show);
  }, []);

  const setNotificationPrefs = useCallback(
    (next: NotificationPrefs | ((prev: NotificationPrefs) => NotificationPrefs)) => {
      notifPrefsDirtyRef.current = true;
      setNotificationPrefsState((prev) => {
        const resolved = parseNotificationPrefs(typeof next === "function" ? next(prev) : next);
        writeJson(STORAGE_KEYS.notificationPrefs, resolved);
        return resolved;
      });
    },
    [],
  );

  const applyImportedSettings = useCallback(
    (data: ExportedSettingsData): { needsPushPermission: boolean } => {
      notifPrefsDirtyRef.current = true;
      const canEnablePush =
        detectPushEnvironment() === "supported" &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted";
      const needsPushPermission = data.notificationPrefs.enabled && !canEnablePush;
      const effectiveNotifPrefs: NotificationPrefs = {
        ...data.notificationPrefs,
        enabled: needsPushPermission ? false : data.notificationPrefs.enabled,
      };

      setThemeModeState(data.theme);
      setSavedStations(data.savedStations);
      setRecentStations(data.recentStations);
      setDismissedAlerts(data.dismissedAlerts);
      setFareCategoryState(data.fareCategory);
      setDefaultAlarmLeadMinState(data.defaultAlarmLeadMin);
      setShowHomeFeaturesState(data.showHomeFeatures);
      setNotificationPrefsState(effectiveNotifPrefs);

      try {
        window.localStorage.setItem(STORAGE_KEYS.theme, data.theme);
        window.localStorage.setItem(STORAGE_KEYS.fareCategory, data.fareCategory);
        window.localStorage.setItem(
          STORAGE_KEYS.defaultAlarmLeadMin,
          String(data.defaultAlarmLeadMin),
        );
      } catch {
        // Ignore
      }
      writeShowHomeFeatures(data.showHomeFeatures);
      writeJson(STORAGE_KEYS.savedStations, data.savedStations);
      writeJson(STORAGE_KEYS.recentStations, data.recentStations);
      writeJson(STORAGE_KEYS.dismissedAlerts, data.dismissedAlerts);
      writeJson(STORAGE_KEYS.notificationPrefs, effectiveNotifPrefs);

      const prefersLight = window.matchMedia("(prefers-color-scheme: light)").matches;
      const nextResolved: ResolvedTheme =
        data.theme === "system" ? (prefersLight ? "light" : "dark") : data.theme;
      setResolvedTheme(nextResolved);
      applyResolvedTheme(nextResolved);

      return { needsPushPermission };
    },
    [],
  );

  const resetAllLocalData = useCallback(() => {
    notifPrefsDirtyRef.current = true;
    try {
      for (const key of Object.values(STORAGE_KEYS)) {
        window.localStorage.removeItem(key);
      }
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith("tidebound.")) {
          window.localStorage.removeItem(k);
        }
      }
    } catch {
      // Ignore
    }

    clearPageState();

    setThemeModeState("dark");
    setResolvedTheme("dark");
    applyResolvedTheme("dark");
    setSavedStations(DEFAULT_SAVED_STATIONS);
    setRecentStations([]);
    setDismissedAlerts([]);
    setFareCategoryState("clipper");
    setDefaultAlarmLeadMinState(2);
    setShowHomeFeaturesState(true);
    setNotificationPrefsState({ ...DEFAULT_NOTIFICATION_PREFS });
    setStopAlarms([]);
    setActiveSyncState(null);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("tidebound:reset-local-data"));
    }
  }, []);

  const armStopAlarm = useCallback(
    (
      alarmInput: Omit<StopAlarm, "id" | "createdAtMs" | "state">,
      opts?: { silent?: boolean },
    ) => {
      setStopAlarms((prev) => {
        const filtered = prev.filter((a) => a.tripId !== alarmInput.tripId);
        const now = serverNowMs();
        const created: StopAlarm = {
          ...alarmInput,
          serviceDate: alarmInput.serviceDate ?? toServiceClock(new Date(now)).serviceDate,
          id: `alarm-${alarmInput.tripId}-${Date.now()}`,
          createdAtMs: now,
          state: "ARMED",
        };
        const next = [created, ...filtered];
        writeJson(STORAGE_KEYS.stopAlarms, next);
        return next;
      });
      if (!opts?.silent) {
        showToast("Alarm set");
      }
    },
    [showToast],
  );

  const updateStopAlarm = useCallback(
    (tripId: string, updater: (alarm: StopAlarm) => StopAlarm) => {
      setStopAlarms((prev) => {
        let changed = false;
        const next = prev.map((a) => {
          if (a.tripId !== tripId) return a;
          const updated = updater(a);
          if (updated !== a) changed = true;
          return updated;
        });
        if (!changed) return prev;
        writeJson(STORAGE_KEYS.stopAlarms, next);
        return next;
      });
    },
    [],
  );

  const cancelStopAlarm = useCallback(
    (tripId: string, opts?: { silent?: boolean }) => {
      setStopAlarms((prev) => {
        const next = prev.filter((a) => a.tripId !== tripId);
        writeJson(STORAGE_KEYS.stopAlarms, next);
        return next;
      });
      if (!opts?.silent) {
        showToast("Alarm canceled");
      }
    },
    [showToast],
  );

  const setActiveSync = useCallback((code: string, expiresAtMs: number) => {
    const saved = writeActiveSync(code, expiresAtMs);
    setActiveSyncState(saved);
  }, []);

  const clearActiveSync = useCallback((code?: string) => {
    clearActiveSyncStorage(code);
    setActiveSyncState((prev) => {
      if (!prev) return null;
      if (code === undefined || prev.code === code.trim().toUpperCase()) {
        return null;
      }
      return prev;
    });
  }, []);

  const value = useMemo<PreferencesContextValue>(
    () => ({
      hydrated,
      themeMode,
      resolvedTheme,
      setThemeMode,
      disclaimerAccepted,
      disclaimerOpen: disclaimerModalOpen,
      disclaimerFirstVisit,
      acceptDisclaimer,
      openDisclaimerModal,
      closeDisclaimerModal,
      savedStations,
      isStationSaved,
      toggleSavedStation,
      addSavedStation,
      removeSavedStation,
      reorderSavedStations,
      recentStations,
      recordRecentStation,
      clearRecentStations,
      dismissedAlerts,
      dismissAlert,
      clearDismissedAlerts,
      fareCategory,
      setFareCategory,
      defaultAlarmLeadMin,
      setDefaultAlarmLeadMin,
      showHomeFeatures,
      setShowHomeFeatures,
      notificationPrefs,
      setNotificationPrefs,
      applyImportedSettings,
      resetAllLocalData,
      stopAlarms,
      armStopAlarm,
      updateStopAlarm,
      cancelStopAlarm,
      activeSync,
      setActiveSync,
      clearActiveSync,
      toast,
      showToast,
      dismissToast,
    }),
    [
      acceptDisclaimer,
      activeSync,
      addSavedStation,
      applyImportedSettings,
      armStopAlarm,
      cancelStopAlarm,
      clearActiveSync,
      clearDismissedAlerts,
      clearRecentStations,
      closeDisclaimerModal,
      defaultAlarmLeadMin,
      disclaimerAccepted,
      disclaimerFirstVisit,
      disclaimerModalOpen,
      dismissAlert,
      dismissToast,
      dismissedAlerts,
      fareCategory,
      hydrated,
      isStationSaved,
      notificationPrefs,
      openDisclaimerModal,
      recentStations,
      recordRecentStation,
      removeSavedStation,
      reorderSavedStations,
      resetAllLocalData,
      resolvedTheme,
      savedStations,
      setActiveSync,
      setDefaultAlarmLeadMin,
      setFareCategory,
      setNotificationPrefs,
      setShowHomeFeatures,
      setThemeMode,
      showHomeFeatures,
      showToast,
      stopAlarms,
      themeMode,
      toast,
      updateStopAlarm,
    ],
  );

  return (
    <PreferencesContext.Provider value={value}>
      <ClockProvider>{children}</ClockProvider>
    </PreferencesContext.Provider>
  );
}

export function usePreferences(): PreferencesContextValue {
  const ctx = useContext(PreferencesContext);
  if (!ctx) {
    throw new Error("usePreferences must be used within PreferencesProvider");
  }
  return ctx;
}

/** Active Train Sync if hydrated and not yet expired on the server clock. */
export function useActiveSync(): ActiveSyncRecord | null {
  const { hydrated, activeSync } = usePreferences();
  const nowMs = useClockNowMs();
  if (!hydrated || !activeSync) return null;
  if (nowMs > 0 && activeSync.expiresAtMs <= nowMs) return null;
  return activeSync;
}
