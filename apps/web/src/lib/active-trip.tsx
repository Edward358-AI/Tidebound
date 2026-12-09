"use client";

import type { StationId } from "@tidebound/bart-data";
import {
  BOARDING_LEAD_SEC,
  createActiveTripSession,
  EMPTY_OVERLAY,
  markActiveTripBoarded,
  toggleActiveTripAutoAlarm,
  toServiceClock,
  undoActiveTripBoarded,
  undoActiveTripMissed,
  undoActiveTripTransfer,
  type ActiveTripChangedFields,
  type ActiveTripSession,
  type Disruption,
  type FareCategoryKey,
  type OriginEtdEntry,
  type RealtimeOverlay,
  type RideLogEntry,
  type TripItinerary,
} from "@tidebound/bart-math";
import { STORAGE_KEYS } from "@tidebound/bart-ui";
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

import { fetchDepartures, fetchOverlay, fetchTrains, isOfflineError } from "./api";
import { getStationName } from "./bart-static";
import { useLiveData } from "./live-data";
import { loadOfflineEngine } from "./offline-loader";
import { readStoredOverlay, resolveOfflineOverlay, writeStoredOverlay } from "./offline-store";
import { usePreferences } from "./preferences";
import { registerAlarmPush, unregisterAlarmPush } from "./push";
import { subscribeTrain } from "./realtime";
import { upsertRideLogEntry } from "./ride-log-storage";
import { SAMPLE_DATA_ONLY } from "./sample-mode";
import { serverNowMs } from "./server-clock";
import type { UpcomingStop } from "./types";

const TICK_INTERVAL_MS = 10_000;
const OVERLAY_FRESH_MS = 8_000;
const BOARDING_PUSH_LEAD_MIN = 10 as const;

interface ActiveTripContextValue {
  hydrated: boolean;
  activeTrip: ActiveTripSession | null;
  /** True while an active non-completed solo trip exists (used for Train Sync mutual exclusivity). */
  hasActiveSoloTrip: boolean;
  changedFields: ActiveTripChangedFields;
  changeTriggerKey: number;
  upcomingStops: readonly UpcomingStop[];
  isEstimated: boolean;
  activeDisruption: Disruption | null;
  startTrip: (itinerary: TripItinerary, fareCategory?: FareCategoryKey) => void;
  markBoarded: () => void;
  undoBoarded: () => void;
  markMissed: () => Promise<void>;
  undoMissed: () => void;
  skipTrain: () => Promise<void>;
  undoTransfer: () => void;
  markArrived: () => Promise<RideLogEntry | null>;
  markMissedStop: () => Promise<void>;
  changeDestination: (stationId: StationId) => Promise<void>;
  replanAroundDisruption: () => Promise<void>;
  toggleAutoAlarm: (enabled?: boolean) => void;
  endTrip: (opts: { savePartial: boolean }) => Promise<RideLogEntry | null>;
  dismissCompleted: () => void;
}

const ActiveTripContext = createContext<ActiveTripContextValue | null>(null);

function isValidStoredActiveTrip(raw: unknown): raw is ActiveTripSession {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Record<string, unknown>;
  const itin = s.itinerary as Record<string, unknown> | undefined;
  return (
    typeof s.id === "string" &&
    s.id.length > 0 &&
    s.version === 1 &&
    typeof s.serviceDate === "string" &&
    typeof s.originStationId === "string" &&
    typeof s.destinationStationId === "string" &&
    Boolean(itin && Array.isArray(itin.legs) && itin.legs.length > 0) &&
    typeof s.progress === "string" &&
    typeof s.planStatus === "string"
  );
}

function readStoredActiveTrip(): ActiveTripSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.activeTrip);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isValidStoredActiveTrip(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredActiveTrip(session: ActiveTripSession | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!session) {
      window.localStorage.removeItem(STORAGE_KEYS.activeTrip);
    } else {
      window.localStorage.setItem(STORAGE_KEYS.activeTrip, JSON.stringify(session));
    }
  } catch {
    // Ignore storage quota / private-browsing errors.
  }
}

function generateActiveTripId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `trip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ActiveTripProvider({ children }: { children: ReactNode }) {
  const {
    stopAlarms,
    armStopAlarm,
    updateStopAlarm,
    cancelStopAlarm,
    defaultAlarmLeadMin,
    notificationPrefs,
    fareCategory: prefFareCategory,
    showToast,
  } = usePreferences();
  const { offline, storedOverlay, reportSnapshot, setOffline } = useLiveData();

  const [hydrated, setHydrated] = useState(false);
  const [activeTrip, setActiveTripState] = useState<ActiveTripSession | null>(null);
  const [changedFields, setChangedFields] = useState<ActiveTripChangedFields>({});
  const [changeTriggerKey, setChangeTriggerKey] = useState(0);
  const [upcomingStops, setUpcomingStops] = useState<readonly UpcomingStop[]>([]);
  const [isEstimated, setIsEstimated] = useState(false);
  const [activeDisruption, setActiveDisruption] = useState<Disruption | null>(null);

  const activeTripRef = useRef<ActiveTripSession | null>(null);
  activeTripRef.current = activeTrip;
  const stopAlarmsRef = useRef(stopAlarms);
  stopAlarmsRef.current = stopAlarms;
  const storedOverlayRef = useRef(storedOverlay);
  storedOverlayRef.current = storedOverlay;
  const lastLiveOverlayRef = useRef<{
    overlay: RealtimeOverlay;
    fetchedAtMs: number;
    fetchedWallMs: number;
  } | null>(null);
  const boardingPushRef = useRef<{
    id: string | null;
    tripId: string;
    stationId: StationId;
    pending: boolean;
  } | null>(null);
  const attemptedBoardingKeyRef = useRef<string | null>(null);
  const armedArrivalKeyRef = useRef<string | null>(null);

  const commitSession = useCallback((next: ActiveTripSession | null) => {
    activeTripRef.current = next;
    setActiveTripState(next);
    writeStoredActiveTrip(next);
  }, []);

  const cancelBoardingPush = useCallback(() => {
    const cur = boardingPushRef.current;
    boardingPushRef.current = null;
    if (!cur || SAMPLE_DATA_ONLY) return;
    void unregisterAlarmPush({
      ...(cur.id ? { id: cur.id } : {}),
      tripId: cur.tripId,
      kind: "boarding",
    });
  }, []);

  const cleanupActiveTripAlarms = useCallback(
    (sessionId: string, keepTripId?: string | null) => {
      for (const alarm of stopAlarmsRef.current) {
        if (alarm.sourceActiveTripId !== sessionId) continue;
        if (keepTripId && alarm.tripId === keepTripId) continue;
        cancelStopAlarm(alarm.tripId, { silent: true });
        if (!SAMPLE_DATA_ONLY) {
          void unregisterAlarmPush({
            ...(alarm.pushRegistrationId ? { id: alarm.pushRegistrationId } : {}),
            tripId: alarm.tripId,
            kind: "arrival",
          });
        }
      }
    },
    [cancelStopAlarm],
  );

  // Hydrate persisted active trip on mount; ONLY load offline-engine if a stored trip exists.
  useEffect(() => {
    const stored = readStoredActiveTrip();
    if (!stored) {
      setHydrated(true);
      return;
    }

    let cancelled = false;
    void loadOfflineEngine()
      .then((engine) => {
        if (cancelled) return;
        const evalResult = engine.evaluateStaleActiveTripOffline(stored, serverNowMs());
        if (evalResult.status === "auto-finalize") {
          upsertRideLogEntry(evalResult.receipt);
          writeStoredActiveTrip(null);
          setActiveTripState(null);
          showToast(
            `Saved your earlier trip to ${getStationName(evalResult.receipt.destinationStationId)} to your logbook`,
          );
        } else if (evalResult.status === "discard") {
          writeStoredActiveTrip(null);
          setActiveTripState(null);
        } else {
          activeTripRef.current = stored;
          setActiveTripState(stored);
        }
        setHydrated(true);
      })
      .catch(() => {
        if (cancelled) return;
        activeTripRef.current = stored;
        setActiveTripState(stored);
        setHydrated(true);
      });

    return () => {
      cancelled = true;
    };
  }, [showToast]);

  // Clear in-memory state if user resets all local data in /settings.
  useEffect(() => {
    const onReset = () => {
      cancelBoardingPush();
      commitSession(null);
      setUpcomingStops([]);
      setActiveDisruption(null);
    };
    window.addEventListener("tidebound:reset-local-data", onReset);
    return () => window.removeEventListener("tidebound:reset-local-data", onReset);
  }, [cancelBoardingPush, commitSession]);

  const activeLeg = activeTrip
    ? (activeTrip.itinerary.legs[activeTrip.activeLegIndex] ?? null)
    : null;
  const activeTripId = activeTrip?.id ?? null;
  const activePlanStatus = activeTrip?.planStatus ?? null;
  const activeProgress = activeTrip?.progress ?? null;
  const activeAutoAlarm = activeTrip?.autoAlarmEnabled ?? false;
  const activeLegTripId = activeLeg?.tripId ?? null;
  const activeLegOrigin = activeLeg?.originStationId ?? null;
  const activeLegDest = activeLeg?.destinationStationId ?? null;
  const activeLegDepSec = activeLeg?.departureSec ?? null;
  const activeLegArrSec = activeLeg?.arrivalSec ?? null;
  const activeLegPlatform = activeLeg?.originPlatformCode ?? null;
  const activeLegLineId = activeLeg?.lineId ?? null;
  const activeLegHeadsign = activeLeg?.headsign ?? null;
  const activeLegDelaySec = activeLeg?.arrivalDelaySec ?? 0;
  const activeServiceDate = activeTrip?.serviceDate ?? null;

  const isRunning = Boolean(activeTripId && activePlanStatus && activePlanStatus !== "COMPLETED");

  // Resolve fresh overlay (live when online, cached offline overlay otherwise).
  const resolveOverlayForAction = useCallback(
    async (opts?: {
      forceFresh?: boolean;
    }): Promise<{
      overlay: RealtimeOverlay;
      feedsFresh: boolean;
      estimated: boolean;
    }> => {
      if (SAMPLE_DATA_ONLY) {
        return { overlay: EMPTY_OVERLAY, feedsFresh: false, estimated: false };
      }
      const now = serverNowMs();
      const wallNow = Date.now();
      const cachedLive = lastLiveOverlayRef.current;
      if (
        !opts?.forceFresh &&
        !offline &&
        cachedLive &&
        now >= cachedLive.fetchedAtMs &&
        now - cachedLive.fetchedAtMs < OVERLAY_FRESH_MS &&
        wallNow >= cachedLive.fetchedWallMs &&
        wallNow - cachedLive.fetchedWallMs < OVERLAY_FRESH_MS
      ) {
        return { overlay: cachedLive.overlay, feedsFresh: true, estimated: false };
      }
      if (!offline && (typeof navigator === "undefined" || navigator.onLine !== false)) {
        try {
          const res = await fetchOverlay();
          reportSnapshot(res.snapshot);
          writeStoredOverlay(res.overlay, res.snapshot);
          lastLiveOverlayRef.current = res.snapshot.stale
            ? null
            : {
                overlay: res.overlay,
                fetchedAtMs: serverNowMs(),
                fetchedWallMs: Date.now(),
              };
          return { overlay: res.overlay, feedsFresh: !res.snapshot.stale, estimated: false };
        } catch (err) {
          if (isOfflineError(err)) {
            setOffline(true);
          }
        }
      }
      const resolved = resolveOfflineOverlay(storedOverlayRef.current ?? readStoredOverlay());
      return { overlay: resolved.overlay, feedsFresh: false, estimated: true };
    },
    [offline, reportSnapshot, setOffline],
  );

  // Subscribe to the active leg's train over socket.io for live upcoming stops.
  useEffect(() => {
    if (!isRunning || !activeLegTripId || SAMPLE_DATA_ONLY) {
      setUpcomingStops([]);
      return;
    }
    let cancelled = false;
    const unsub = subscribeTrain(activeLegTripId, (payload) => {
      if (cancelled) return;
      reportSnapshot(payload.snapshot);
      if (payload.train?.upcomingStops) {
        setUpcomingStops(payload.train.upcomingStops);
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [activeLegTripId, isRunning, reportSnapshot]);

  // Continuous 10s replanning & live tick (ONLY when an active non-completed trip exists).
  useEffect(() => {
    if (!isRunning || !activeTripId) return;
    let cancelled = false;

    const runTick = async () => {
      const current = activeTripRef.current;
      if (!current || current.planStatus === "COMPLETED") return;
      try {
        const engine = await loadOfflineEngine();
        if (cancelled) return;
        const { overlay, feedsFresh, estimated } = await resolveOverlayForAction({
          forceFresh: true,
        });
        if (cancelled) return;
        setIsEstimated(estimated);

        const leg = current.itinerary.legs[current.activeLegIndex];
        let etdAtOrigin: OriginEtdEntry[] | undefined;
        let hasLiveEtd = false;

        if (
          !SAMPLE_DATA_ONLY &&
          !estimated &&
          leg &&
          (current.progress === "WAITING" ||
            current.progress === "BOARDING_PROMPT" ||
            current.progress === "BOARDED")
        ) {
          try {
            const depRes = await fetchDepartures(leg.originStationId);
            if (!cancelled) {
              reportSnapshot(depRes.snapshot);
              etdAtOrigin = depRes.departures.map((d) => ({
                minutes: d.minutes,
                isLeaving: d.isLeaving,
                platformCode: d.platformCode,
                lineId: d.lineId,
                destinationStationId: d.destinationStationId,
                destinationName: d.destinationName,
                direction: d.direction,
                delaySec: d.delaySec,
              }));
              hasLiveEtd = !depRes.snapshot.stale;
            }
          } catch {
            // Proceed with overlay-only evaluation when ETD fetch fails.
          }
        }

        // Check active no-service disruptions touching a waiting leg
        if (!SAMPLE_DATA_ONLY && !estimated && leg && current.progress !== "BOARDED") {
          try {
            const trainsRes = await fetchTrains(leg.lineId);
            if (!cancelled) {
              const matching =
                trainsRes.disruptions.find(
                  (d) =>
                    d.kind === "no-service" &&
                    d.lineId === leg.lineId &&
                    (d.stationIds.includes(leg.originStationId) ||
                      d.stationIds.includes(leg.destinationStationId)),
                ) ?? null;
              setActiveDisruption(matching);
            }
          } catch {
            // Best-effort disruption check.
          }
        } else {
          setActiveDisruption(null);
        }

        const latest = activeTripRef.current;
        if (cancelled || !latest || latest.id !== current.id || latest.planStatus === "COMPLETED") {
          return;
        }
        const now = serverNowMs();
        const result = engine.replanActiveTripOffline(overlay, latest, now, {
          etdAtOrigin,
          hasLiveEtd,
          feedsFresh,
        });

        // Populate offline upcomingStops when socket hasn't delivered them yet
        const nextLeg = result.session.itinerary.legs[result.session.activeLegIndex];
        if (nextLeg && (estimated || SAMPLE_DATA_ONLY)) {
          setUpcomingStops(engine.estimateUpcomingStopsOffline(nextLeg.tripId, overlay, now));
        }

        if (result.changed) {
          let nextSession = result.session;
          if (result.finalizedCompletionKind) {
            const receipt = engine.buildSoloRideReceiptOffline(
              nextSession,
              result.finalizedCompletionKind,
              now,
            );
            if (receipt) {
              upsertRideLogEntry(receipt);
              nextSession = { ...nextSession, savedReceiptId: receipt.id };
            }
          }
          commitSession(nextSession);

          if (
            result.planChanged ||
            result.changedFields.departureTime ||
            result.changedFields.arrivalTime ||
            result.changedFields.platform ||
            result.changedFields.route
          ) {
            setChangedFields(result.changedFields);
            setChangeTriggerKey((k) => k + 1);
          }
        }
      } catch {
        // Keep current session intact if evaluation throws unexpectedly.
      }
    };

    void runTick();
    const timer = window.setInterval(() => {
      void runTick();
    }, TICK_INTERVAL_MS);

    const onOnline = () => {
      lastLiveOverlayRef.current = null;
      void runTick();
    };
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("online", onOnline);
    };
  }, [activeTripId, commitSession, isRunning, reportSnapshot, resolveOverlayForAction]);

  // Manage default-on Auto Stop Alarm (boarding push at T-10m + exit StopAlarm on BOARDED).
  useEffect(() => {
    if (!activeTripId) return;

    if (!isRunning || !activeAutoAlarm || !activeLegTripId || !activeLegOrigin || !activeLegDest) {
      cancelBoardingPush();
      cleanupActiveTripAlarms(activeTripId);
      attemptedBoardingKeyRef.current = null;
      armedArrivalKeyRef.current = null;
      return;
    }

    const pushAllowed =
      !SAMPLE_DATA_ONLY && notificationPrefs.enabled && notificationPrefs.stopAlarms;

    // 1. Pre-boarding push (WAITING with departure > 10 min away)
    if (activeProgress === "WAITING" && activeLegDepSec !== null) {
      cleanupActiveTripAlarms(activeTripId);
      armedArrivalKeyRef.current = null;
      const clockSec = toServiceClock(new Date(serverNowMs())).timeSec;
      const leadRemainingSec = activeLegDepSec - clockSec;
      const boardingAttemptKey = `${activeTripId}:${activeLegTripId}:${activeLegOrigin}:${pushAllowed ? 1 : 0}`;

      if (
        pushAllowed &&
        leadRemainingSec > BOARDING_LEAD_SEC &&
        attemptedBoardingKeyRef.current !== boardingAttemptKey
      ) {
        attemptedBoardingKeyRef.current = boardingAttemptKey;
        const cur = boardingPushRef.current;
        if (!cur || cur.tripId !== activeLegTripId || cur.stationId !== activeLegOrigin) {
          if (cur) cancelBoardingPush();
          const token = {
            id: null as string | null,
            tripId: activeLegTripId,
            stationId: activeLegOrigin,
            pending: true,
          };
          boardingPushRef.current = token;
          void registerAlarmPush(
            {
              tripId: activeLegTripId,
              stationId: activeLegOrigin,
              kind: "boarding",
              leadMinutes: BOARDING_PUSH_LEAD_MIN,
              platformCode: activeLegPlatform ?? undefined,
              returnPath: "trip",
              lineId: activeLegLineId ?? "",
              headsign: activeLegHeadsign ?? "destination",
              serviceDate: activeServiceDate ?? undefined,
              arrivalSec: activeLegDepSec,
            },
            { requestPermission: false },
          ).then((reg) => {
            if (boardingPushRef.current === token) {
              if (reg) {
                token.id = reg.id;
                token.pending = false;
              } else {
                boardingPushRef.current = null;
              }
            } else if (reg) {
              // Superseded before registration resolved — clean up immediately.
              void unregisterAlarmPush({ id: reg.id, tripId: activeLegTripId, kind: "boarding" });
            }
          });
        }
      }
      return;
    }

    // 2. Boarded / Arrival prompt -> cancel boarding push, arm exit StopAlarm tagged with sourceActiveTripId
    if (activeProgress === "BOARDED" || activeProgress === "ARRIVAL_PROMPT") {
      cancelBoardingPush();
      attemptedBoardingKeyRef.current = null;
      cleanupActiveTripAlarms(activeTripId, activeLegTripId);

      const arrivalKey = `${activeTripId}:${activeLegTripId}:${activeLegDest}:${defaultAlarmLeadMin}`;
      const existing = stopAlarmsRef.current.find(
        (a) =>
          a.tripId === activeLegTripId &&
          a.sourceActiveTripId === activeTripId &&
          (a.state === "ARMED" || a.state === "FIRED"),
      );
      if (!existing && armedArrivalKeyRef.current !== arrivalKey && activeLegArrSec !== null) {
        armedArrivalKeyRef.current = arrivalKey;
        armStopAlarm(
          {
            tripId: activeLegTripId,
            lineId: activeLegLineId ?? "",
            headsign: activeLegHeadsign ?? "destination",
            stationId: activeLegDest,
            leadMinutes: defaultAlarmLeadMin,
            arrivalSec: activeLegArrSec,
            delaySec: activeLegDelaySec,
            alarmSec: activeLegArrSec - defaultAlarmLeadMin * 60,
            serviceDate: activeServiceDate ?? undefined,
            sourceActiveTripId: activeTripId,
            returnPath: "trip",
          },
          { silent: true },
        );
        if (pushAllowed) {
          void registerAlarmPush(
            {
              tripId: activeLegTripId,
              stationId: activeLegDest,
              kind: "arrival",
              leadMinutes: defaultAlarmLeadMin,
              returnPath: "trip",
              lineId: activeLegLineId ?? "",
              headsign: activeLegHeadsign ?? "destination",
              serviceDate: activeServiceDate ?? undefined,
              arrivalSec: activeLegArrSec,
            },
            { requestPermission: false },
          ).then((reg) => {
            if (!reg) return;
            const stillOwned = stopAlarmsRef.current.some(
              (a) => a.tripId === activeLegTripId && a.sourceActiveTripId === activeTripId,
            );
            if (stillOwned) {
              updateStopAlarm(activeLegTripId, (cur) => ({ ...cur, pushRegistrationId: reg.id }));
            } else {
              void unregisterAlarmPush({ id: reg.id, tripId: activeLegTripId, kind: "arrival" });
            }
          });
        }
      }
      return;
    }

    // 3. Recovery / Missed / No service -> clear stale auto alarms
    if (
      activeProgress === "MISSED" ||
      activeProgress === "MISSED_STOP" ||
      activePlanStatus === "NO_SERVICE_REMAINING"
    ) {
      cancelBoardingPush();
      cleanupActiveTripAlarms(activeTripId);
      attemptedBoardingKeyRef.current = null;
      armedArrivalKeyRef.current = null;
    }
  }, [
    activeAutoAlarm,
    activeLegArrSec,
    activeLegDelaySec,
    activeLegDepSec,
    activeLegDest,
    activeLegHeadsign,
    activeLegLineId,
    activeLegOrigin,
    activeLegPlatform,
    activeLegTripId,
    activePlanStatus,
    activeProgress,
    activeServiceDate,
    activeTripId,
    armStopAlarm,
    cancelBoardingPush,
    cleanupActiveTripAlarms,
    defaultAlarmLeadMin,
    isRunning,
    notificationPrefs.enabled,
    notificationPrefs.stopAlarms,
    updateStopAlarm,
  ]);

  const startTrip = useCallback(
    (itinerary: TripItinerary, fareCategory?: FareCategoryKey) => {
      const prev = activeTripRef.current;
      if (prev) {
        cancelBoardingPush();
        cleanupActiveTripAlarms(prev.id);
      }
      const now = serverNowMs();
      const session = createActiveTripSession({
        id: generateActiveTripId(),
        itinerary,
        fareCategory: fareCategory ?? prefFareCategory,
        startedAtMs: now,
        autoAlarmEnabled: true,
        now: new Date(now),
      });
      setChangedFields({});
      setActiveDisruption(null);
      commitSession(session);
    },
    [cancelBoardingPush, cleanupActiveTripAlarms, commitSession, prefFareCategory],
  );

  const markBoarded = useCallback(() => {
    const cur = activeTripRef.current;
    if (!cur) return;
    commitSession(markActiveTripBoarded(cur, serverNowMs()));
  }, [commitSession]);

  const undoBoarded = useCallback(() => {
    const cur = activeTripRef.current;
    if (!cur) return;
    cleanupActiveTripAlarms(cur.id);
    commitSession(undoActiveTripBoarded(cur, serverNowMs()));
  }, [cleanupActiveTripAlarms, commitSession]);

  const markMissed = useCallback(async () => {
    const cur = activeTripRef.current;
    if (!cur) return;
    cancelBoardingPush();
    cleanupActiveTripAlarms(cur.id);
    const engine = await loadOfflineEngine();
    const { overlay } = await resolveOverlayForAction();
    const latest = activeTripRef.current;
    if (!latest || latest.id !== cur.id) return;
    const next = engine.markActiveTripMissedOffline(overlay, latest, serverNowMs());
    commitSession(next);
    setChangedFields({ route: true, departureTime: true, arrivalTime: true });
    setChangeTriggerKey((k) => k + 1);
  }, [cancelBoardingPush, cleanupActiveTripAlarms, commitSession, resolveOverlayForAction]);

  const undoMissed = useCallback(() => {
    const cur = activeTripRef.current;
    if (!cur) return;
    commitSession(undoActiveTripMissed(cur, serverNowMs()));
  }, [commitSession]);

  const skipTrain = useCallback(async () => {
    const cur = activeTripRef.current;
    if (!cur) return;
    cancelBoardingPush();
    cleanupActiveTripAlarms(cur.id);
    const engine = await loadOfflineEngine();
    const { overlay } = await resolveOverlayForAction();
    const latest = activeTripRef.current;
    if (!latest || latest.id !== cur.id) return;
    const next = engine.skipActiveTripTrainOffline(overlay, latest, serverNowMs());
    commitSession(next);
    setChangedFields({ route: true, departureTime: true, arrivalTime: true });
    setChangeTriggerKey((k) => k + 1);
  }, [cancelBoardingPush, cleanupActiveTripAlarms, commitSession, resolveOverlayForAction]);

  const undoTransfer = useCallback(() => {
    const cur = activeTripRef.current;
    if (!cur) return;
    cancelBoardingPush();
    commitSession(undoActiveTripTransfer(cur, serverNowMs()));
  }, [cancelBoardingPush, commitSession]);

  const markArrived = useCallback(async (): Promise<RideLogEntry | null> => {
    const cur = activeTripRef.current;
    if (!cur) return null;
    cancelBoardingPush();
    cleanupActiveTripAlarms(cur.id);
    const engine = await loadOfflineEngine();
    const now = serverNowMs();
    const latest = activeTripRef.current;
    if (!latest || latest.id !== cur.id) return null;
    let next = engine.markActiveTripArrivedOffline(latest, now);
    const receipt = engine.buildSoloRideReceiptOffline(next, "arrived", now);
    if (receipt) {
      upsertRideLogEntry(receipt);
      next = { ...next, savedReceiptId: receipt.id };
    }
    commitSession(next);
    return receipt;
  }, [cancelBoardingPush, cleanupActiveTripAlarms, commitSession]);

  const markMissedStop = useCallback(async () => {
    const cur = activeTripRef.current;
    if (!cur) return;
    cleanupActiveTripAlarms(cur.id);
    const engine = await loadOfflineEngine();
    const { overlay } = await resolveOverlayForAction();
    const latest = activeTripRef.current;
    if (!latest || latest.id !== cur.id) return;
    commitSession(engine.markActiveTripMissedStopOffline(overlay, latest, serverNowMs()));
  }, [cleanupActiveTripAlarms, commitSession, resolveOverlayForAction]);

  const changeDestination = useCallback(
    async (stationId: StationId) => {
      const cur = activeTripRef.current;
      if (!cur || stationId === cur.destinationStationId) return;
      cancelBoardingPush();
      cleanupActiveTripAlarms(cur.id);
      const engine = await loadOfflineEngine();
      const { overlay } = await resolveOverlayForAction();
      const latest = activeTripRef.current;
      if (!latest || latest.id !== cur.id) return;
      const next = engine.changeActiveTripDestinationOffline(overlay, latest, stationId, serverNowMs());
      commitSession(next);
      setChangedFields({ route: true, arrivalTime: true });
      setChangeTriggerKey((k) => k + 1);
      showToast(`Destination changed to ${getStationName(stationId)}`);
    },
    [cancelBoardingPush, cleanupActiveTripAlarms, commitSession, resolveOverlayForAction, showToast],
  );

  const replanAroundDisruption = useCallback(async () => {
    const cur = activeTripRef.current;
    if (!cur) return;
    cancelBoardingPush();
    cleanupActiveTripAlarms(cur.id);
    const engine = await loadOfflineEngine();
    const { overlay } = await resolveOverlayForAction();
    const latest = activeTripRef.current;
    if (!latest || latest.id !== cur.id) return;
    const avoidStations = activeDisruption?.stationIds;
    const next = engine.markActiveTripMissedOffline(overlay, latest, serverNowMs(), {
      ...(avoidStations && avoidStations.length > 0
        ? { avoidTransferStations: avoidStations, avoidElevatorOutages: true }
        : {}),
    });
    commitSession(next);
    setChangedFields({ route: true, departureTime: true, arrivalTime: true });
    setChangeTriggerKey((k) => k + 1);
    setActiveDisruption(null);
  }, [activeDisruption, cancelBoardingPush, cleanupActiveTripAlarms, commitSession, resolveOverlayForAction]);

  const toggleAutoAlarm = useCallback(
    (enabled?: boolean) => {
      const cur = activeTripRef.current;
      if (!cur) return;
      const next = toggleActiveTripAutoAlarm(cur, enabled);
      if (!next.autoAlarmEnabled) {
        cancelBoardingPush();
        cleanupActiveTripAlarms(cur.id);
      }
      commitSession(next);
    },
    [cancelBoardingPush, cleanupActiveTripAlarms, commitSession],
  );

  const endTrip = useCallback(
    async (opts: { savePartial: boolean }): Promise<RideLogEntry | null> => {
      const cur = activeTripRef.current;
      if (!cur) return null;
      cancelBoardingPush();
      cleanupActiveTripAlarms(cur.id);
      let receipt: RideLogEntry | null = null;
      if (opts.savePartial) {
        const engine = await loadOfflineEngine();
        receipt = engine.buildSoloRideReceiptOffline(cur, "ended-early", serverNowMs());
        if (receipt) {
          upsertRideLogEntry(receipt);
          showToast("Saved partial ride to logbook");
        }
      }
      setUpcomingStops([]);
      setActiveDisruption(null);
      commitSession(null);
      return receipt;
    },
    [cancelBoardingPush, cleanupActiveTripAlarms, commitSession, showToast],
  );

  const dismissCompleted = useCallback(() => {
    const cur = activeTripRef.current;
    if (cur) {
      cancelBoardingPush();
      cleanupActiveTripAlarms(cur.id);
    }
    setUpcomingStops([]);
    setActiveDisruption(null);
    commitSession(null);
  }, [cancelBoardingPush, cleanupActiveTripAlarms, commitSession]);

  const hasActiveSoloTrip = Boolean(hydrated && activeTrip && activeTrip.planStatus !== "COMPLETED");

  const value = useMemo<ActiveTripContextValue>(
    () => ({
      hydrated,
      activeTrip,
      hasActiveSoloTrip,
      changedFields,
      changeTriggerKey,
      upcomingStops,
      isEstimated,
      activeDisruption,
      startTrip,
      markBoarded,
      undoBoarded,
      markMissed,
      undoMissed,
      skipTrain,
      undoTransfer,
      markArrived,
      markMissedStop,
      changeDestination,
      replanAroundDisruption,
      toggleAutoAlarm,
      endTrip,
      dismissCompleted,
    }),
    [
      activeDisruption,
      activeTrip,
      changeDestination,
      changeTriggerKey,
      changedFields,
      dismissCompleted,
      endTrip,
      hasActiveSoloTrip,
      hydrated,
      isEstimated,
      markArrived,
      markBoarded,
      markMissed,
      markMissedStop,
      replanAroundDisruption,
      skipTrain,
      startTrip,
      toggleAutoAlarm,
      undoBoarded,
      undoMissed,
      undoTransfer,
      upcomingStops,
    ],
  );

  return <ActiveTripContext.Provider value={value}>{children}</ActiveTripContext.Provider>;
}

const IDLE_ACTIVE_TRIP_CONTEXT: ActiveTripContextValue = {
  hydrated: true,
  activeTrip: null,
  hasActiveSoloTrip: false,
  changedFields: {},
  changeTriggerKey: 0,
  upcomingStops: [],
  isEstimated: false,
  activeDisruption: null,
  startTrip: () => {},
  markBoarded: () => {},
  undoBoarded: () => {},
  markMissed: async () => {},
  undoMissed: () => {},
  skipTrain: async () => {},
  undoTransfer: () => {},
  markArrived: async () => null,
  markMissedStop: async () => {},
  changeDestination: async () => {},
  replanAroundDisruption: async () => {},
  toggleAutoAlarm: () => {},
  endTrip: async () => null,
  dismissCompleted: () => {},
};

export function useActiveTrip(): ActiveTripContextValue {
  return useContext(ActiveTripContext) ?? IDLE_ACTIVE_TRIP_CONTEXT;
}
