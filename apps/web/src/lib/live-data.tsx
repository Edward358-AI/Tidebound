"use client";

import type { StationId } from "@tidebound/bart-data";
import type { Disruption } from "@tidebound/bart-math";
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

import {
  ApiError,
  fetchAlerts,
  fetchDepartures,
  fetchOverlay,
  fetchTrainDetail,
  fetchTrains,
  isOfflineError,
} from "./api";
import { shouldAcceptSnapshot } from "./format";
import { loadOfflineEngine } from "./offline-loader";
import {
  readStoredAlerts,
  readStoredOverlay,
  resolveOfflineOverlay,
  writeStoredAlerts,
  writeStoredOverlay,
  type StoredOverlayRecord,
} from "./offline-store";
import { normalizeSocketTrain, subscribeTrain } from "./realtime";
import { SAMPLE_DATA_ONLY } from "./sample-mode";
import { noteServerTime, serverNowMs } from "./server-clock";
import type {
  EnrichedDeparture,
  LineHealth,
  PlannedAdvisory,
  ServiceAlert,
  SnapshotMeta,
  TrackedTrain,
} from "./types";

interface LiveDataContextValue {
  alerts: readonly ServiceAlert[];
  planned: readonly PlannedAdvisory[];
  lineHealth: readonly LineHealth[];
  alertsUpdatedAtMs: number | null;
  snapshot: SnapshotMeta;
  offline: boolean;
  storedOverlay: StoredOverlayRecord | null;
  reportSnapshot: (meta: SnapshotMeta, source?: "live" | "alerts") => void;
  setOffline: (offline: boolean) => void;
}

const INITIAL_LIVE_SNAPSHOT: SnapshotMeta = {
  version: 0,
  updatedAtMs: null,
  ageMs: null,
  stale: false,
};

const OFFLINE_RETRY_MS = 10_000;
const SLOW_POLL_MS = 60_000;
const SLOW_FEED_INITIAL_DEFER_MS = 600;
const OFFLINE_WARM_DELAY_MS = 4_000;

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function shouldWarmOfflineEngine(): boolean {
  if (typeof navigator === "undefined") return true;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  return conn.effectiveType !== "slow-2g" && conn.effectiveType !== "2g";
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function isNavigatorOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

const LiveDataContext = createContext<LiveDataContextValue | null>(null);

export function LiveDataProvider({ children }: { children: ReactNode }) {
  const [alerts, setAlerts] = useState<readonly ServiceAlert[]>([]);
  const [planned, setPlanned] = useState<readonly PlannedAdvisory[]>([]);
  const [lineHealth, setLineHealth] = useState<readonly LineHealth[]>([]);
  const [alertsUpdatedAtMs, setAlertsUpdatedAtMs] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<SnapshotMeta>(INITIAL_LIVE_SNAPSHOT);
  const [offline, setOffline] = useState(false);
  const [storedOverlay, setStoredOverlay] = useState<StoredOverlayRecord | null>(null);

  const reportSnapshot = useCallback((next: SnapshotMeta, source: "live" | "alerts" = "live") => {
    noteServerTime(next);
    const stamped: SnapshotMeta = { ...next, source, receivedAtMs: serverNowMs() };
    setSnapshot((prev) => (shouldAcceptSnapshot(prev, stamped) ? stamped : prev));
    setOffline(false);
  }, []);

  useEffect(() => {
    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("./mock-data").then((m) => {
        if (cancelled) return;
        setAlerts(m.MOCK_ALERTS);
        setLineHealth(m.MOCK_LINE_HEALTH);
        setSnapshot(m.MOCK_SNAPSHOT);
      });
      return () => {
        cancelled = true;
      };
    }

    const cachedAlerts = readStoredAlerts();
    if (cachedAlerts) {
      setAlerts(cachedAlerts.alerts);
      setPlanned(cachedAlerts.planned);
      if (cachedAlerts.lineHealth) setLineHealth(cachedAlerts.lineHealth);
      setAlertsUpdatedAtMs(cachedAlerts.updatedAtMs);
    }
    const cachedOverlay = readStoredOverlay();
    if (cachedOverlay) {
      setStoredOverlay(cachedOverlay);
    }

    let cancelled = false;
    let controller: AbortController | null = null;
    let initialTimer: number | null = null;
    let nextTimer: number | null = null;
    let warmTimer: number | null = null;
    let warmIdleId: number | null = null;

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    // Warm the lazy timetable/math chunk only after primary route data settles and never on Save-Data / 2G.
    if (shouldWarmOfflineEngine()) {
      warmTimer = window.setTimeout(() => {
        warmTimer = null;
        if (cancelled) return;
        const startWarm = () => {
          warmIdleId = null;
          if (!cancelled) void loadOfflineEngine().catch(() => {});
        };
        if (typeof win.requestIdleCallback === "function") {
          warmIdleId = win.requestIdleCallback(startWarm, { timeout: 5_000 });
        } else {
          startWarm();
        }
      }, OFFLINE_WARM_DELAY_MS);
    }

    const refreshLineHealthOffline = () => {
      void loadOfflineEngine()
        .then((engine) => {
          if (cancelled) return;
          const resolved = resolveOfflineOverlay(readStoredOverlay());
          setLineHealth(engine.estimateLineHealthOffline(resolved.overlay, serverNowMs()));
        })
        .catch(() => {});
    };

    const scheduleNext = (delayMs: number) => {
      if (nextTimer !== null) window.clearTimeout(nextTimer);
      if (cancelled) return;
      nextTimer = window.setTimeout(() => {
        void pollSlowFeeds(false);
      }, delayMs);
    };

    const pollSlowFeeds = async (force: boolean) => {
      if (cancelled || (document.hidden && !force)) {
        scheduleNext(SLOW_POLL_MS);
        return;
      }
      if (isNavigatorOffline()) {
        setOffline(true);
        if (window.location.pathname.startsWith("/alerts")) {
          refreshLineHealthOffline();
        }
        scheduleNext(OFFLINE_RETRY_MS);
        return;
      }

      controller?.abort();
      controller = new AbortController();
      let anyFailed = false;

      const [alertsRes, overlayRes] = await Promise.allSettled([
        fetchAlerts({ signal: controller.signal }),
        fetchOverlay({ signal: controller.signal }),
      ]);
      if (cancelled) return;

      if (alertsRes.status === "fulfilled") {
        const res = alertsRes.value;
        setAlerts(res.alerts);
        setPlanned(res.planned ?? []);
        if (Array.isArray(res.lineHealth)) {
          setLineHealth(res.lineHealth);
        } else if (window.location.pathname.startsWith("/alerts")) {
          refreshLineHealthOffline();
        }
        setAlertsUpdatedAtMs(res.snapshot.updatedAtMs);
        writeStoredAlerts(res.alerts, res.planned ?? [], res.snapshot, undefined, res.lineHealth);
        reportSnapshot(res.snapshot, "alerts");
      } else if (!isAbortError(alertsRes.reason)) {
        anyFailed = true;
        if (window.location.pathname.startsWith("/alerts")) {
          refreshLineHealthOffline();
        }
      }

      if (overlayRes.status === "fulfilled") {
        const res = overlayRes.value;
        noteServerTime(res.snapshot);
        const saved = writeStoredOverlay(res.overlay, res.snapshot);
        setStoredOverlay(saved);
      } else if (!isAbortError(overlayRes.reason)) {
        anyFailed = true;
      }

      if (anyFailed && alertsRes.status === "rejected" && !isAbortError(alertsRes.reason)) {
        setOffline(true);
      }

      scheduleNext(anyFailed ? OFFLINE_RETRY_MS : SLOW_POLL_MS);
    };

    const isAlertsRoute = window.location.pathname.startsWith("/alerts");
    if (isAlertsRoute) {
      void pollSlowFeeds(true);
    } else {
      initialTimer = window.setTimeout(() => {
        initialTimer = null;
        void pollSlowFeeds(true);
      }, SLOW_FEED_INITIAL_DEFER_MS);
    }

    const onVisibility = () => {
      if (!document.hidden) {
        if (initialTimer !== null) {
          window.clearTimeout(initialTimer);
          initialTimer = null;
        }
        void pollSlowFeeds(false);
      }
    };
    const onOnline = () => {
      if (initialTimer !== null) {
        window.clearTimeout(initialTimer);
        initialTimer = null;
      }
      void pollSlowFeeds(true);
    };
    const onOffline = () => {
      setOffline(true);
      if (window.location.pathname.startsWith("/alerts")) {
        refreshLineHealthOffline();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      cancelled = true;
      if (warmTimer !== null) window.clearTimeout(warmTimer);
      if (warmIdleId !== null) win.cancelIdleCallback?.(warmIdleId);
      if (initialTimer !== null) window.clearTimeout(initialTimer);
      if (nextTimer !== null) window.clearTimeout(nextTimer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [reportSnapshot]);

  const value = useMemo<LiveDataContextValue>(
    () => ({
      alerts,
      planned,
      lineHealth,
      alertsUpdatedAtMs,
      snapshot,
      offline,
      storedOverlay,
      reportSnapshot,
      setOffline,
    }),
    [
      alerts,
      alertsUpdatedAtMs,
      lineHealth,
      offline,
      planned,
      reportSnapshot,
      snapshot,
      storedOverlay,
    ],
  );

  return <LiveDataContext.Provider value={value}>{children}</LiveDataContext.Provider>;
}

export function useLiveData(): LiveDataContextValue {
  const ctx = useContext(LiveDataContext);
  if (!ctx) {
    throw new Error("useLiveData must be used within LiveDataProvider");
  }
  return ctx;
}

const DEPARTURES_CACHE_TTL_MS = 30_000;

interface CachedDeparturesEntry {
  departures: readonly EnrichedDeparture[];
  alerts: readonly ServiceAlert[];
  cachedAtMs: number;
}

const RECENT_DEPARTURES_CACHE = new Map<StationId, CachedDeparturesEntry>();

function readFreshCachedDepartures(stationId: StationId): CachedDeparturesEntry | null {
  const entry = RECENT_DEPARTURES_CACHE.get(stationId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAtMs > DEPARTURES_CACHE_TTL_MS) {
    RECENT_DEPARTURES_CACHE.delete(stationId);
    return null;
  }
  return entry;
}

export function useLiveDepartures(
  stationId: StationId,
  opts?: { intervalMs?: number; enabled?: boolean },
): {
  departures: readonly EnrichedDeparture[];
  alerts: readonly ServiceAlert[];
  loading: boolean;
  hasLoaded: boolean;
  error: string | null;
  estimated: boolean;
  offlineMode: "estimated" | "schedule-only" | null;
  offlineAgeMs: number | null;
} {
  const { reportSnapshot, setOffline, alerts: globalAlerts, storedOverlay } = useLiveData();
  const intervalMs = opts?.intervalMs ?? 15_000;
  const enabled = opts?.enabled ?? true;
  const storedOverlayRef = useRef(storedOverlay);
  storedOverlayRef.current = storedOverlay;

  const [departures, setDepartures] = useState<readonly EnrichedDeparture[]>(() =>
    SAMPLE_DATA_ONLY ? [] : (readFreshCachedDepartures(stationId)?.departures ?? []),
  );
  const [stationAlerts, setStationAlerts] = useState<readonly ServiceAlert[]>(() =>
    SAMPLE_DATA_ONLY ? [] : (readFreshCachedDepartures(stationId)?.alerts ?? []),
  );
  const [loadedStationId, setLoadedStationId] = useState<StationId | null>(() => {
    if (SAMPLE_DATA_ONLY) return stationId;
    return readFreshCachedDepartures(stationId) ? stationId : null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [estimated, setEstimated] = useState(false);
  const [offlineMode, setOfflineMode] = useState<"estimated" | "schedule-only" | null>(null);
  const [offlineAgeMs, setOfflineAgeMs] = useState<number | null>(null);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("./mock-data").then((m) => {
        if (cancelled) return;
        setDepartures(m.getMockDeparturesForStation(stationId));
        setStationAlerts(m.MOCK_ALERTS.filter((a) => a.affectedStationIds.includes(stationId)));
        setLoadedStationId(stationId);
        setLoading(false);
        setError(null);
        setEstimated(false);
        setOfflineMode(null);
        setOfflineAgeMs(null);
      });
      return () => {
        cancelled = true;
      };
    }
    if (!enabled) return;

    const cached = readFreshCachedDepartures(stationId);
    hasLoadedRef.current = cached !== null;
    setDepartures(cached?.departures ?? []);
    setStationAlerts(cached?.alerts ?? []);
    setLoadedStationId(cached ? stationId : null);
    setLoading(false);
    setError(null);
    setEstimated(false);
    setOfflineMode(null);
    setOfflineAgeMs(null);
    let cancelled = false;
    let controller: AbortController | null = null;
    let spinnerTimer: number | null = null;
    let nextTimer: number | null = null;

    const scheduleNext = (delayMs: number) => {
      if (nextTimer !== null) window.clearTimeout(nextTimer);
      if (cancelled) return;
      nextTimer = window.setTimeout(() => {
        void load(false);
      }, delayMs);
    };

    const runOfflineFallback = async (fallbackErr?: unknown) => {
      try {
        const engine = await loadOfflineEngine();
        if (cancelled) return;
        const resolved = resolveOfflineOverlay(storedOverlayRef.current ?? readStoredOverlay());
        const est = engine.estimateDeparturesOffline(stationId, resolved.overlay, serverNowMs());
        setDepartures(est);
        setEstimated(true);
        setOfflineMode(resolved.mode);
        setOfflineAgeMs(resolved.ageMs);
        setError(null);
        setLoading(false);
        setLoadedStationId(stationId);
        hasLoadedRef.current = true;
      } catch {
        if (cancelled) return;
        setLoading(false);
        setLoadedStationId(stationId);
        setError(
          fallbackErr instanceof ApiError ? fallbackErr.message : "Could not load departures.",
        );
      }
    };

    const load = async (initial: boolean) => {
      if (cancelled || (document.hidden && !initial)) {
        scheduleNext(intervalMs);
        return;
      }
      if (isNavigatorOffline()) {
        setOffline(true);
        await runOfflineFallback();
        scheduleNext(OFFLINE_RETRY_MS);
        return;
      }

      controller?.abort();
      controller = new AbortController();

      if (initial && !hasLoadedRef.current) {
        spinnerTimer = window.setTimeout(() => {
          if (!cancelled && !hasLoadedRef.current) {
            setLoading(true);
          }
        }, 300);
      }

      try {
        const res = await fetchDepartures(stationId, { signal: controller.signal });
        if (cancelled) return;
        hasLoadedRef.current = true;
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        RECENT_DEPARTURES_CACHE.set(stationId, {
          departures: res.departures,
          alerts: res.alerts,
          cachedAtMs: Date.now(),
        });
        setDepartures(res.departures);
        setStationAlerts(res.alerts);
        setLoadedStationId(stationId);
        setLoading(false);
        setError(null);
        setEstimated(false);
        setOfflineMode(null);
        setOfflineAgeMs(null);
        reportSnapshot(res.snapshot);
        scheduleNext(intervalMs);
      } catch (err) {
        if (cancelled || isAbortError(err)) return;
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        if (!isOfflineError(err)) {
          setLoading(false);
          setLoadedStationId(stationId);
          setError(err instanceof ApiError ? err.message : "Could not load departures.");
          scheduleNext(intervalMs);
          return;
        }
        setOffline(true);
        await runOfflineFallback(err);
        scheduleNext(OFFLINE_RETRY_MS);
      }
    };

    void load(!cached);

    const onVisibility = () => {
      if (!document.hidden) {
        void load(false);
      }
    };
    const onOnline = () => {
      void load(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
      if (nextTimer !== null) window.clearTimeout(nextTimer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, intervalMs, reportSnapshot, setOffline, stationId]);

  const freshCached =
    !SAMPLE_DATA_ONLY && loadedStationId !== stationId
      ? readFreshCachedDepartures(stationId)
      : null;
  const hasLoaded = SAMPLE_DATA_ONLY || loadedStationId === stationId || freshCached !== null;
  const activeDepartures =
    SAMPLE_DATA_ONLY || loadedStationId === stationId
      ? departures
      : (freshCached?.departures ?? []);
  const activeAlerts =
    SAMPLE_DATA_ONLY || loadedStationId === stationId ? stationAlerts : (freshCached?.alerts ?? []);

  const effectiveAlerts = SAMPLE_DATA_ONLY
    ? activeAlerts
    : activeAlerts.length > 0
      ? activeAlerts
      : globalAlerts.filter((a) => a.affectedStationIds.includes(stationId));

  return {
    departures: activeDepartures,
    alerts: effectiveAlerts,
    loading,
    hasLoaded,
    error,
    estimated,
    offlineMode,
    offlineAgeMs,
  };
}

export function useLiveTrains(
  intervalMs = 10_000,
  opts?: { enabled?: boolean },
): {
  trains: readonly TrackedTrain[];
  disruptions: readonly Disruption[];
  loading: boolean;
  estimated: boolean;
} {
  const { reportSnapshot, setOffline, storedOverlay } = useLiveData();
  const storedOverlayRef = useRef(storedOverlay);
  storedOverlayRef.current = storedOverlay;
  const enabled = opts?.enabled ?? true;

  const [trains, setTrains] = useState<readonly TrackedTrain[]>([]);
  const [disruptions, setDisruptions] = useState<readonly Disruption[]>([]);
  const [loading, setLoading] = useState(false);
  const [estimated, setEstimated] = useState(false);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("./mock-data").then((m) => {
        if (cancelled) return;
        setTrains(m.MOCK_TRAINS);
        setDisruptions([]);
        setLoading(false);
        setEstimated(false);
      });
      return () => {
        cancelled = true;
      };
    }
    if (!enabled) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let controller: AbortController | null = null;
    let spinnerTimer: number | null = null;
    let nextTimer: number | null = null;

    const scheduleNext = (delayMs: number) => {
      if (nextTimer !== null) window.clearTimeout(nextTimer);
      if (cancelled) return;
      nextTimer = window.setTimeout(() => {
        void load(false);
      }, delayMs);
    };

    const runOfflineFallback = async () => {
      try {
        const engine = await loadOfflineEngine();
        if (cancelled) return;
        const resolved = resolveOfflineOverlay(storedOverlayRef.current ?? readStoredOverlay());
        const est = engine.estimateTrainsOffline(resolved.overlay, serverNowMs());
        setTrains(est);
        setDisruptions([]);
        setEstimated(true);
        setLoading(false);
        hasLoadedRef.current = true;
      } catch {
        if (cancelled) return;
        setLoading(false);
      }
    };

    const load = async (initial: boolean) => {
      if (cancelled || (document.hidden && !initial)) {
        scheduleNext(intervalMs);
        return;
      }
      if (isNavigatorOffline()) {
        setOffline(true);
        await runOfflineFallback();
        scheduleNext(OFFLINE_RETRY_MS);
        return;
      }

      controller?.abort();
      controller = new AbortController();

      if (initial && !hasLoadedRef.current) {
        spinnerTimer = window.setTimeout(() => {
          if (!cancelled && !hasLoadedRef.current) {
            setLoading(true);
          }
        }, 300);
      }

      try {
        const res = await fetchTrains(undefined, { signal: controller.signal });
        if (cancelled) return;
        hasLoadedRef.current = true;
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        setTrains(res.trains);
        setDisruptions(res.disruptions);
        setLoading(false);
        setEstimated(false);
        reportSnapshot(res.snapshot);
        scheduleNext(intervalMs);
      } catch (err) {
        if (cancelled || isAbortError(err)) return;
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        if (!isOfflineError(err)) {
          setLoading(false);
          scheduleNext(intervalMs);
          return;
        }
        setOffline(true);
        await runOfflineFallback();
        scheduleNext(OFFLINE_RETRY_MS);
      }
    };

    void load(true);

    const onVisibility = () => {
      if (!document.hidden) {
        void load(false);
      }
    };
    const onOnline = () => {
      void load(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
      if (nextTimer !== null) window.clearTimeout(nextTimer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, intervalMs, reportSnapshot, setOffline]);

  return { trains, disruptions, loading, estimated };
}

export function useLiveTrainDetail(
  tripId: string | null,
  opts?: { enabled?: boolean; liveSocket?: boolean },
): { train: TrackedTrain | null; loading: boolean; estimated: boolean } {
  const { reportSnapshot, setOffline, storedOverlay } = useLiveData();
  const storedOverlayRef = useRef(storedOverlay);
  storedOverlayRef.current = storedOverlay;
  const enabled = opts?.enabled ?? true;
  const liveSocket = opts?.liveSocket ?? false;
  const [train, setTrain] = useState<TrackedTrain | null>(null);
  const [loading, setLoading] = useState(false);
  const [estimated, setEstimated] = useState(false);

  useEffect(() => {
    if (!tripId) {
      setTrain(null);
      setLoading(false);
      setEstimated(false);
      return;
    }

    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("./mock-data").then((m) => {
        if (cancelled) return;
        setTrain(m.MOCK_TRAINS.find((t) => t.tripId === tripId) ?? null);
        setLoading(false);
        setEstimated(false);
      });
      return () => {
        cancelled = true;
      };
    }

    if (!enabled) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let controller: AbortController | null = null;
    let spinnerTimer: number | null = null;
    let offlineTimer: number | null = null;

    const runOfflineEstimate = async () => {
      try {
        const engine = await loadOfflineEngine();
        if (cancelled) return;
        const resolved = resolveOfflineOverlay(storedOverlayRef.current ?? readStoredOverlay());
        const est = engine.estimateTrainDetailOffline(tripId, resolved.overlay, serverNowMs());
        setTrain(est);
        setEstimated(true);
        setLoading(false);
      } catch {
        if (cancelled) return;
        setLoading(false);
      }
      if (!cancelled) {
        if (offlineTimer !== null) window.clearTimeout(offlineTimer);
        offlineTimer = window.setTimeout(() => {
          void fetchDetail();
        }, OFFLINE_RETRY_MS);
      }
    };

    const fetchDetail = async () => {
      if (cancelled) return;
      if (isNavigatorOffline()) {
        setOffline(true);
        await runOfflineEstimate();
        return;
      }

      controller?.abort();
      controller = new AbortController();
      spinnerTimer = window.setTimeout(() => {
        if (!cancelled) setLoading(true);
      }, 300);

      try {
        const res = await fetchTrainDetail(tripId, { signal: controller.signal });
        if (cancelled) return;
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        setLoading(false);
        setEstimated(false);
        setTrain(res.train);
        reportSnapshot(res.snapshot);
      } catch (err) {
        if (cancelled || isAbortError(err)) return;
        if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
        if (!isOfflineError(err)) {
          setLoading(false);
          setTrain(null);
          setEstimated(false);
          return;
        }
        setOffline(true);
        await runOfflineEstimate();
      }
    };

    void fetchDetail();

    let unsub = () => {};
    if (liveSocket) {
      unsub = subscribeTrain(tripId, (payload) => {
        if (cancelled) return;
        if (offlineTimer !== null) window.clearTimeout(offlineTimer);
        setEstimated(false);
        reportSnapshot(payload.snapshot);
        setTrain(normalizeSocketTrain(payload.train));
      });
    }

    const onOnline = () => {
      if (offlineTimer !== null) window.clearTimeout(offlineTimer);
      void fetchDetail();
    };
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      if (spinnerTimer !== null) window.clearTimeout(spinnerTimer);
      if (offlineTimer !== null) window.clearTimeout(offlineTimer);
      controller?.abort();
      window.removeEventListener("online", onOnline);
      unsub();
    };
  }, [enabled, liveSocket, reportSnapshot, setOffline, tripId]);

  return { train, loading, estimated };
}
