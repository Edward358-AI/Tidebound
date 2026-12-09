"use client";

import type { StationId } from "@tidebound/bart-data";
import {
  SERVICE_DAY_CUTOFF_SEC,
  shiftGtfsDate,
  toServiceClock,
  type FareCategoryKey,
  type RideLogEntry,
  type TripLeg,
} from "@tidebound/bart-math";
import { ERROR_COPY } from "@tidebound/bart-ui";
import { ArrowUpDown, ChevronDown, ChevronRight, Clock, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { ItineraryCard } from "@/components/transit/ItineraryCard";
import { StopAlarmCard } from "@/components/transit/StopAlarmCard";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { Button, IconButton } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { StationPicker } from "@/components/ui/StationPicker";
import { useActiveTrip } from "@/lib/active-trip";
import { ApiError, fetchTrips, isOfflineError } from "@/lib/api";
import { FARE_CATEGORIES, getStationName, stationById } from "@/lib/bart-static";
import { formatClockTime, formatDuration, formatOfflineEstimateNote, formatShareCode } from "@/lib/format";
import { useLiveData, useLiveTrainDetail } from "@/lib/live-data";
import { loadOfflineEngine } from "@/lib/offline-loader";
import {
  readStoredOverlay,
  readStoredSyncSession,
  resolveOfflineOverlay,
} from "@/lib/offline-store";
import {
  readSpaSlice,
  resolvePlanInitialState,
  subscribeSpaStateReset,
  writeSpaSlice,
} from "@/lib/page-state";
import { useActiveSync, useClockNowMs, usePreferences } from "@/lib/preferences";
import { readRideLogbook, subscribeRideLogbook } from "@/lib/ride-log-storage";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { serverNowMs } from "@/lib/server-clock";
import type { ItineraryWithWarnings, TrackedTrain } from "@/lib/types";

import styles from "./PlanView.module.css";

type SearchMode = "now" | "depart" | "arrive";

function formatPacificDateTime(ms: number): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hh = get("hour") === "24" ? "00" : get("hour");
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${hh}:${get("minute")}`,
  };
}

function parseTimeToSec(hhmm: string): number | undefined {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return undefined;
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

const PLAN_TABS = [
  { value: "plan", label: "Plan" },
  { value: "logbook", label: "Logbook" },
] as const;

const MODE_OPTIONS = [
  { value: "now", label: "Leave now" },
  { value: "depart", label: "Depart at" },
  { value: "arrive", label: "Arrive by" },
] as const;

function formatGtfsDateLabel(serviceDate: string): string {
  if (!/^\d{8}$/.test(serviceDate)) return serviceDate;
  const year = Number(serviceDate.slice(0, 4));
  const month = Number(serviceDate.slice(4, 6));
  const day = Number(serviceDate.slice(6, 8));
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export function PlanView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { fareCategory, setFareCategory } = usePreferences();
  const activeSync = useActiveSync();
  const { activeTrip, hasActiveSoloTrip, startTrip } = useActiveTrip();
  const { alerts, reportSnapshot, setOffline, storedOverlay } = useLiveData();
  const alertsRef = useRef(alerts);
  alertsRef.current = alerts;
  const storedOverlayRef = useRef(storedOverlay);
  storedOverlayRef.current = storedOverlay;
  const nowMs = useClockNowMs();

  const paramFrom = searchParams.get("from")?.toUpperCase() ?? null;
  const paramTo = searchParams.get("to")?.toUpperCase() ?? null;
  const paramMode = (searchParams.get("mode") as SearchMode | null) ?? "now";
  const paramTime = searchParams.get("t");

  const [fromStation, setFromStation] = useState<StationId | null>(
    paramFrom && stationById.has(paramFrom) ? paramFrom : null,
  );
  const [toStation, setToStation] = useState<StationId | null>(
    paramTo && stationById.has(paramTo) ? paramTo : null,
  );
  const [mode, setMode] = useState<SearchMode>(
    paramMode === "depart" || paramMode === "arrive" ? paramMode : "now",
  );
  const [dateInput, setDateInput] = useState(() => {
    const tDate = paramTime?.split("T")[0];
    return tDate && /^\d{4}-\d{2}-\d{2}$/.test(tDate) ? tDate : "2026-12-02";
  });
  const [timeInput, setTimeInput] = useState(() => {
    const tClock = paramTime?.split("T")[1];
    return tClock && /^\d{2}:\d{2}$/.test(tClock) ? tClock : "17:42";
  });
  const [laterOffsetSec, setLaterOffsetSec] = useState(0);
  const [laterFromSec, setLaterFromSec] = useState<number | null>(null);
  const [mobileFormOpen, setMobileFormOpen] = useState(false);
  const [avoidElevatorOutages, setAvoidElevatorOutages] = useState(false);
  const [alarmLeg, setAlarmLeg] = useState<TripLeg | null>(null);
  const hasCustomDateTimeRef = useRef(false);

  const [liveItineraries, setLiveItineraries] = useState<ItineraryWithWarnings[]>([]);
  const [tripLoading, setTripLoading] = useState(false);
  const [tripError, setTripError] = useState<string | null>(null);
  const [offlineEstimate, setOfflineEstimate] = useState<{
    mode: "estimated" | "schedule-only";
    ageMs: number | null;
  } | null>(null);
  const [onlineTick, setOnlineTick] = useState(0);
  const [stateRestored, setStateRestored] = useState(false);
  const [recentRides, setRecentRides] = useState<RideLogEntry[]>([]);

  useEffect(() => {
    const sync = () => setRecentRides(readRideLogbook().slice(0, 3));
    sync();
    return subscribeRideLogbook(sync);
  }, []);

  useEffect(() => {
    const onOnline = () => setOnlineTick((t) => t + 1);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  const { train: liveAlarmTrain } = useLiveTrainDetail(
    SAMPLE_DATA_ONLY ? null : (alarmLeg?.tripId ?? null),
  );

  // Restore saved planner state (with URL params taking precedence) and fill current Pacific time when needed.
  useEffect(() => {
    const fallback = SAMPLE_DATA_ONLY
      ? { date: "2026-12-02", time: "17:42" }
      : formatPacificDateTime(serverNowMs());
    const rawParamMode = searchParams.get("mode");
    const explicitMode: SearchMode | null =
      rawParamMode === "now" || rawParamMode === "depart" || rawParamMode === "arrive"
        ? rawParamMode
        : null;
    const resolved = resolvePlanInitialState(
      {
        from: paramFrom && stationById.has(paramFrom) ? paramFrom : null,
        to: paramTo && stationById.has(paramTo) ? paramTo : null,
        mode: explicitMode,
        time: paramTime,
      },
      readSpaSlice("plan"),
      fallback,
    );
    setFromStation(
      resolved.fromStation && stationById.has(resolved.fromStation) ? resolved.fromStation : null,
    );
    setToStation(
      resolved.toStation && stationById.has(resolved.toStation) ? resolved.toStation : null,
    );
    setMode(resolved.mode);
    setDateInput(resolved.dateInput);
    setTimeInput(resolved.timeInput);
    setLaterOffsetSec(resolved.laterOffsetSec);
    setLaterFromSec(resolved.laterFromSec);
    setMobileFormOpen(resolved.mobileFormOpen);
    setAvoidElevatorOutages(resolved.avoidElevatorOutages ?? false);
    hasCustomDateTimeRef.current = resolved.hasScheduledTimeOverride;
    setStateRestored(true);
    if (window.location.search) {
      window.history.replaceState(null, "", "/plan");
    }
  }, []);

  // Keep planner state in SPA memory across route swaps (never in URL so reload resets cleanly).
  useEffect(() => {
    if (!stateRestored) return;
    writeSpaSlice("plan", {
      fromStation,
      toStation,
      mode,
      dateInput,
      timeInput,
      laterOffsetSec,
      laterFromSec,
      mobileFormOpen,
      avoidElevatorOutages,
    });
  }, [
    avoidElevatorOutages,
    dateInput,
    fromStation,
    laterFromSec,
    laterOffsetSec,
    mobileFormOpen,
    mode,
    stateRestored,
    timeInput,
    toStation,
  ]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        const dt = SAMPLE_DATA_ONLY
          ? { date: "2026-12-02", time: "17:42" }
          : formatPacificDateTime(serverNowMs());
        setFromStation(null);
        setToStation(null);
        setMode("now");
        setDateInput(dt.date);
        setTimeInput(dt.time);
        setLaterOffsetSec(0);
        setLaterFromSec(null);
        setMobileFormOpen(false);
        setAvoidElevatorOutages(false);
        setAlarmLeg(null);
        hasCustomDateTimeRef.current = false;
      }),
    [],
  );

  const sameStation = Boolean(fromStation && toStation && fromStation === toStation);

  useEffect(() => {
    if (SAMPLE_DATA_ONLY || !stateRestored) return;
    if (!fromStation || !toStation || sameStation) {
      setLiveItineraries([]);
      setOfflineEstimate(null);
      setTripLoading(false);
      setTripError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const spinnerTimer = window.setTimeout(() => {
      if (!cancelled) setTripLoading(true);
    }, 300);
    setTripError(null);

    const apiMode: "departAt" | "arriveBy" = mode === "arrive" ? "arriveBy" : "departAt";
    let serviceDate = mode !== "now" ? dateInput.replace(/-/g, "") : undefined;
    const parsedTime = mode !== "now" ? parseTimeToSec(timeInput) : undefined;
    let adjustedParsedTime = parsedTime;
    if (
      serviceDate &&
      /^\d{8}$/.test(serviceDate) &&
      adjustedParsedTime !== undefined &&
      adjustedParsedTime < SERVICE_DAY_CUTOFF_SEC
    ) {
      serviceDate = shiftGtfsDate(serviceDate, -1);
      adjustedParsedTime += 86_400;
    }
    const requestTimeSec = laterFromSec ?? adjustedParsedTime;
    const validServiceDate = serviceDate && /^\d{8}$/.test(serviceDate) ? serviceDate : undefined;

    const runOfflineFallback = async (fallbackErr?: unknown) => {
      try {
        const engine = await loadOfflineEngine();
        if (cancelled) return;
        const resolved = resolveOfflineOverlay(storedOverlayRef.current ?? readStoredOverlay());
        const offlineTrips = engine.planTripsOffline(
          {
            origin: fromStation,
            destination: toStation,
            mode: apiMode,
            serviceDate: validServiceDate,
            timeSec: requestTimeSec,
            maxResults: 4,
            fareCategory,
            avoidElevatorOutages,
          },
          resolved.overlay,
          serverNowMs(),
          alertsRef.current,
        );
        window.clearTimeout(spinnerTimer);
        setTripLoading(false);
        setTripError(null);
        setOfflineEstimate({ mode: resolved.mode, ageMs: resolved.ageMs });
        setLiveItineraries(offlineTrips);
      } catch {
        if (cancelled) return;
        window.clearTimeout(spinnerTimer);
        setTripLoading(false);
        setTripError(
          fallbackErr instanceof ApiError ? fallbackErr.message : "Could not load trips.",
        );
      }
    };

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setOffline(true);
      void runOfflineFallback();
      return () => {
        cancelled = true;
        window.clearTimeout(spinnerTimer);
        controller.abort();
      };
    }

    void fetchTrips({
      origin: fromStation,
      destination: toStation,
      mode: apiMode,
      serviceDate: validServiceDate,
      timeSec: requestTimeSec,
      maxResults: 4,
      fareCategory,
      avoidElevatorOutages,
      signal: controller.signal,
    })
      .then((res) => {
        if (cancelled) return;
        window.clearTimeout(spinnerTimer);
        setTripLoading(false);
        setOfflineEstimate(null);
        reportSnapshot(res.snapshot);
        setLiveItineraries(res.itineraries);
      })
      .catch((err) => {
        if (cancelled || (err instanceof Error && err.name === "AbortError")) return;
        if (!isOfflineError(err)) {
          window.clearTimeout(spinnerTimer);
          setTripLoading(false);
          setOfflineEstimate(null);
          setTripError(err instanceof ApiError ? err.message : "Could not load trips.");
          return;
        }
        setOffline(true);
        void runOfflineFallback(err);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(spinnerTimer);
      controller.abort();
    };
  }, [
    avoidElevatorOutages,
    dateInput,
    fareCategory,
    fromStation,
    laterFromSec,
    mode,
    onlineTick,
    reportSnapshot,
    sameStation,
    setOffline,
    stateRestored,
    timeInput,
    toStation,
  ]);

  const [mockItineraries, setMockItineraries] = useState<ItineraryWithWarnings[]>([]);
  useEffect(() => {
    if (!SAMPLE_DATA_ONLY || !fromStation || !toStation || sameStation) {
      setMockItineraries([]);
      return;
    }
    let cancelled = false;
    void import("@/lib/mock-data").then((m) => {
      if (!cancelled) {
        setMockItineraries(m.getMockItineraries(fromStation, toStation, fareCategory, laterOffsetSec));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [fareCategory, fromStation, laterOffsetSec, sameStation, toStation]);

  const itineraries = SAMPLE_DATA_ONLY ? mockItineraries : liveItineraries;

  const handleSwap = () => {
    setFromStation(toStation);
    setToStation(fromStation);
    setLaterOffsetSec(0);
    setLaterFromSec(null);
  };

  const formattedSummaryTime = (() => {
    const sec = parseTimeToSec(timeInput);
    return sec !== undefined ? formatClockTime(sec) : timeInput;
  })();

  const summaryModeText =
    mode === "now"
      ? "Leave now"
      : mode === "depart"
        ? `Depart ${formattedSummaryTime}`
        : `Arrive by ${formattedSummaryTime}`;

  const shortFareLabel =
    fareCategory === "clipper"
      ? "Clipper"
      : fareCategory === "youth"
        ? "Youth"
        : fareCategory === "senior"
          ? "Senior"
          : "START";

  const currentClock =
    !SAMPLE_DATA_ONLY && nowMs > 0
      ? toServiceClock(new Date(nowMs))
      : { serviceDate: "20261202", timeSec: MOCK_NOW_SEC };
  const currentNowSec = currentClock.timeSec;
  const currentServiceDate = currentClock.serviceDate;

  const activeSyncBlocking = (() => {
    if (!activeSync) return null;
    const stored = readStoredSyncSession(activeSync.code);
    if (stored?.status === "COMPLETED") return null;
    return activeSync;
  })();

  const fallbackAlarmTrain: TrackedTrain | null = alarmLeg
    ? {
        tripId: alarmLeg.tripId,
        routeId: alarmLeg.routeId,
        lineId: alarmLeg.lineId,
        headsign: alarmLeg.headsign,
        directionId: alarmLeg.directionId,
        lat: 37.76,
        lng: -122.25,
        bearingDeg: 0,
        status: "IN_TRANSIT",
        previousStationId: alarmLeg.originStationId,
        nextStationId: alarmLeg.destinationStationId,
        nextPlatformStopId: alarmLeg.destinationPlatformStopId,
        nextPlatformCode: alarmLeg.destinationPlatformCode,
        progress: 0.4,
        delaySec: alarmLeg.arrivalDelaySec,
        etaNextSec: Math.max(60, alarmLeg.arrivalSec - currentNowSec),
        realtime: alarmLeg.realtime,
        approximate: true,
        cars: 8,
        upcomingStops: [
          {
            stationId: alarmLeg.destinationStationId,
            platformCode: alarmLeg.destinationPlatformCode,
            arrivalSec: alarmLeg.arrivalSec,
            scheduledArrivalSec: alarmLeg.scheduledArrivalSec,
            delaySec: alarmLeg.arrivalDelaySec,
          },
        ],
      }
    : null;
  const alarmTrain = liveAlarmTrain ?? fallbackAlarmTrain;

  const renderFormControls = (idPrefix: "mobile" | "desktop") => (
    <div className={styles.formFields}>
      <div className={styles.stationsStack}>
        <StationPicker
          label="From"
          value={fromStation}
          onSelect={(id) => {
            setFromStation(id);
            setLaterOffsetSec(0);
            setLaterFromSec(null);
          }}
        />

        <div className={styles.swapRow}>
          <IconButton aria-label="Swap origin and destination" onClick={handleSwap}>
            <ArrowUpDown size={18} strokeWidth={1.5} />
          </IconButton>
        </div>

        <StationPicker
          label="To"
          value={toStation}
          onSelect={(id) => {
            setToStation(id);
            setLaterOffsetSec(0);
            setLaterFromSec(null);
          }}
        />
      </div>

      <div className={styles.fieldGroup}>
        <span className="type-small" style={{ color: "var(--text-2)" }}>
          When
        </span>
        <SegmentedControl
          ariaLabel="Trip timing mode"
          options={MODE_OPTIONS}
          value={mode}
          onChange={(val) => {
            const nextMode = val as SearchMode;
            if (mode === "now" && nextMode !== "now" && !hasCustomDateTimeRef.current) {
              const dt = SAMPLE_DATA_ONLY
                ? { date: "2026-12-02", time: "17:42" }
                : formatPacificDateTime(serverNowMs());
              setDateInput(dt.date);
              setTimeInput(dt.time);
            }
            setMode(nextMode);
            setLaterOffsetSec(0);
            setLaterFromSec(null);
          }}
        />
      </div>

      {mode !== "now" && (
        <div className={styles.dateTimeRow}>
          <div className={styles.fieldGroup}>
            <label
              htmlFor={`${idPrefix}-plan-date`}
              className="type-small"
              style={{ color: "var(--text-2)" }}
            >
              Date
            </label>
            <input
              id={`${idPrefix}-plan-date`}
              type="date"
              value={dateInput}
              onChange={(e) => {
                hasCustomDateTimeRef.current = true;
                setDateInput(e.target.value);
                setLaterFromSec(null);
              }}
              className={styles.nativeInput}
            />
          </div>
          <div className={styles.fieldGroup}>
            <label
              htmlFor={`${idPrefix}-plan-time`}
              className="type-small"
              style={{ color: "var(--text-2)" }}
            >
              Time
            </label>
            <input
              id={`${idPrefix}-plan-time`}
              type="time"
              value={timeInput}
              onChange={(e) => {
                hasCustomDateTimeRef.current = true;
                setTimeInput(e.target.value);
                setLaterFromSec(null);
              }}
              className={styles.nativeInput}
            />
          </div>
        </div>
      )}

      <div className={styles.fieldGroup}>
        <label
          htmlFor={`${idPrefix}-plan-fare-cat`}
          className="type-small"
          style={{ color: "var(--text-2)" }}
        >
          Fare type
        </label>
        <select
          id={`${idPrefix}-plan-fare-cat`}
          value={fareCategory}
          onChange={(e) => setFareCategory(e.target.value as FareCategoryKey)}
          className={styles.nativeInput}
        >
          {FARE_CATEGORIES.map((cat) => (
            <option key={cat.key} value={cat.key}>
              {cat.description}
            </option>
          ))}
        </select>
      </div>

      <label className={styles.checkboxRow} htmlFor={`${idPrefix}-plan-avoid-elevators`}>
        <input
          id={`${idPrefix}-plan-avoid-elevators`}
          type="checkbox"
          checked={avoidElevatorOutages}
          onChange={(e) => {
            setAvoidElevatorOutages(e.target.checked);
            setLaterOffsetSec(0);
            setLaterFromSec(null);
          }}
          className={styles.checkboxInput}
        />
        <span className="type-small">Avoid elevator outages</span>
      </label>

      {sameStation && (
        <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
          {ERROR_COPY.sameStations}
        </p>
      )}
    </div>
  );

  return (
    <div className={`container ${styles.page}`}>
      {hasActiveSoloTrip && activeTrip && (
        <Link href="/trip" className={styles.activeTripBanner}>
          <span className={styles.activeTripBannerLeft}>
            <SignalGlyph
              tone={
                activeTrip.planStatus === "NO_SERVICE_REMAINING" ||
                activeTrip.planStatus === "BROKEN"
                  ? "critical"
                  : activeTrip.planStatus === "ADJUSTED"
                    ? "attention"
                    : "fine"
              }
              size={8}
            />
            <span className="type-small-strong">
              Active trip in progress · {getStationName(activeTrip.originStationId)} →{" "}
              {getStationName(activeTrip.destinationStationId)}
            </span>
          </span>
          <span className={styles.activeTripBannerAction}>
            <span className="type-small-strong">Open</span>
            <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
          </span>
        </Link>
      )}

      <div className={styles.planSwitcherWrap}>
        <SegmentedControl
          ariaLabel="Plan and logbook views"
          options={PLAN_TABS}
          value="plan"
          onChange={(val) => {
            if (val === "logbook") router.push("/plan/logbook");
          }}
        />
      </div>

      <h1 className={`type-title ${styles.pageHeading}`}>Plan a trip</h1>

      {/* Mobile route header — stacked From/To connector rail with inline swap and Edit sheet */}
      <div className={styles.mobileSummaryWrap}>
        <div className={styles.mobileRouteCard}>
          <div className={styles.mobileRouteTop}>
            <button
              type="button"
              className={styles.mobileRouteTrigger}
              aria-expanded={mobileFormOpen}
              aria-label="Edit trip origin and destination"
              onClick={() => setMobileFormOpen(true)}
            >
              <span className={styles.mobileRouteRail} aria-hidden="true">
                <span className={styles.railOrigin} />
                <span className={styles.railStem} />
                <span className={styles.railDest} />
              </span>
              <span className={styles.mobileRouteStops}>
                <span
                  className={`${styles.mobileRouteStop} ${!fromStation ? styles.mobileRoutePlaceholder : ""}`}
                >
                  {fromStation ? getStationName(fromStation) : "Choose origin"}
                </span>
                <span className={styles.mobileRouteDivider} aria-hidden="true" />
                <span
                  className={`${styles.mobileRouteStop} ${!toStation ? styles.mobileRoutePlaceholder : ""}`}
                >
                  {toStation ? getStationName(toStation) : "Choose destination"}
                </span>
              </span>
            </button>
            <div className={styles.mobileRouteSwap}>
              <IconButton aria-label="Swap origin and destination" onClick={handleSwap}>
                <ArrowUpDown size={18} strokeWidth={1.5} />
              </IconButton>
            </div>
          </div>

          <button
            type="button"
            className={styles.mobileRouteFooter}
            aria-expanded={mobileFormOpen}
            onClick={() => setMobileFormOpen(true)}
          >
            <span className={styles.mobileRouteMeta}>
              <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>
                {summaryModeText} · {shortFareLabel}
                {avoidElevatorOutages ? " · Avoid elevator outages" : ""}
              </span>
            </span>
            <span className={styles.mobileRouteEdit}>
              <span>Edit</span>
              <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
            </span>
          </button>
        </div>

        <BottomSheet
          open={mobileFormOpen}
          onClose={() => setMobileFormOpen(false)}
          title="Trip search"
          footer={
            <Button variant="primary" mobileLarge onClick={() => setMobileFormOpen(false)}>
              Done
            </Button>
          }
        >
          {renderFormControls("mobile")}
        </BottomSheet>
      </div>

      <div className={styles.layoutGrid}>
        {/* Desktop left 4 columns sticky form */}
        <aside className={styles.desktopFormCol} aria-label="Trip search">
          <div className={styles.stickyCard}>{renderFormControls("desktop")}</div>
        </aside>

        {/* Results right 8 columns */}
        <section className={styles.resultsCol} aria-label="Trip results">
          {!fromStation || !toStation ? (
            <div className={styles.emptyResultsStack}>
              <p className="type-body" style={{ color: "var(--text-2)" }}>
                Pick your origin and destination stations to see trips and fares.
              </p>
              {recentRides.length > 0 && (
                <div className={styles.recentRidesCard} role="region" aria-label="Recent rides">
                  <div className={styles.recentRidesHeader}>
                    <span className="type-small-strong">Recent rides</span>
                    <Link href="/plan/logbook" className="type-small hairline-link">
                      Open logbook ›
                    </Link>
                  </div>
                  <ul className={styles.recentRidesList}>
                    {recentRides.map((ride) => (
                      <li key={ride.id} className={styles.recentRideRow}>
                        <div className={styles.recentRideCopy}>
                          <span className="type-small-strong">
                            {getStationName(ride.originStationId)} →{" "}
                            {getStationName(ride.destinationStationId)}
                          </span>
                          <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
                            {formatDuration(ride.totalDurationSec)} ·{" "}
                            {formatGtfsDateLabel(ride.serviceDate)}
                          </span>
                        </div>
                        <Link
                          href={`/plan?from=${ride.originStationId}&to=${ride.destinationStationId}&mode=now`}
                          className="type-small-strong hairline-link"
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                              return;
                            }
                            e.preventDefault();
                            setFromStation(ride.originStationId);
                            setToStation(ride.destinationStationId);
                            setMode("now");
                            setLaterOffsetSec(0);
                            setLaterFromSec(null);
                          }}
                        >
                          Ride again
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : sameStation ? (
            <p className="type-body" style={{ color: "var(--text-2)" }}>
              {ERROR_COPY.sameStations}
            </p>
          ) : tripError ? (
            <p className="type-body" style={{ color: "var(--signal-critical)" }} role="alert">
              {tripError}
            </p>
          ) : tripLoading ? (
            <p className="type-body" style={{ color: "var(--text-2)" }} aria-live="polite">
              Finding trips...
            </p>
          ) : itineraries.length === 0 ? (
            <p className="type-body" style={{ color: "var(--text-2)" }}>
              {ERROR_COPY.noTripsFound}
            </p>
          ) : (
            <div className={styles.itinerariesStack}>
              {offlineEstimate && (
                <p className="type-small" style={{ color: "var(--text-2)" }}>
                  {formatOfflineEstimateNote(offlineEstimate.mode, offlineEstimate.ageMs, "Trips")}
                </p>
              )}
              {itineraries.map((itinerary, idx) => {
                let startDisabledReason: string | null = null;
                let startBlockedHref: string | null = null;
                let startBlockedLinkLabel: string | null = null;
                if (activeSyncBlocking) {
                  startDisabledReason = `Finish or leave your active Train Sync (${formatShareCode(activeSyncBlocking.code)}) before starting a solo trip.`;
                  startBlockedHref = `/sync/${activeSyncBlocking.code}`;
                  startBlockedLinkLabel = "Open sync";
                } else if (
                  !SAMPLE_DATA_ONLY &&
                  itinerary.serviceDate &&
                  itinerary.serviceDate !== currentServiceDate
                ) {
                  startDisabledReason = `Available on ${formatGtfsDateLabel(itinerary.serviceDate)} — live tracking runs on today's trains`;
                } else if (!SAMPLE_DATA_ONLY && currentNowSec > itinerary.departureSec + 600) {
                  startDisabledReason = "Train already departed";
                }

                return (
                  <ItineraryCard
                    key={itinerary.id}
                    itinerary={itinerary}
                    defaultExpanded={idx === 0}
                    onSetStopAlarm={(leg) => setAlarmLeg(leg)}
                    onStartTrip={() => {
                      startTrip(itinerary, fareCategory);
                      router.push("/trip");
                    }}
                    startTripDisabledReason={startDisabledReason}
                    startTripBlockedHref={startBlockedHref}
                    startTripBlockedLinkLabel={startBlockedLinkLabel}
                  />
                );
              })}

              <div className={styles.laterWrap}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (SAMPLE_DATA_ONLY) {
                      setLaterOffsetSec((prev) => prev + 15 * 60);
                    } else if (mode === "arrive") {
                      const minArr = Math.min(...itineraries.map((i) => i.arrivalSec));
                      if (Number.isFinite(minArr)) {
                        setLaterFromSec(Math.max(0, minArr - 60));
                      }
                    } else {
                      const lastDep = itineraries[itineraries.length - 1]?.departureSec;
                      if (lastDep !== undefined) {
                        setLaterFromSec(lastDep + 60);
                      }
                    }
                  }}
                >
                  {mode === "arrive" ? "Earlier trains" : "Later trains"}
                </Button>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Stop Alarm dialog triggered from itinerary leg */}
      {alarmTrain && (
        <div
          className={styles.alarmScrim}
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAlarmLeg(null);
          }}
        >
          <div
            className={styles.alarmDialog}
            role="dialog"
            aria-modal="true"
            aria-label="Set stop alarm"
          >
            <div className={styles.alarmDialogHeader}>
              <h2 className="type-subheading">Stop alarm</h2>
              <IconButton aria-label="Close stop alarm" onClick={() => setAlarmLeg(null)}>
                <X size={20} strokeWidth={1.5} />
              </IconButton>
            </div>
            <StopAlarmCard train={alarmTrain} initialStationId={alarmLeg?.destinationStationId} />
          </div>
        </div>
      )}
    </div>
  );
}
