"use client";

import type { StationId } from "@tidebound/bart-data";
import { toServiceClock } from "@tidebound/bart-math";
import { ERROR_COPY, HOME_COPY, type HomePromiseTab } from "@tidebound/bart-ui";
import { ArrowLeftRight, ChevronLeft, ChevronRight, Maximize2 } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent, type TouchEvent } from "react";

import { DepartureBoard } from "@/components/transit/DepartureBoard";
import { LineStatusStrip } from "@/components/transit/LineStatusStrip";
import { MergeDiagram } from "@/components/transit/MergeDiagram";
import { NetworkGraphic } from "@/components/transit/NetworkGraphic";
import { StopAlarmCard } from "@/components/transit/StopAlarmCard";
import { Button, ButtonLink, IconButton } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { ScrollReveal } from "@/components/ui/ScrollReveal";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { StationPicker } from "@/components/ui/StationPicker";
import { useActiveTrip } from "@/lib/active-trip";
import { ApiError, getSyncSession } from "@/lib/api";
import { allStations, getStationName, mostConnectedStation, stationById } from "@/lib/bart-static";
import { formatClockTime, formatShareCode } from "@/lib/format";
import {
  clampCarouselIndex,
  formatActiveSyncSummary,
  getManageStationsHref,
  pickRandomStationId,
  resolveSwipeDelta,
  stepCarouselIndex,
} from "@/lib/home-dashboard";
import { EXAMPLE_STOP_ALARM_TRAIN, EXAMPLE_SYNC_ITINERARY } from "@/lib/home-examples";
import { useLiveData, useLiveTrains } from "@/lib/live-data";
import { useHydratedReducedMotion } from "@/lib/motion";
import { readStoredSyncSession, writeStoredSyncSession } from "@/lib/offline-store";
import {
  readPersistentSlice,
  readSpaSlice,
  subscribeSpaStateReset,
  writePersistentSlice,
  writeSpaSlice,
} from "@/lib/page-state";
import { useClockNowMs, useElapsedTickSec, usePreferences } from "@/lib/preferences";
import { subscribeSyncSession } from "@/lib/realtime";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { maybeSaveCompletedSyncRide } from "@/lib/sync-ride-log";
import { clearStoredRiderCredentials, readStoredRiderId } from "@/lib/sync-storage";
import type { SyncSession } from "@/lib/types";
import {
  buildUpcomingAlerts,
  pickNearestUpcomingAlert,
  readSyncAlertOverrides,
  SYNC_ALERT_OVERRIDES_EVENT,
  type SyncAlertOverrides,
} from "@/lib/upcoming-alerts";

import styles from "./HomeView.module.css";

const FEATURE_TABS = HOME_COPY.promises.map((p) => ({
  value: p.id,
  label: p.tabLabel,
}));

const ALL_STATION_IDS: readonly StationId[] = allStations.map((st) => st.id);

export function HomeView() {
  const router = useRouter();
  const {
    savedStations,
    addSavedStation,
    fareCategory,
    activeSync,
    setActiveSync,
    clearActiveSync,
    stopAlarms,
    notificationPrefs,
    showHomeFeatures,
    setShowHomeFeatures,
    hydrated,
  } = usePreferences();
  const { reportSnapshot } = useLiveData();
  const { activeTrip } = useActiveTrip();
  const { trains: liveTrains, disruptions, loading: trainsLoading } = useLiveTrains(10_000);
  const nowMs = useClockNowMs();
  const elapsedTickSec = useElapsedTickSec();
  const reduced = useHydratedReducedMotion();

  const [fromStation, setFromStation] = useState<StationId | null>(null);
  const [toStation, setToStation] = useState<StationId | null>(null);
  const [tripError, setTripError] = useState<string | null>(null);
  const [activeSyncSession, setActiveSyncSession] = useState<SyncSession | null>(null);
  const [syncOverrides, setSyncOverrides] = useState<SyncAlertOverrides>({});

  const [carouselIndex, setCarouselIndex] = useState(0);
  const [previewStationId, setPreviewStationId] = useState<StationId | null>(null);
  const [changePreviewOpen, setChangePreviewOpen] = useState(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const [activeTabId, setActiveTabId] = useState<HomePromiseTab["id"]>("arrivals");
  const [stateRestored, setStateRestored] = useState(false);

  useEffect(() => {
    const persistent = readPersistentSlice("home");
    if (persistent) {
      if (
        typeof persistent.carouselIndex === "number" &&
        Number.isFinite(persistent.carouselIndex)
      ) {
        setCarouselIndex(persistent.carouselIndex);
      }
      if (persistent.previewStationId && stationById.has(persistent.previewStationId)) {
        setPreviewStationId(persistent.previewStationId);
      }
    }
    const draft = readSpaSlice("homeDraft");
    if (draft) {
      if (draft.fromStation && stationById.has(draft.fromStation)) {
        setFromStation(draft.fromStation);
      }
      if (draft.toStation && stationById.has(draft.toStation)) {
        setToStation(draft.toStation);
      }
      if (
        draft.activeTabId === "arrivals" ||
        draft.activeTabId === "tracking" ||
        draft.activeTabId === "alarms" ||
        draft.activeTabId === "sync"
      ) {
        setActiveTabId(draft.activeTabId);
      }
    }
    setStateRestored(true);
  }, []);

  useEffect(() => {
    if (!hydrated || !stateRestored || savedStations.length > 0) return;
    setPreviewStationId((prev) => prev ?? pickRandomStationId(ALL_STATION_IDS));
  }, [hydrated, savedStations.length, stateRestored]);

  useEffect(() => {
    if (!stateRestored) return;
    writePersistentSlice("home", { carouselIndex, previewStationId });
  }, [carouselIndex, previewStationId, stateRestored]);

  useEffect(() => {
    if (!stateRestored) return;
    writeSpaSlice("homeDraft", { fromStation, toStation, activeTabId });
  }, [activeTabId, fromStation, stateRestored, toStation]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        setFromStation(null);
        setToStation(null);
        setActiveTabId("arrivals");
        setTripError(null);
      }),
    [],
  );

  const validActiveSync =
    hydrated && activeSync && (nowMs <= 0 || activeSync.expiresAtMs > nowMs) ? activeSync : null;
  const activeSyncCode = validActiveSync ? validActiveSync.code.trim().toUpperCase() : null;

  useEffect(() => {
    if (SAMPLE_DATA_ONLY || !activeSyncSession?.itinerary) return;
    const riderId = readStoredRiderId(activeSyncSession.code);
    if (!riderId) return;
    const myRider = activeSyncSession.riders.find((r) => r.id === riderId);
    if (!myRider || (myRider.progress !== "ARRIVED" && myRider.progress !== "LIKELY_ARRIVED")) {
      return;
    }
    void maybeSaveCompletedSyncRide({
      session: activeSyncSession,
      riderId,
      fareCategory,
      completedAtMs: activeSyncSession.updatedAtMs > 0 ? activeSyncSession.updatedAtMs : Date.now(),
    });
  }, [activeSyncSession, fareCategory]);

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
      setActiveSyncSession(null);
      return;
    }

    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("@/lib/mock-data").then((m) => {
        if (!cancelled) setActiveSyncSession(m.MOCK_SYNC_SESSIONS[activeSyncCode] ?? null);
      });
      return () => {
        cancelled = true;
      };
    }

    const cached = readStoredSyncSession(activeSyncCode);
    setActiveSyncSession(cached);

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
          setActiveSyncSession(null);
          return;
        }
        writeStoredSyncSession(res.session);
        setActiveSync(res.session.code, res.session.expiresAtMs);
        setActiveSyncSession(res.session);
      })
      .catch((err: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 404) {
          clearActiveSync(activeSyncCode);
          clearStoredRiderCredentials(activeSyncCode);
          setActiveSyncSession(null);
        }
      });

    const unsub = subscribeSyncSession(activeSyncCode, {
      onState: (payload) => {
        if (cancelled) return;
        reportSnapshot(payload.snapshot);
        writeStoredSyncSession(payload.session);
        setActiveSyncSession(payload.session);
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
          setActiveSyncSession(null);
          return;
        }
        writeStoredSyncSession(payload.session);
        setActiveSyncSession(payload.session);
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

  const activeSyncSummary = useMemo(() => {
    if (!activeSyncCode || !activeSyncSession) return null;
    const myRiderId = readStoredRiderId(activeSyncCode);
    return formatActiveSyncSummary(activeSyncSession, {
      myRiderId,
      nowSec,
      getStationName,
    });
  }, [activeSyncCode, activeSyncSession, nowSec]);

  const safeCarouselIndex = clampCarouselIndex(carouselIndex, savedStations.length);
  const activeSavedStationId = savedStations[safeCarouselIndex] ?? null;

  const featuredStationId = useMemo(
    () => (hydrated && savedStations[0] ? savedStations[0] : mostConnectedStation.id),
    [hydrated, savedStations],
  );

  const upcomingAlerts = useMemo(() => {
    if (!hydrated) return [];
    const myRiderId = activeSyncCode ? readStoredRiderId(activeSyncCode) : null;
    return buildUpcomingAlerts({
      stopAlarms,
      activeSync: validActiveSync,
      syncSession: activeSyncSession,
      activeTrip,
      myRiderId,
      nowSec,
      syncOverrides,
      getStationName,
    });
  }, [
    activeSyncCode,
    activeSyncSession,
    activeTrip,
    hydrated,
    nowSec,
    stopAlarms,
    syncOverrides,
    validActiveSync,
  ]);

  const nearestAlertResult = useMemo(
    () => pickNearestUpcomingAlert(upcomingAlerts),
    [upcomingAlerts],
  );

  const activePromise =
    HOME_COPY.promises.find((p) => p.id === activeTabId) ?? HOME_COPY.promises[0]!;
  const highlightedTrain = EXAMPLE_STOP_ALARM_TRAIN;

  const handlePlanSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (fromStation && toStation && fromStation === toStation) {
      setTripError(ERROR_COPY.sameStations);
      return;
    }
    setTripError(null);
    const params = new URLSearchParams();
    if (fromStation) params.set("from", fromStation);
    if (toStation) params.set("to", toStation);
    const query = params.toString();
    router.push(query ? `/plan?${query}` : "/plan");
  };

  const handleSwapStations = () => {
    setFromStation(toStation);
    setToStation(fromStation);
    setTripError(null);
  };

  const handleStepCarousel = (delta: -1 | 1) => {
    setCarouselIndex((prev) => stepCarouselIndex(prev, delta, savedStations.length));
  };

  const handleBoardTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (savedStations.length <= 1 || e.touches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    if (!touch) return;
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleBoardTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || savedStations.length <= 1) return;
    const touch = e.changedTouches[0];
    if (!touch) return;
    const delta = resolveSwipeDelta(touch.clientX - start.x, touch.clientY - start.y);
    if (delta !== 0) {
      handleStepCarousel(delta);
    }
  };

  const handleToggleFeatures = () => {
    setShowHomeFeatures(!showHomeFeatures);
  };

  return (
    <div className={styles.page}>
      <h1 className="sr-only">Tidebound live BART dashboard</h1>

      {/* Hairline-ruled line status strip immediately below header */}
      <LineStatusStrip />

      {/* Dashboard main grid: on mobile departures sit above quick trip/sync; on desktop quick bar spans top */}
      <section
        className={`container ${styles.dashboardSection}`}
        aria-label="Live transit overview"
      >
        {nearestAlertResult &&
          (() => {
            const { nearest, totalCount } = nearestAlertResult;
            const extraCount = totalCount - 1;
            const alertsDisabledHref = "/settings#notifications";
            let cardClass = styles.upcomingCard;
            if (nearest.kind === "sync-room" || nearest.kind === "active-trip-live") {
              if (nearest.tone === "attention") {
                cardClass = `${styles.upcomingCard} ${styles.upcomingCardAttention}`;
              } else if (nearest.tone === "critical") {
                cardClass = `${styles.upcomingCard} ${styles.upcomingCardCritical}`;
              }
            } else if (nearest.kind === "stop-alarm" && nearest.state === "FIRED") {
              cardClass = `${styles.upcomingCard} ${styles.upcomingCardAttention}`;
            }

            return (
              <div
                className={styles.upcomingStrip}
                role="region"
                aria-label="Nearest upcoming alert"
              >
                <div className={cardClass}>
                  <div className={styles.upcomingMain}>
                    {nearest.kind === "stop-alarm" && (
                      <>
                        <div className={styles.upcomingTitleRow}>
                          <LineTag lineId={nearest.lineId} variant="bar" />
                          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                            Stop alarm · {nearest.stationName}
                          </span>
                        </div>
                        <div className={styles.upcomingMetaRow}>
                          <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                            {nearest.state === "FIRED" ||
                            (nowSec !== null && Math.round((nearest.alarmSec - nowSec) / 60) <= 0)
                              ? `Now · ${formatClockTime(nearest.arrivalSec)}`
                              : nowSec !== null
                                ? `In ${Math.round((nearest.alarmSec - nowSec) / 60)} min · ${formatClockTime(nearest.arrivalSec)}`
                                : formatClockTime(nearest.arrivalSec)}
                          </span>
                          <span className="type-small" style={{ color: "var(--text-3)" }}>
                            ·
                          </span>
                          {nearest.muted ? (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              Muted
                            </span>
                          ) : nearest.pushRegistered ? (
                            <span className="type-small" style={{ color: "var(--text-2)" }}>
                              Background
                            </span>
                          ) : !notificationPrefs.enabled || !notificationPrefs.stopAlarms ? (
                            <Link
                              href={alertsDisabledHref}
                              className="type-small hairline-link"
                              style={{ color: "var(--text-2)" }}
                            >
                              Alerts disabled · Settings
                            </Link>
                          ) : (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              Tab open
                            </span>
                          )}
                          {extraCount > 0 && (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              · +{extraCount} more
                            </span>
                          )}
                        </div>
                      </>
                    )}

                    {(nearest.kind === "sync-boarding" || nearest.kind === "sync-transfer") && (
                      <>
                        <div className={styles.upcomingTitleRow}>
                          <SignalGlyph tone={nearest.muted ? "muted" : "fine"} size={8} />
                          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                            {nearest.kind === "sync-transfer" ? "Transfer alert" : "Boarding alert"}{" "}
                            · {nearest.stationName}
                          </span>
                        </div>
                        <div className={styles.upcomingMetaRow}>
                          <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                            {nowSec !== null
                              ? Math.round((nearest.ringSec - nowSec) / 60) <= 0
                                ? `Now · ${formatClockTime(nearest.departureSec)}`
                                : `In ${Math.round((nearest.ringSec - nowSec) / 60)} min · ${formatClockTime(nearest.departureSec)}`
                              : formatClockTime(nearest.departureSec)}
                          </span>
                          <span className="type-small" style={{ color: "var(--text-3)" }}>
                            ·
                          </span>
                          {nearest.muted ? (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              Muted
                            </span>
                          ) : !notificationPrefs.enabled || !notificationPrefs.syncCritical ? (
                            <Link
                              href={alertsDisabledHref}
                              className="type-small hairline-link"
                              style={{ color: "var(--text-2)" }}
                            >
                              Alerts disabled · Settings
                            </Link>
                          ) : (
                            <span className="type-small" style={{ color: "var(--text-2)" }}>
                              Background
                            </span>
                          )}
                          {extraCount > 0 && (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              · +{extraCount} more
                            </span>
                          )}
                        </div>
                      </>
                    )}

                    {(nearest.kind === "active-trip-boarding" ||
                      nearest.kind === "active-trip-transfer") && (
                      <>
                        <div className={styles.upcomingTitleRow}>
                          <SignalGlyph tone="fine" size={8} />
                          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                            {nearest.kind === "active-trip-transfer"
                              ? "Trip transfer"
                              : "Trip boarding"}{" "}
                            · {nearest.stationName}
                          </span>
                        </div>
                        <div className={styles.upcomingMetaRow}>
                          <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                            {nowSec !== null
                              ? Math.round((nearest.ringSec - nowSec) / 60) <= 0
                                ? `Now · ${formatClockTime(nearest.departureSec)}`
                                : `In ${Math.round((nearest.ringSec - nowSec) / 60)} min · ${formatClockTime(nearest.departureSec)}`
                              : formatClockTime(nearest.departureSec)}
                          </span>
                          <span className="type-small" style={{ color: "var(--text-3)" }}>
                            · Platform {nearest.platformCode}
                          </span>
                          {extraCount > 0 && (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              · +{extraCount} more
                            </span>
                          )}
                        </div>
                      </>
                    )}

                    {nearest.kind === "active-trip-live" && (
                      <>
                        <div className={styles.upcomingTitleRow}>
                          <SignalGlyph tone={nearest.tone} size={8} />
                          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                            Active trip · {nearest.originName} → {nearest.destinationName}
                          </span>
                        </div>
                        <div className={styles.upcomingMetaRow}>
                          <span className={styles.upcomingSummary}>{nearest.summary}</span>
                          {extraCount > 0 && (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              · +{extraCount} more
                            </span>
                          )}
                        </div>
                      </>
                    )}

                    {nearest.kind === "sync-room" && (
                      <>
                        <div className={styles.upcomingTitleRow}>
                          <SignalGlyph tone={nearest.tone} size={8} />
                          <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                            Train Sync ·{" "}
                            <span className="tnum">{formatShareCode(nearest.code)}</span>
                          </span>
                        </div>
                        <div className={styles.upcomingMetaRow}>
                          <span className={styles.upcomingSummary}>{nearest.summary}</span>
                          {extraCount > 0 && (
                            <span className="type-small" style={{ color: "var(--text-3)" }}>
                              · +{extraCount} more
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  <div className={styles.upcomingActions}>
                    <Link
                      href={nearest.href}
                      className="type-small-strong hairline-link"
                      style={{ whiteSpace: "nowrap" }}
                    >
                      {nearest.kind === "stop-alarm" ? "Track" : "Open"}
                    </Link>
                    <Link
                      href="/notifications"
                      aria-label="Open all alerts"
                      className={styles.upcomingExpandLink}
                    >
                      <Maximize2 size={16} strokeWidth={1.5} aria-hidden="true" />
                    </Link>
                  </div>
                </div>
              </div>
            );
          })()}

        <div className={styles.dashboardGrid}>
          {/* Quick trip & sync bar */}
          <div className={styles.quickArea}>
            <div className={styles.quickBar}>
              <form onSubmit={handlePlanSubmit} className={styles.quickTripForm} noValidate>
                <div className={styles.quickTripFields}>
                  <div className={styles.quickPickerCell}>
                    <StationPicker
                      id="home-trip-from"
                      label="From"
                      placeholder="Origin station"
                      value={fromStation}
                      onSelect={(id) => {
                        setFromStation(id);
                        setTripError(null);
                      }}
                      allowClear={Boolean(fromStation)}
                      onClear={() => {
                        setFromStation(null);
                        setTripError(null);
                      }}
                    />
                  </div>

                  <div className={styles.quickSwapCell}>
                    <IconButton aria-label="Swap stations" onClick={handleSwapStations}>
                      <ArrowLeftRight size={18} strokeWidth={1.5} />
                    </IconButton>
                  </div>

                  <div className={styles.quickPickerCell}>
                    <StationPicker
                      id="home-trip-to"
                      label="To"
                      placeholder="Destination station"
                      value={toStation}
                      onSelect={(id) => {
                        setToStation(id);
                        setTripError(null);
                      }}
                      allowClear={Boolean(toStation)}
                      onClear={() => {
                        setToStation(null);
                        setTripError(null);
                      }}
                    />
                  </div>

                  <div className={styles.quickSubmitCell}>
                    <Button type="submit" variant="primary" className={styles.quickPlanButton}>
                      Plan trip
                    </Button>
                  </div>
                </div>

                {tripError && (
                  <p className={`type-small ${styles.quickTripError}`} role="alert">
                    {tripError}
                  </p>
                )}
              </form>

              <div className={styles.quickSyncDivider} aria-hidden="true" />

              <div className={styles.quickSyncSlot}>
                {validActiveSync ? (
                  <Link
                    href={`/sync/${validActiveSync.code}`}
                    className={`${styles.activeSyncPill} ${
                      activeSyncSummary?.tone === "attention"
                        ? styles.activeSyncAttention
                        : activeSyncSummary?.tone === "critical"
                          ? styles.activeSyncCritical
                          : ""
                    }`}
                  >
                    <span className={styles.activeSyncTop}>
                      <span className={styles.activeSyncTitle}>
                        <SignalGlyph tone={activeSyncSummary?.tone ?? "fine"} size={8} />
                        <span className="type-small-strong">Continue sync</span>
                      </span>
                      <span className={`tnum type-small-strong ${styles.activeSyncCode}`}>
                        {formatShareCode(validActiveSync.code)}
                      </span>
                    </span>
                    {activeSyncSummary && (
                      <span className={styles.activeSyncSummary}>{activeSyncSummary.line}</span>
                    )}
                  </Link>
                ) : (
                  <ButtonLink href="/sync" variant="secondary" className={styles.quickSyncButton}>
                    Start a sync
                  </ButtonLink>
                )}
              </div>
            </div>
          </div>

          {/* Left 7 columns on desktop (first on mobile): Live departures */}
          <div className={styles.departuresColumn}>
            <div className={styles.dashboardCard}>
              <div className={styles.cardTopRow}>
                <h2 className="type-subheading">
                  {hydrated && savedStations.length > 0 ? "Your stations" : "Live departures"}
                </h2>
                <Link
                  href={getManageStationsHref(hydrated && savedStations.length > 0)}
                  className="type-small-strong hairline-link"
                >
                  {hydrated && savedStations.length > 0 ? "Manage stations" : "All departures"}
                </Link>
              </div>

              {hydrated && activeSavedStationId ? (
                <div className={styles.carouselBody}>
                  <div className={styles.boardHeaderRow}>
                    <Link
                      href={`/stations/${activeSavedStationId}`}
                      className={`${styles.boardStationLink} ${styles.carouselStationLink}`}
                    >
                      {getStationName(activeSavedStationId)}
                    </Link>

                    {savedStations.length > 1 && (
                      <div className={styles.carouselArrows}>
                        <IconButton
                          aria-label="Previous saved station"
                          onClick={() => handleStepCarousel(-1)}
                        >
                          <ChevronLeft size={18} strokeWidth={1.5} />
                        </IconButton>
                        <IconButton
                          aria-label="Next saved station"
                          onClick={() => handleStepCarousel(1)}
                        >
                          <ChevronRight size={18} strokeWidth={1.5} />
                        </IconButton>
                      </div>
                    )}
                  </div>

                  <div
                    className={styles.carouselViewport}
                    onTouchStart={handleBoardTouchStart}
                    onTouchEnd={handleBoardTouchEnd}
                  >
                    <AnimatePresence initial={false} mode="wait">
                      <motion.div
                        key={activeSavedStationId}
                        initial={reduced ? false : { opacity: 0, x: 14 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={reduced ? undefined : { opacity: 0, x: -14 }}
                        transition={{ duration: reduced ? 0 : 0.16, ease: [0.16, 1, 0.3, 1] }}
                      >
                        <DepartureBoard stationId={activeSavedStationId} compact />
                      </motion.div>
                    </AnimatePresence>
                  </div>

                  {savedStations.length > 1 && (
                    <div className={styles.carouselDots} role="tablist" aria-label="Saved stations">
                      {savedStations.map((stationId, idx) => {
                        const isActive = idx === safeCarouselIndex;
                        return (
                          <button
                            key={stationId}
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            aria-label={`Show ${getStationName(stationId)}`}
                            data-compact-control
                            onClick={() => setCarouselIndex(idx)}
                            className={styles.carouselDotBtn}
                          >
                            <span
                              className={`${styles.carouselDot} ${isActive ? styles.carouselDotActive : ""}`}
                              aria-hidden="true"
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className={styles.carouselBody}>
                  {previewStationId ? (
                    <>
                      <div className={`${styles.boardHeaderRow} ${styles.boardHeaderWrap}`}>
                        <Link
                          href={`/stations/${previewStationId}`}
                          className={styles.boardStationLink}
                        >
                          {getStationName(previewStationId)}
                        </Link>

                        <div className={styles.previewActions}>
                          <Button
                            variant="quiet"
                            onClick={() => setChangePreviewOpen((prev) => !prev)}
                            aria-expanded={changePreviewOpen}
                          >
                            Change station
                          </Button>
                          <Button
                            variant="secondary"
                            onClick={() => {
                              addSavedStation(previewStationId);
                              setChangePreviewOpen(false);
                              setCarouselIndex(0);
                            }}
                          >
                            Pin station
                          </Button>
                        </div>
                      </div>

                      {changePreviewOpen && (
                        <div className={styles.changeStationBox}>
                          <StationPicker
                            id="home-preview-station"
                            label="Choose a station"
                            placeholder="Search stations"
                            value={previewStationId}
                            onSelect={(id) => {
                              setPreviewStationId(id);
                              setChangePreviewOpen(false);
                            }}
                          />
                        </div>
                      )}

                      <DepartureBoard stationId={previewStationId} compact />
                    </>
                  ) : (
                    <p
                      className="type-small"
                      style={{ color: "var(--text-3)", paddingBlock: "16px" }}
                    >
                      Loading departures…
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right 5 columns: Live network card + optional active stop alarm */}
          <div className={styles.networkColumn}>
            <div className={styles.dashboardCard}>
              <div className={styles.networkFrame}>
                <NetworkGraphic
                  trains={liveTrains}
                  disruptions={disruptions}
                  animateIntro
                  className={styles.networkGraphic}
                />
              </div>

              <div className={styles.networkFooter}>
                <p className="type-small" style={{ color: "var(--text-2)" }}>
                  {trainsLoading && liveTrains.length === 0 ? (
                    "Live network"
                  ) : (
                    <>
                      <span className="tnum type-small-strong" style={{ color: "var(--text-1)" }}>
                        {liveTrains.length}
                      </span>{" "}
                      {liveTrains.length === 1 ? "train live" : "trains live"}
                    </>
                  )}
                </p>

                <ButtonLink href="/map" variant="secondary">
                  Open live map
                </ButtonLink>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Collapsible four promises feature tabs */}
      <section className={`container ${styles.featuresSection}`} aria-label="Capabilities">
        <div className={styles.featuresHeaderRow}>
          <h2 className="type-subheading">What Tidebound does</h2>
          <Button
            variant="quiet"
            onClick={handleToggleFeatures}
            aria-expanded={showHomeFeatures}
            aria-controls="home-features-panel"
          >
            {showHomeFeatures ? "Hide" : "Show"}
          </Button>
        </div>

        {showHomeFeatures && (
          <ScrollReveal>
            <div id="home-features-panel" className={styles.featuresBody}>
              <div className={styles.tabsRow}>
                <SegmentedControl
                  ariaLabel="Tidebound features"
                  options={FEATURE_TABS}
                  value={activeTabId}
                  onChange={(val) => setActiveTabId(val as HomePromiseTab["id"])}
                  className={styles.featureTabs}
                />
              </div>

              <div className={styles.featurePanel}>
                <AnimatePresence initial={false} mode="wait">
                  <motion.div
                    key={activePromise.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: reduced ? 0.1 : 0.2 }}
                    className={styles.featurePanelInner}
                  >
                    <div className={styles.featureTextCol}>
                      <div className={styles.featureHeadingRow}>
                        <h3 className={`type-title ${styles.featureTitle}`}>
                          {activePromise.title}
                        </h3>
                        {activePromise.isExample && (
                          <span className="type-small" style={{ color: "var(--text-3)" }}>
                            Example
                          </span>
                        )}
                      </div>

                      <ul className={styles.markerList}>
                        {activePromise.bullets.map((bullet) => (
                          <li key={bullet} className={styles.markerItem}>
                            <span className={styles.listDot} aria-hidden="true" />
                            <span
                              className={`type-body ${styles.featureBullet}`}
                              style={{ color: "var(--text-2)" }}
                            >
                              {bullet}
                            </span>
                          </li>
                        ))}
                      </ul>

                      <div className={styles.featureAction}>
                        <ButtonLink
                          href={activePromise.href}
                          variant="secondary"
                          className={styles.featureActionButton}
                        >
                          {activePromise.linkLabel}
                        </ButtonLink>
                      </div>
                    </div>

                    <div className={styles.featureDemoCol}>
                      {activePromise.id === "arrivals" && (
                        <div className={styles.demoCardFrame}>
                          <div className={styles.demoStationTitle}>
                            <Link
                              href={`/stations/${featuredStationId}`}
                              className="type-subheading"
                            >
                              {getStationName(featuredStationId)}
                            </Link>
                          </div>
                          <DepartureBoard stationId={featuredStationId} compact />
                        </div>
                      )}

                      {activePromise.id === "tracking" && (
                        <div className={styles.demoCardFrame}>
                          <NetworkGraphic
                            trains={[highlightedTrain]}
                            highlightedTripId={highlightedTrain.tripId}
                            className={styles.demoNetwork}
                          />
                          <div className={styles.highlightedTrainCard}>
                            <LineTag lineId={highlightedTrain.lineId} variant="full" />
                            <span className="type-body-strong">
                              Toward {highlightedTrain.headsign}
                            </span>
                            <span className="type-small" style={{ color: "var(--text-2)" }}>
                              Between {getStationName(highlightedTrain.previousStationId)} and{" "}
                              {getStationName(highlightedTrain.nextStationId)},{" "}
                              <span className="tnum">
                                {Math.max(1, Math.round(highlightedTrain.etaNextSec / 60))} min
                              </span>
                            </span>
                          </div>
                        </div>
                      )}

                      {activePromise.id === "alarms" && (
                        <StopAlarmCard
                          train={highlightedTrain}
                          initialStationId="WCRK"
                          previewDelayShiftSec={180}
                        />
                      )}

                      {activePromise.id === "sync" && (
                        <div className={styles.demoCardFrame}>
                          <MergeDiagram
                            itinerary={EXAMPLE_SYNC_ITINERARY}
                            riderNames={["You", "Maya"]}
                            showInstructions={false}
                          />
                        </div>
                      )}
                    </div>
                  </motion.div>
                </AnimatePresence>
              </div>
            </div>
          </ScrollReveal>
        )}
      </section>
    </div>
  );
}
