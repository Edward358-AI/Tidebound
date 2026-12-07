"use client";

import type { StationId } from "@tidebound/bart-data";
import {
  toServiceClock,
  type OverrideTrainCandidate,
  type SyncCarPosition,
  type SyncPadding,
  type SyncPriority,
} from "@tidebound/bart-math";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import {
  ApiError,
  cancelSyncChangeRequest,
  createSyncChangeRequest,
  createSyncSession,
  endSyncSession,
  fetchOverrideTrains,
  getSyncSession,
  isOfflineError,
  joinSyncSession,
  nudgeSyncRider,
  planSyncSession,
  removeSyncRider,
  resolveSyncChangeRequest,
  submitSyncRiderProgress,
  transferSyncHost,
  updateSyncRider,
  updateSyncSession,
  type SyncRiderProgressAction,
} from "@/lib/api";
import { getStationName, stationById } from "@/lib/bart-static";
import { formatClockTime, formatShareCode } from "@/lib/format";
import { useLiveData } from "@/lib/live-data";
import {
  clearStoredSyncSession,
  readStoredSyncSession,
  writeStoredSyncSession,
} from "@/lib/offline-store";
import { readSpaSlice, subscribeSpaStateReset, writeSpaSlice } from "@/lib/page-state";
import { usePreferences } from "@/lib/preferences";
import { detectPushEnvironment, registerSyncPush, unregisterSyncPush } from "@/lib/push";
import { getRealtimeSocket, subscribeSyncSession } from "@/lib/realtime";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { serverNowMs } from "@/lib/server-clock";
import {
  didLocalTrainChange,
  diffItineraryFields,
  formatArrivalCountdown,
  formatBoardingCountdown,
  pickLocalRiderPlan,
} from "@/lib/sync-perspective";
import {
  enqueueSyncProgress,
  flushSyncProgressQueue,
  removeSyncProgressEntry,
} from "@/lib/sync-progress-queue";
import {
  clearStoredRiderCredentials,
  readStoredRiderId,
  readStoredRiderToken,
  writeStoredRiderCredentials,
} from "@/lib/sync-storage";
import type { SyncSession } from "@/lib/types";
import {
  clearSyncAlertOverrides,
  readSyncAlertOverrides,
  resolveEffectiveSyncCategories,
} from "@/lib/upcoming-alerts";
import { useSyncAvailabilityCheck } from "@/lib/use-sync-check";

export const NEXUS_CHANGE_COOLDOWN_MS = 30_000;

export const BUFFER_PRESETS: ReadonlyArray<{
  label: string;
  minMinutes: number;
  maxMinutes: number;
}> = [
  { label: "Tight · 2–5m", minMinutes: 2, maxMinutes: 5 },
  { label: "Default · 5–8m", minMinutes: 5, maxMinutes: 8 },
  { label: "Relaxed · 5–15m", minMinutes: 5, maxMinutes: 15 },
  { label: "Flexible · 0–20m", minMinutes: 0, maxMinutes: 20 },
];

export function encodeCarPosition(car: SyncCarPosition | null | undefined): string {
  if (!car) return "";
  return car.mode === "zone" ? `zone:${car.value}` : `car:${car.car}`;
}

export function decodeCarPosition(value: string, totalCars: number | null): SyncCarPosition | null {
  if (value === "zone:front" || value === "zone:middle" || value === "zone:back") {
    return { mode: "zone", value: value.slice(5) as "front" | "middle" | "back" };
  }
  if (value.startsWith("car:") && totalCars) {
    const car = Number(value.slice(4));
    if (Number.isInteger(car) && car >= 1 && car <= totalCars) {
      return { mode: "car", car, totalCars };
    }
  }
  return null;
}

export function mergeByRevision(cur: SyncSession | null, next: SyncSession): SyncSession {
  if (cur && cur.code === next.code && next.revision < cur.revision) {
    return cur;
  }
  return next;
}

export interface SyncCountdownState {
  label?: string;
  minutes?: number | null;
  targetTimeSec?: number;
  countdownKind?: "departure" | "arrival";
  headlineOverride?: string;
  subtitle: string;
  titleText: string;
}

/**
 * Owns Train Sync room state, draft persistence, socket subscription & reconnection,
 * offline check-in queue replay, Web Push registration, derived itinerary memos,
 * and all REST action handlers for `/sync/[code]`.
 */
export function useSyncRoom(code: string) {
  const router = useRouter();
  const { hydrated, notificationPrefs, showToast, setActiveSync, clearActiveSync } =
    usePreferences();
  const { reportSnapshot, offline, setOffline } = useLiveData();
  const [coarseNowMs, setCoarseNowMs] = useState(() =>
    typeof window !== "undefined" ? serverNowMs() : 0,
  );
  const applySnapshot = useCallback(
    (snapshot: Parameters<typeof reportSnapshot>[0]) => {
      reportSnapshot(snapshot);
      setCoarseNowMs(serverNowMs());
    },
    [reportSnapshot],
  );
  const [socketDisconnected, setSocketDisconnected] = useState(false);

  const normalized = code.trim().toUpperCase();
  const [session, setSession] = useState<SyncSession | null>(null);
  const sessionRef = useRef<SyncSession | null>(null);
  sessionRef.current = session;
  const [loading, setLoading] = useState(true);
  const [myRiderId, setMyRiderId] = useState<string | null>(null);
  const [myRiderToken, setMyRiderToken] = useState<string | null>(null);
  const myRiderIdRef = useRef<string | null>(null);
  myRiderIdRef.current = myRiderId;
  const myRiderTokenRef = useRef<string | null>(null);
  myRiderTokenRef.current = myRiderToken;
  const [triggerKey, setTriggerKey] = useState(0);
  const [terminatedMessage, setTerminatedMessage] = useState<string | null>(null);
  const [expiredRoom, setExpiredRoom] = useState(false);
  const [progressBusy, setProgressBusy] = useState(false);
  const [nudgeBusyRiderId, setNudgeBusyRiderId] = useState<string | null>(null);
  const [incomingNudgeFrom, setIncomingNudgeFrom] = useState<string | null>(null);
  const lastTransferPromptRef = useRef<string | null>(null);
  const [readyBusy, setReadyBusy] = useState(false);
  const [carBusy, setCarBusy] = useState(false);
  const [returnBusy, setReturnBusy] = useState(false);

  // Join form for non-riders (supports joining 2..5 rider rooms in progress unless locked/full)
  const [joinOrigin, setJoinOrigin] = useState<StationId | null>(null);
  const [joinName, setJoinName] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [isParticipant, setIsParticipant] = useState(SAMPLE_DATA_ONLY);
  const [watchOnly, setWatchOnly] = useState(false);
  const [roomDraftRestored, setRoomDraftRestored] = useState(false);

  useEffect(() => {
    if (!roomDraftRestored || SAMPLE_DATA_ONLY || !normalized) return;
    const prev = readSpaSlice("syncRoom")?.byCode ?? {};
    writeSpaSlice("syncRoom", {
      byCode: {
        ...prev,
        [normalized]: { joinOrigin, joinName, watchOnly },
      },
    });
  }, [joinName, joinOrigin, normalized, roomDraftRestored, watchOnly]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        setJoinOrigin(null);
        setJoinName("");
        setWatchOnly(false);
      }),
    [],
  );

  // Inline self-edit & host/rider controls (Slice B)
  const [editingSelf, setEditingSelf] = useState(false);
  const [editOrigin, setEditOrigin] = useState<StationId | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [actionBusyRiderId, setActionBusyRiderId] = useState<string | null>(null);
  const [hostControlsOpen, setHostControlsOpen] = useState(false);
  const [hostDestInput, setHostDestInput] = useState<StationId | null>(null);
  const [nexusControlsOpen, setNexusControlsOpen] = useState(false);
  const [hostNexusInput, setHostNexusInput] = useState<StationId | null>(null);
  const [hostBusy, setHostBusy] = useState(false);
  const [bufferModalOpen, setBufferModalOpen] = useState(false);
  const [bufferMinInput, setBufferMinInput] = useState("5");
  const [bufferMaxInput, setBufferMaxInput] = useState("8");
  const [bufferError, setBufferError] = useState<string | null>(null);
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestDest, setSuggestDest] = useState<StationId | null>(null);
  const [suggestBusy, setSuggestBusy] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [overrideModalOpen, setOverrideModalOpen] = useState(false);
  const [overrideTrains, setOverrideTrains] = useState<OverrideTrainCandidate[]>([]);
  const [overrideStationId, setOverrideStationId] = useState<StationId | null>(null);
  const [overrideLoading, setOverrideLoading] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [overrideBusyTripId, setOverrideBusyTripId] = useState<string | null>(null);

  const closeBufferModal = useCallback(() => {
    setBufferModalOpen(false);
  }, []);

  const closeOverrideModal = useCallback(() => {
    if (overrideBusyTripId !== null) return;
    setOverrideModalOpen(false);
  }, [overrideBusyTripId]);

  const isRecognizedRider = Boolean(
    session && myRiderId && session.riders.some((r) => r.id === myRiderId),
  );

  const commitSessionResponse = (
    res: { session: SyncSession; snapshot: Parameters<typeof reportSnapshot>[0] },
    opts?: { diffFields?: boolean; trigger?: boolean },
  ) => {
    applySnapshot(res.snapshot);
    setSession((cur) => {
      const base = mergeByRevision(cur, res.session);
      const next =
        opts?.diffFields && base === res.session
          ? {
              ...res.session,
              changedFields: diffItineraryFields(
                cur?.itinerary,
                res.session.itinerary,
                myRiderIdRef.current,
              ),
            }
          : base;
      sessionRef.current = next;
      writeStoredSyncSession(next);
      return next;
    });
    if (opts?.trigger) {
      setTriggerKey((k) => k + 1);
    }
  };

  useEffect(() => {
    if (SAMPLE_DATA_ONLY) return;
    setCoarseNowMs(serverNowMs());
    const timer = window.setInterval(() => setCoarseNowMs(serverNowMs()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (SAMPLE_DATA_ONLY || !hydrated || !isRecognizedRider || !session?.code) return;
    if (
      !notificationPrefs.enabled ||
      (!notificationPrefs.syncCritical && !notificationPrefs.syncUpdates)
    ) {
      return;
    }
    const env = detectPushEnvironment();
    if (
      env === "supported" &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      const effective = resolveEffectiveSyncCategories(
        notificationPrefs,
        readSyncAlertOverrides(normalized),
      );
      if (effective.critical || effective.updates || effective.boarding || effective.transfer) {
        void registerSyncPush(normalized, myRiderId, {
          requestPermission: false,
          syncCategories: effective,
        });
      }
    }
  }, [
    hydrated,
    isRecognizedRider,
    myRiderId,
    normalized,
    notificationPrefs.enabled,
    notificationPrefs.syncCritical,
    notificationPrefs.syncUpdates,
    session?.code,
  ]);

  useEffect(() => {
    if (SAMPLE_DATA_ONLY) {
      let cancelled = false;
      void import("@/lib/mock-data").then((m) => {
        if (cancelled) return;
        setSession(m.MOCK_SYNC_SESSIONS[normalized] ?? null);
        setLoading(false);
        setIsParticipant(true);
        setTriggerKey((k) => k + 1);
      });
      return () => {
        cancelled = true;
      };
    }

    const storedRider = readStoredRiderId(normalized);
    const storedToken = readStoredRiderToken(normalized);
    const cached = readStoredSyncSession(normalized);
    const hasFreshCache = Boolean(cached && cached.expiresAtMs > Date.now());
    const savedDraft = readSpaSlice("syncRoom")?.byCode?.[normalized];
    setJoinOrigin(
      savedDraft?.joinOrigin && stationById.has(savedDraft.joinOrigin)
        ? savedDraft.joinOrigin
        : null,
    );
    setJoinName(typeof savedDraft?.joinName === "string" ? savedDraft.joinName : "");
    setWatchOnly(Boolean(savedDraft?.watchOnly));
    setRoomDraftRestored(true);
    setEditingSelf(false);
    setHostControlsOpen(false);
    setNexusControlsOpen(false);
    setBufferModalOpen(false);
    setOverrideModalOpen(false);
    setConfirmEndOpen(false);
    setRoomSettingsOpen(false);
    setSuggestOpen(false);
    setIncomingNudgeFrom(null);
    setMyRiderId(storedRider);
    setMyRiderToken(storedToken);
    myRiderIdRef.current = storedRider;
    myRiderTokenRef.current = storedToken;
    if (hasFreshCache && cached) {
      sessionRef.current = cached;
      setSession(cached);
      setIsParticipant(Boolean(storedRider && cached.riders.some((r) => r.id === storedRider)));
      setLoading(false);
    } else {
      sessionRef.current = null;
      setSession(null);
      setLoading(true);
    }
    setJoinError(null);
    setTerminatedMessage(null);
    setExpiredRoom(false);

    let replaying = false;
    const replayOfflineQueue = () => {
      const token = myRiderTokenRef.current;
      if (!token || replaying) return;
      replaying = true;
      void flushSyncProgressQueue(normalized, async (entry) => {
        try {
          const res = await submitSyncRiderProgress(entry.code, entry.riderId, token, {
            action: entry.action,
            tripId: entry.tripId,
          });
          applySnapshot(res.snapshot);
          setSession((cur) => {
            const next = mergeByRevision(cur, res.session);
            sessionRef.current = next;
            writeStoredSyncSession(next);
            return next;
          });
          return "sent";
        } catch (err) {
          if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
            return "drop";
          }
          return "retry";
        }
      })
        .then((count) => {
          if (count > 0) {
            showToast("Synced queued check-in");
          }
        })
        .finally(() => {
          replaying = false;
        });
    };

    let cancelled = false;
    const controller = new AbortController();

    void getSyncSession(normalized, { signal: controller.signal })
      .then((res) => {
        if (cancelled) return;
        const curSession = sessionRef.current;
        if (
          curSession &&
          curSession.code === res.session.code &&
          res.session.revision < curSession.revision
        ) {
          setLoading(false);
          return;
        }
        applySnapshot(res.snapshot);
        setSession((cur) => {
          const next = mergeByRevision(cur, res.session);
          sessionRef.current = next;
          writeStoredSyncSession(next);
          return next;
        });
        const activeRiderId = myRiderIdRef.current;
        const recognized = Boolean(
          activeRiderId && res.session.riders.some((r) => r.id === activeRiderId),
        );
        if (recognized) {
          setActiveSync(res.session.code, res.session.expiresAtMs);
          replayOfflineQueue();
        } else if (activeRiderId) {
          clearActiveSync(normalized);
          clearStoredRiderCredentials(normalized);
          setMyRiderId(null);
          setMyRiderToken(null);
          myRiderIdRef.current = null;
          myRiderTokenRef.current = null;
        }
        setIsParticipant(recognized);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          const hadLocalRoom = Boolean(myRiderIdRef.current || readStoredSyncSession(normalized));
          clearActiveSync(normalized);
          clearStoredRiderCredentials(normalized);
          clearStoredSyncSession(normalized);
          sessionRef.current = null;
          setExpiredRoom(hadLocalRoom);
          setSession(null);
          setLoading(false);
          return;
        }
        setOffline(true);
        const cached = readStoredSyncSession(normalized);
        if (cached) {
          sessionRef.current = cached;
          setSession(cached);
          const activeRiderId = myRiderIdRef.current;
          const recognized = Boolean(
            activeRiderId && cached.riders.some((r) => r.id === activeRiderId),
          );
          setIsParticipant(recognized);
        } else {
          sessionRef.current = null;
          setSession(null);
        }
        setLoading(false);
      });

    const socket = getRealtimeSocket();
    const onDisconnect = () => setSocketDisconnected(true);
    const onConnect = () => {
      setSocketDisconnected(false);
      replayOfflineQueue();
    };
    socket?.on("disconnect", onDisconnect);
    socket?.on("connect_error", onDisconnect);
    socket?.on("connect", onConnect);
    if (typeof window !== "undefined") {
      window.addEventListener("online", replayOfflineQueue);
    }

    const unsub = subscribeSyncSession(normalized, {
      onConnect: socket ? undefined : onConnect,
      onDisconnect: socket ? undefined : onDisconnect,
      onState: (payload) => {
        if (cancelled) return;
        setSocketDisconnected(false);
        applySnapshot(payload.snapshot);
        setSession((cur) => {
          const next = mergeByRevision(cur, payload.session);
          sessionRef.current = next;
          writeStoredSyncSession(next);
          return next;
        });
        const activeRiderId = myRiderIdRef.current;
        if (activeRiderId && !payload.session.riders.some((r) => r.id === activeRiderId)) {
          clearActiveSync(normalized);
          clearStoredRiderCredentials(normalized);
          setMyRiderId(null);
          setMyRiderToken(null);
          myRiderIdRef.current = null;
          myRiderTokenRef.current = null;
          setIsParticipant(false);
        }
        setLoading(false);
      },
      onUpdate: (payload) => {
        if (cancelled) return;
        setSocketDisconnected(false);
        applySnapshot(payload.snapshot);

        if (payload.event === "ROOM_ENDED") {
          clearActiveSync(normalized);
          clearStoredRiderCredentials(normalized);
          clearStoredSyncSession(normalized);
          sessionRef.current = null;
          setSession(null);
          setTerminatedMessage(payload.changeSummary ?? "This sync was ended by the host.");
          return;
        }

        if (
          payload.event === "RIDER_KICKED" &&
          payload.kickedRiderId &&
          payload.kickedRiderId === myRiderIdRef.current
        ) {
          clearActiveSync(normalized);
          clearStoredRiderCredentials(normalized);
          clearStoredSyncSession(normalized);
          myRiderIdRef.current = null;
          myRiderTokenRef.current = null;
          setMyRiderId(null);
          setMyRiderToken(null);
          setIsParticipant(false);
          setTerminatedMessage(
            payload.kickedByLabel
              ? `You were removed from this sync by ${payload.kickedByLabel}.`
              : "You were removed from this sync.",
          );
          return;
        }

        // DESIGN.md §10.8: quiet ADJUSTED suppression under 60s when the plan itself didn't change.
        if (
          payload.event === "ADJUSTED" &&
          !payload.planChanged &&
          (payload.maxTimeShiftSec ?? 0) < 60
        ) {
          setSession((cur) => {
            if (!cur || cur.code !== payload.session.code) return payload.session;
            if (payload.session.revision < cur.revision) return cur;
            const next = {
              ...payload.session,
              status: cur.status,
              planChanged: cur.planChanged,
              itinerary: payload.itinerary ?? payload.session.itinerary,
              changedFields: cur.changedFields,
            };
            sessionRef.current = next;
            writeStoredSyncSession(next);
            return next;
          });
          return;
        }

        if (payload.event === "BROKEN") {
          setSession((cur) => {
            if (
              cur &&
              cur.code === payload.session.code &&
              payload.session.revision < cur.revision
            ) {
              return cur;
            }
            const next = {
              ...payload.session,
              itinerary: payload.brokenItinerary ?? cur?.itinerary ?? null,
              brokenReplacementItinerary: payload.itinerary ?? null,
              lastBreakReasons: payload.reasons ?? payload.session.lastBreakReasons,
            };
            sessionRef.current = next;
            writeStoredSyncSession(next);
            return next;
          });
          setTriggerKey((k) => k + 1);
          return;
        }

        setSession((cur) => {
          if (cur && cur.code === payload.session.code && payload.session.revision < cur.revision) {
            return cur;
          }
          const changedFields = diffItineraryFields(
            cur?.code === payload.session.code ? cur.itinerary : undefined,
            payload.itinerary,
            myRiderIdRef.current,
          );
          const next = {
            ...payload.session,
            planChanged: payload.planChanged
              ? didLocalTrainChange(
                  cur?.code === payload.session.code ? cur.itinerary : undefined,
                  payload.itinerary,
                  myRiderIdRef.current,
                )
              : payload.session.status === "ADJUSTED"
                ? cur?.planChanged
                : undefined,
            maxTimeShiftSec: payload.maxTimeShiftSec,
            changedFields,
          };
          sessionRef.current = next;
          writeStoredSyncSession(next);
          return next;
        });
        if (payload.nudgedRiderId && payload.nudgedRiderId === myRiderIdRef.current) {
          setIncomingNudgeFrom(payload.nudgedByLabel ?? "Host");
        }
        if (
          payload.event === "CHANGE_REQUEST_RESOLVED" &&
          payload.changeSummary &&
          myRiderIdRef.current &&
          sessionRef.current?.hostRiderId !== myRiderIdRef.current
        ) {
          showToast(payload.changeSummary);
        }
        setTriggerKey((k) => k + 1);
      },
      onError: () => {
        if (cancelled) return;
        const hadLocalRoom = Boolean(myRiderIdRef.current || readStoredSyncSession(normalized));
        clearActiveSync(normalized);
        clearStoredRiderCredentials(normalized);
        clearStoredSyncSession(normalized);
        sessionRef.current = null;
        setExpiredRoom(hadLocalRoom);
        setSession(null);
        setLoading(false);
      },
    });

    return () => {
      cancelled = true;
      controller.abort();
      socket?.off("disconnect", onDisconnect);
      socket?.off("connect_error", onDisconnect);
      socket?.off("connect", onConnect);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", replayOfflineQueue);
      }
      unsub();
    };
  }, [applySnapshot, clearActiveSync, normalized, setActiveSync, setOffline, showToast]);

  const activeItinerary = useMemo(
    () =>
      session?.status === "BROKEN" && session.brokenReplacementItinerary
        ? session.brokenReplacementItinerary
        : (session?.itinerary ?? null),
    [session],
  );

  const myRider = useMemo(
    () => (myRiderId ? (session?.riders.find((r) => r.id === myRiderId) ?? null) : null),
    [myRiderId, session],
  );

  const localRiderPlan = useMemo(
    () => pickLocalRiderPlan(activeItinerary, myRiderId),
    [activeItinerary, myRiderId],
  );

  const nowSec = useMemo(
    () =>
      SAMPLE_DATA_ONLY
        ? MOCK_NOW_SEC
        : coarseNowMs > 0
          ? toServiceClock(new Date(coarseNowMs)).timeSec
          : null,
    [coarseNowMs],
  );

  const displayRider = useMemo(
    () => localRiderPlan ?? activeItinerary?.riders[0] ?? null,
    [activeItinerary, localRiderPlan],
  );

  const displayLegIdx = useMemo(
    () =>
      localRiderPlan
        ? Math.min(
            Math.max(0, myRider?.activeLegIndex ?? 0),
            Math.max(0, (displayRider?.legs.length ?? 1) - 1),
          )
        : 0,
    [displayRider, localRiderPlan, myRider?.activeLegIndex],
  );

  const activeLeg = useMemo(() => {
    const legs = displayRider?.legs ?? [];
    if (legs.length === 0) return undefined;
    return legs[displayLegIdx] ?? legs[0];
  }, [displayLegIdx, displayRider]);

  const boardInMinutes = useMemo(() => {
    if (!displayRider || nowSec === null) return null;
    const depSec = activeLeg?.departureSec ?? displayRider.departureSec;
    return Math.max(1, Math.round((depSec - nowSec) / 60));
  }, [activeLeg, displayRider, nowSec]);

  const countdownState = useMemo<SyncCountdownState | null>(() => {
    if (!session || session.status === "WAITING" || session.status === "PAUSED") return null;
    if (session.status === "COMPLETED" && !myRider) return null;
    if (!displayRider || !activeLeg) {
      if (myRider?.progress === "ARRIVED" || myRider?.progress === "LIKELY_ARRIVED") {
        return {
          headlineOverride: "Arrived",
          subtitle: getStationName(
            session.destination ??
              activeItinerary?.destination ??
              activeItinerary?.meetStationId ??
              myRider.origin,
          ),
          titleText: "Arrived",
        };
      }
      return null;
    }

    const progress = myRider?.progress;
    const legs = displayRider.legs;
    const hasMoreLegs = displayLegIdx < legs.length - 1;

    if (progress === "BOARDED") {
      const etaMin =
        nowSec !== null ? Math.max(1, Math.round((activeLeg.arrivalSec - nowSec) / 60)) : null;
      if (hasMoreLegs) {
        const nextLeg = legs[displayLegIdx + 1];
        const subtitle = `Get off at ${getStationName(activeLeg.destinationStationId)}${
          nextLeg?.originPlatformCode ? ` · Next: Platform ${nextLeg.originPlatformCode}` : ""
        }`;
        return {
          label: "Transfer in",
          minutes: etaMin,
          targetTimeSec: activeLeg.arrivalSec,
          countdownKind: "arrival",
          subtitle,
          titleText: etaMin !== null ? `Transfer in ${etaMin} min` : "On board",
        };
      }
      const baseSub = `Stay on board to ${getStationName(activeLeg.destinationStationId)}`;
      const showMeet =
        activeItinerary &&
        activeItinerary.meetStationId !== activeLeg.originStationId &&
        activeItinerary.meetStationId !== activeLeg.destinationStationId &&
        nowSec !== null &&
        nowSec < activeItinerary.meetTimeSec;
      const subtitle = showMeet
        ? `${baseSub} · Meet at ${getStationName(activeItinerary.meetStationId)} at ${formatClockTime(activeItinerary.meetTimeSec)}`
        : baseSub;
      return {
        label: "Arrive in",
        minutes: etaMin,
        targetTimeSec: activeLeg.arrivalSec,
        countdownKind: "arrival",
        subtitle,
        titleText: etaMin !== null ? `Arrive in ${etaMin} min` : "On board",
      };
    }

    if (progress === "ARRIVAL_PROMPT") {
      const etaMin =
        nowSec !== null ? Math.max(0, Math.round((activeLeg.arrivalSec - nowSec) / 60)) : null;
      const arrFmt = formatArrivalCountdown(etaMin);
      return {
        headlineOverride: arrFmt.detail ? `${arrFmt.headline} · ${arrFmt.detail}` : arrFmt.headline,
        subtitle: `Exit at ${getStationName(activeLeg.destinationStationId)}`,
        titleText: arrFmt.detail ? `${arrFmt.headline} (${arrFmt.detail})` : arrFmt.headline,
      };
    }

    if (progress === "ARRIVED" || progress === "LIKELY_ARRIVED") {
      return {
        headlineOverride: "Arrived",
        subtitle: getStationName(
          session.destination ??
            activeItinerary?.destination ??
            activeItinerary?.meetStationId ??
            myRider?.origin ??
            activeLeg.destinationStationId,
        ),
        titleText: "Arrived",
      };
    }

    if (progress === "ASSUMED_MISSED") {
      return {
        headlineOverride: "Train departed",
        subtitle: "Confirm whether you made it aboard",
        titleText: "Train departed",
      };
    }

    if (progress === "MISSED_STOP") {
      return {
        headlineOverride: "Missed stop",
        subtitle: myRider?.missedStopRecovery
          ? `Exit at ${getStationName(myRider.missedStopRecovery.overshootStationId)} and head back`
          : "Exit at the next stop and head back",
        titleText: "Missed stop",
      };
    }

    if (nowSec === null) return null;
    const fmt = formatBoardingCountdown(activeLeg.departureSec, nowSec, displayLegIdx > 0);
    const prevLeg = displayLegIdx > 0 ? displayRider.legs[displayLegIdx - 1] : undefined;
    const subtitle =
      displayLegIdx > 0 && prevLeg && nowSec < prevLeg.arrivalSec
        ? `Get off at ${getStationName(activeLeg.originStationId)} at ${formatClockTime(prevLeg.arrivalSec)} · Board Platform ${activeLeg.originPlatformCode}`
        : `${getStationName(activeLeg.originStationId)}${
            activeLeg.originPlatformCode ? `, Platform ${activeLeg.originPlatformCode}` : ""
          }`;
    return {
      label: fmt.label,
      minutes: fmt.minutes,
      ...(fmt.headlineOverride ? { headlineOverride: fmt.headlineOverride } : {}),
      targetTimeSec: activeLeg.departureSec,
      countdownKind: "departure",
      subtitle,
      titleText: fmt.titleText,
    };
  }, [
    activeItinerary,
    activeLeg,
    boardInMinutes,
    displayLegIdx,
    displayRider,
    myRider,
    nowSec,
    session,
  ]);

  const joinAvailability = useSyncAvailabilityCheck({
    origin: joinOrigin,
    code: normalized,
    enabled:
      !SAMPLE_DATA_ONLY &&
      !isParticipant &&
      !watchOnly &&
      session !== null &&
      !session.isLocked &&
      session.riders.length < 4,
  });

  const editAvailability = useSyncAvailabilityCheck({
    origin: editOrigin,
    destination: session?.destination,
    nexusHint: session?.nexusHint,
    enabled: !SAMPLE_DATA_ONLY && editingSelf && editOrigin !== null,
  });

  useEffect(() => {
    if (
      incomingNudgeFrom &&
      myRider?.progress !== "BOARDING_PROMPT" &&
      myRider?.progress !== "ASSUMED_MISSED"
    ) {
      setIncomingNudgeFrom(null);
    }
  }, [incomingNudgeFrom, myRider?.progress]);

  useEffect(() => {
    if (myRider?.progress === "BOARDING_PROMPT" && displayLegIdx > 0 && activeLeg) {
      const key = `${normalized}:${myRider.id}:${displayLegIdx}:${activeLeg.tripId}`;
      if (lastTransferPromptRef.current !== key) {
        lastTransferPromptRef.current = key;
        showToast(
          `Transfer coming up at ${getStationName(activeLeg.originStationId)} — tap Boarded or Missed`,
        );
      }
    }
  }, [activeLeg, displayLegIdx, myRider?.id, myRider?.progress, normalized, showToast]);

  useEffect(() => {
    if (terminatedMessage) {
      document.title = "Sync ended | Tidebound";
      return;
    }
    if (!session) {
      document.title = `Sync ${formatShareCode(normalized)} | Tidebound`;
      return;
    }

    if (session.status === "WAITING") {
      document.title = "Waiting for riders | Tidebound";
    } else if (session.status === "SYNC_OK" && countdownState) {
      document.title = `In sync · ${countdownState.titleText} | Tidebound`;
    } else if (session.status === "ADJUSTED" && countdownState) {
      document.title = session.planChanged
        ? `Plan updated · ${countdownState.titleText} | Tidebound`
        : `In sync · ${countdownState.titleText} | Tidebound`;
    } else if (session.status === "NO_SERVICE") {
      document.title = "No service right now | Tidebound";
    } else if (session.status === "NO_SERVICE_REMAINING") {
      document.title = "No trains left tonight | Tidebound";
    } else if (session.status === "COMPLETED") {
      document.title = "Everyone arrived | Tidebound";
    } else if (session.status === "PAUSED") {
      document.title = "Sync paused | Tidebound";
    } else if (session.status === "BROKEN") {
      document.title = "Plan no longer works | Tidebound";
    }
  }, [countdownState, normalized, session, terminatedMessage]);

  const isHost = Boolean(session && myRider && session.hostRiderId === myRider.id);

  const handleLeaveSync = async () => {
    if (!SAMPLE_DATA_ONLY && myRiderId && myRiderToken) {
      setLeaveBusy(true);
      try {
        await removeSyncRider(normalized, myRiderId, myRiderToken);
      } catch {
        // Proceed with local cleanup even if offline/expired.
      } finally {
        setLeaveBusy(false);
      }
    }
    if (!SAMPLE_DATA_ONLY) {
      void unregisterSyncPush(normalized);
    }
    clearStoredRiderCredentials(normalized);
    clearStoredSyncSession(normalized);
    clearSyncAlertOverrides(normalized);
    clearActiveSync(normalized);
    showToast("Left sync");
    router.push("/sync");
  };

  const handleSaveSelfEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!myRider || !myRiderToken || !editOrigin) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const res = await updateSyncRider(normalized, myRider.id, myRiderToken, {
        origin: editOrigin,
        label: editLabel.trim() || undefined,
      });
      commitSessionResponse(res, { trigger: true });
      setEditingSelf(false);
      showToast(editOrigin !== myRider.origin ? "Updated your station" : "Updated your name");
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : "Could not update your details.");
    } finally {
      setEditBusy(false);
    }
  };

  const handleRemoveRider = async (targetRiderId: string) => {
    if (!myRiderToken) return;
    setActionBusyRiderId(targetRiderId);
    try {
      const res = await removeSyncRider(normalized, targetRiderId, myRiderToken);
      if (res.session) {
        setSession((cur) => {
          const next = mergeByRevision(cur, res.session!);
          sessionRef.current = next;
          writeStoredSyncSession(next);
          return next;
        });
      }
      setTriggerKey((k) => k + 1);
      showToast(
        res.session && !res.session.isLocked
          ? "Rider removed — lock room to block rejoins"
          : "Rider removed",
      );
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not remove rider.");
    } finally {
      setActionBusyRiderId(null);
    }
  };

  const handleTransferHost = async (nextHostRiderId: string) => {
    if (!myRiderToken) return;
    setActionBusyRiderId(nextHostRiderId);
    try {
      const res = await transferSyncHost(normalized, myRiderToken, nextHostRiderId);
      commitSessionResponse(res);
      showToast("Host transferred");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not transfer host.");
    } finally {
      setActionBusyRiderId(null);
    }
  };

  const handleHostSettings = async (patch: {
    destination?: StationId | null;
    nexusHint?: StationId | null;
    priority?: SyncPriority;
    padding?: SyncPadding;
    isLocked?: boolean;
  }) => {
    if (!myRiderToken) return;
    setHostBusy(true);
    try {
      const res = await updateSyncSession(normalized, myRiderToken, patch);
      commitSessionResponse(res, { trigger: true });
      if (patch.padding !== undefined) {
        setBufferModalOpen(false);
        setBufferError(null);
        showToast("Buffer updated");
      } else if (patch.isLocked !== undefined) {
        showToast(patch.isLocked ? "Room locked" : "Room unlocked");
      } else if (patch.nexusHint !== undefined) {
        setNexusControlsOpen(false);
        setRoomSettingsOpen(false);
        showToast(patch.nexusHint ? "Meeting station updated" : "Meeting station set to auto");
      } else if (patch.priority !== undefined) {
        showToast("Route mode updated");
      } else {
        setHostControlsOpen(false);
        setRoomSettingsOpen(false);
        showToast("Destination updated");
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "Could not update room.";
      if (patch.padding !== undefined) {
        setBufferError(msg);
      }
      showToast(msg);
    } finally {
      setHostBusy(false);
    }
  };

  const handleSaveBuffer = (e: FormEvent) => {
    e.preventDefault();
    if (!bufferMinInput.trim() || !bufferMaxInput.trim()) {
      setBufferError("Enter min and max minutes.");
      return;
    }
    const min = Number(bufferMinInput);
    const max = Number(bufferMaxInput);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      setBufferError("Enter whole numbers for min and max minutes.");
      return;
    }
    const minMinutes = Math.round(min);
    const maxMinutes = Math.round(max);
    if (minMinutes < 0 || minMinutes > 30) {
      setBufferError("Minimum buffer must be between 0 and 30 minutes.");
      return;
    }
    if (maxMinutes < 1 || maxMinutes > 60) {
      setBufferError("Maximum buffer must be between 1 and 60 minutes.");
      return;
    }
    if (minMinutes > maxMinutes) {
      setBufferError("Minimum buffer cannot exceed maximum buffer.");
      return;
    }
    setBufferError(null);
    void handleHostSettings({ padding: { minMinutes, maxMinutes } });
  };

  const handleEndSyncForAll = async () => {
    if (!myRiderToken) return;
    setHostBusy(true);
    try {
      await endSyncSession(normalized, myRiderToken);
      clearStoredRiderCredentials(normalized);
      clearStoredSyncSession(normalized);
      clearActiveSync(normalized);
      showToast("Sync ended");
      router.push("/sync");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not end sync.");
      setHostBusy(false);
    }
  };

  const handleSubmitSuggestion = async (e: FormEvent) => {
    e.preventDefault();
    if (!myRiderToken || !suggestDest) return;
    setSuggestBusy(true);
    try {
      const res = await createSyncChangeRequest(normalized, myRiderToken, suggestDest);
      commitSessionResponse(res);
      setSuggestOpen(false);
      showToast("Suggestion sent to host");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not send suggestion.");
    } finally {
      setSuggestBusy(false);
    }
  };

  const handleResolveRequest = async (requestId: string, decision: "APPROVE" | "DECLINE") => {
    if (!myRiderToken) return;
    setHostBusy(true);
    try {
      const res = await resolveSyncChangeRequest(normalized, requestId, myRiderToken, decision);
      commitSessionResponse(res, { trigger: true });
      showToast(decision === "APPROVE" ? "Destination updated" : "Request declined");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not resolve request.");
    } finally {
      setHostBusy(false);
    }
  };

  const handleCancelRequest = async (requestId: string) => {
    if (!myRiderToken) return;
    setSuggestBusy(true);
    try {
      const res = await cancelSyncChangeRequest(normalized, requestId, myRiderToken);
      commitSessionResponse(res);
      showToast("Suggestion canceled");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not cancel request.");
    } finally {
      setSuggestBusy(false);
    }
  };

  const handleJoinRoom = async (e: FormEvent) => {
    e.preventDefault();
    if (!joinOrigin) return;

    if (SAMPLE_DATA_ONLY) {
      const { MOCK_SYNC_SESSIONS } = await import("@/lib/mock-data");
      setIsParticipant(true);
      setActiveSync(normalized, Date.now() + 4 * 3600_000);
      const planned = MOCK_SYNC_SESSIONS["K7P4M2"]!;
      setSession({
        ...planned,
        code: normalized,
        riders: [
          planned.riders[0]!,
          {
            id: "rider-maya",
            label: joinName.trim() || "Maya",
            origin: joinOrigin,
            joinedAtMs: Date.now(),
          },
        ],
      });
      showToast("Joined");
      return;
    }

    setJoinBusy(true);
    setJoinError(null);
    try {
      const joined = await joinSyncSession(normalized, {
        origin: joinOrigin,
        label: joinName.trim() || undefined,
      });
      writeStoredRiderCredentials(
        normalized,
        joined.riderId,
        joined.riderToken,
        joined.session.expiresAtMs,
      );
      setActiveSync(joined.session.code, joined.session.expiresAtMs);
      myRiderIdRef.current = joined.riderId;
      myRiderTokenRef.current = joined.riderToken;
      setMyRiderId(joined.riderId);
      setMyRiderToken(joined.riderToken);
      setIsParticipant(true);
      setWatchOnly(false);
      commitSessionResponse(joined, { trigger: true });
      showToast("Joined");
    } catch (err) {
      setJoinError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error && err.message === "Request timed out"
            ? "Server took too long to respond — check your connection and try again."
            : "Could not join sync session.",
      );
    } finally {
      setJoinBusy(false);
    }
  };

  const handleProgressAction = async (action: SyncRiderProgressAction, tripId?: string) => {
    if (!myRider || !myRiderToken || SAMPLE_DATA_ONLY) return;
    setProgressBusy(true);
    try {
      const res = await submitSyncRiderProgress(normalized, myRider.id, myRiderToken, {
        action,
        tripId,
      });
      removeSyncProgressEntry(normalized, myRider.id);
      commitSessionResponse(res, { trigger: true });
      setIncomingNudgeFrom(null);
    } catch (err) {
      if (isOfflineError(err)) {
        enqueueSyncProgress({ code: normalized, riderId: myRider.id, action, tripId });
        showToast("Saved offline — will sync when signal returns");
      } else {
        showToast(err instanceof Error ? err.message : "Could not update check-in.");
      }
    } finally {
      setProgressBusy(false);
    }
  };

  const openOverrideModal = async () => {
    if (!myRider || !myRiderToken || SAMPLE_DATA_ONLY) return;
    setOverrideModalOpen(true);
    setOverrideLoading(true);
    setOverrideError(null);
    setOverrideTrains([]);
    setOverrideStationId(activeLeg?.originStationId ?? myRider.origin);
    try {
      const res = await fetchOverrideTrains(normalized, myRider.id, myRiderToken);
      reportSnapshot(res.snapshot);
      setOverrideStationId(res.stationId);
      setOverrideTrains(res.trains);
    } catch (err) {
      setOverrideError(
        err instanceof ApiError ? err.message : "Could not load trains for your station.",
      );
    } finally {
      setOverrideLoading(false);
    }
  };

  const handleOverrideTrain = async (tripId: string) => {
    if (!myRider || !myRiderToken || SAMPLE_DATA_ONLY) return;
    setOverrideBusyTripId(tripId);
    setOverrideError(null);
    try {
      const res = await submitSyncRiderProgress(normalized, myRider.id, myRiderToken, {
        action: "OVERRIDE_TRAIN",
        tripId,
      });
      removeSyncProgressEntry(normalized, myRider.id);
      commitSessionResponse(res, { trigger: true });
      setIncomingNudgeFrom(null);
      setOverrideModalOpen(false);
      showToast("Switched to your train — 3 min to revert");
    } catch (err) {
      setOverrideError(err instanceof ApiError ? err.message : "Could not switch onto that train.");
    } finally {
      setOverrideBusyTripId(null);
    }
  };

  const handleUndoOverride = async () => {
    if (!myRider || !myRiderToken || SAMPLE_DATA_ONLY) return;
    setProgressBusy(true);
    try {
      const res = await submitSyncRiderProgress(normalized, myRider.id, myRiderToken, {
        action: "UNDO_OVERRIDE",
      });
      removeSyncProgressEntry(normalized, myRider.id);
      commitSessionResponse(res, { trigger: true });
      showToast("Reverted train override");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not revert your train override.");
    } finally {
      setProgressBusy(false);
    }
  };

  const handleNudgeRider = async (targetRiderId: string) => {
    if (!myRiderToken || SAMPLE_DATA_ONLY) return;
    setNudgeBusyRiderId(targetRiderId);
    try {
      const res = await nudgeSyncRider(normalized, targetRiderId, myRiderToken);
      commitSessionResponse(res);
      showToast("Nudge sent");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not nudge rider.");
    } finally {
      setNudgeBusyRiderId(null);
    }
  };

  const handleReadyMode = async (nextMode: "ON_TIME" | "CATCH_NEXT") => {
    if (!myRider || !myRiderToken || SAMPLE_DATA_ONLY) return;
    setReadyBusy(true);
    try {
      const res = await updateSyncRider(normalized, myRider.id, myRiderToken, {
        readyMode: nextMode,
      });
      commitSessionResponse(res, { trigger: true });
      showToast(nextMode === "CATCH_NEXT" ? "Switched to next train" : "Switched back to on time");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not update train readiness.");
    } finally {
      setReadyBusy(false);
    }
  };

  const handleSelectCar = async (nextCar: SyncCarPosition | null) => {
    if (!myRider || !myRiderToken || SAMPLE_DATA_ONLY) return;
    setCarBusy(true);
    try {
      const res = await updateSyncRider(normalized, myRider.id, myRiderToken, {
        carPosition: nextCar,
      });
      commitSessionResponse(res);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not update car.");
    } finally {
      setCarBusy(false);
    }
  };

  const handleReturnSync = async () => {
    if (!session || !myRider || SAMPLE_DATA_ONLY) return;
    const returnOrigin = session.destination ?? session.itinerary?.meetStationId ?? myRider.origin;
    const homeOrigin = myRider.initialOrigin ?? myRider.origin;
    const returnDest = returnOrigin !== homeOrigin ? homeOrigin : undefined;
    setReturnBusy(true);
    try {
      const created = await createSyncSession({
        origin: returnOrigin,
        destination: returnDest,
        label: myRider.label,
      });
      writeStoredRiderCredentials(
        created.session.code,
        created.riderId,
        created.riderToken,
        created.session.expiresAtMs,
      );
      writeStoredSyncSession(created.session);
      setActiveSync(created.session.code, created.session.expiresAtMs);
      reportSnapshot(created.snapshot);
      showToast("Return sync started");
      router.push(`/sync/${created.session.code}`);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not start return sync.");
    } finally {
      setReturnBusy(false);
    }
  };

  const handleFindNewPlan = async () => {
    if (SAMPLE_DATA_ONLY) {
      const { MOCK_SYNC_SESSIONS } = await import("@/lib/mock-data");
      const recovered = MOCK_SYNC_SESSIONS["A4D9R3"]!;
      setSession({
        ...recovered,
        code: normalized,
        status: "SYNC_OK",
        changedFields: { departureTime: true, meetTime: true },
      });
      setTriggerKey((k) => k + 1);
      showToast("New plan ready");
      return;
    }

    try {
      const res = await planSyncSession(normalized, undefined, myRiderToken);
      commitSessionResponse(res, { diffFields: true, trigger: true });
      showToast(res.itinerary ? "New plan ready" : "No replacement trip found yet");
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : "Could not find a new plan.");
    }
  };

  const triggerPreviewAdjust = () => {
    void import("@/lib/mock-data").then(({ MOCK_SYNC_SESSIONS }) => {
      const adj = MOCK_SYNC_SESSIONS["A4D9R3"]!;
      setSession({ ...adj, code: normalized });
      setTriggerKey((k) => k + 1);
    });
  };

  const isBoardedOrArriving =
    myRider?.progress === "BOARDED" ||
    myRider?.progress === "ARRIVAL_PROMPT" ||
    myRider?.progress === "ARRIVED" ||
    myRider?.progress === "LIKELY_ARRIVED";
  const isSpecialWarning =
    myRider?.progress === "ASSUMED_MISSED" || myRider?.progress === "MISSED_STOP";

  const heroStationName =
    activeLeg && !isSpecialWarning
      ? getStationName(
          isBoardedOrArriving ? activeLeg.destinationStationId : activeLeg.originStationId,
        )
      : undefined;
  const heroPlatformCode =
    activeLeg && !isSpecialWarning && !isBoardedOrArriving
      ? activeLeg.originPlatformCode || undefined
      : undefined;
  const heroClockTime =
    activeLeg && !isSpecialWarning
      ? formatClockTime(isBoardedOrArriving ? activeLeg.arrivalSec : activeLeg.departureSec)
      : undefined;
  const heroSubtitle =
    isSpecialWarning || isBoardedOrArriving || displayLegIdx > 0
      ? countdownState?.subtitle
      : undefined;

  const heroNextSummary = useMemo(() => {
    if (!activeItinerary || !displayRider || !activeLeg || isSpecialWarning) return undefined;
    const nextLeg = displayRider.legs[displayLegIdx + 1];
    if (nextLeg) {
      const destPart = activeItinerary.destination
        ? ` → ${getStationName(activeItinerary.destination)} ${formatClockTime(displayRider.finalArrivalSec)}`
        : "";
      return `Next: Transfer at ${getStationName(nextLeg.originStationId)} (Pl. ${nextLeg.originPlatformCode}) · ${formatClockTime(nextLeg.departureSec)}${destPart}`;
    }
    if (!isBoardedOrArriving) {
      if (
        activeItinerary.destination &&
        activeItinerary.meetStationId !== activeItinerary.destination &&
        activeItinerary.meetStationId !== activeLeg.originStationId
      ) {
        return `Meet at ${getStationName(activeItinerary.meetStationId)} ${formatClockTime(activeItinerary.meetTimeSec)} → ${getStationName(activeItinerary.destination)} ${formatClockTime(displayRider.finalArrivalSec)}`;
      }
      return `Arrive ${getStationName(activeItinerary.destination ?? activeItinerary.meetStationId)} at ${formatClockTime(displayRider.finalArrivalSec)}`;
    }
    return undefined;
  }, [
    activeItinerary,
    activeLeg,
    displayLegIdx,
    displayRider,
    isBoardedOrArriving,
    isSpecialWarning,
  ]);

  return {
    normalized,
    loading,
    terminatedMessage,
    expiredRoom,
    session,
    coarseNowMs,
    socketDisconnected,
    offline,
    myRiderId,
    myRiderToken,
    myRider,
    isParticipant,
    setIsParticipant,
    watchOnly,
    setWatchOnly,
    isRecognizedRider,
    isHost,
    triggerKey,
    activeItinerary,
    nowSec,
    displayRider,
    displayLegIdx,
    activeLeg,
    boardInMinutes,
    countdownState,
    heroStationName,
    heroPlatformCode,
    heroClockTime,
    heroSubtitle,
    heroNextSummary,
    joinOrigin,
    setJoinOrigin,
    joinName,
    setJoinName,
    joinError,
    setJoinError,
    joinBusy,
    joinAvailability,
    handleJoinRoom,
    progressBusy,
    nudgeBusyRiderId,
    incomingNudgeFrom,
    setIncomingNudgeFrom,
    readyBusy,
    carBusy,
    returnBusy,
    actionBusyRiderId,
    handleProgressAction,
    handleNudgeRider,
    handleReadyMode,
    handleSelectCar,
    handleReturnSync,
    handleFindNewPlan,
    handleLeaveSync,
    handleRemoveRider,
    handleTransferHost,
    editingSelf,
    setEditingSelf,
    editOrigin,
    setEditOrigin,
    editLabel,
    setEditLabel,
    editBusy,
    editError,
    setEditError,
    editAvailability,
    handleSaveSelfEdit,
    roomSettingsOpen,
    setRoomSettingsOpen,
    hostControlsOpen,
    setHostControlsOpen,
    hostDestInput,
    setHostDestInput,
    nexusControlsOpen,
    setNexusControlsOpen,
    hostNexusInput,
    setHostNexusInput,
    hostBusy,
    handleHostSettings,
    suggestOpen,
    setSuggestOpen,
    suggestDest,
    setSuggestDest,
    suggestBusy,
    handleSubmitSuggestion,
    handleResolveRequest,
    handleCancelRequest,
    bufferModalOpen,
    setBufferModalOpen,
    closeBufferModal,
    bufferMinInput,
    setBufferMinInput,
    bufferMaxInput,
    setBufferMaxInput,
    bufferError,
    setBufferError,
    handleSaveBuffer,
    overrideModalOpen,
    openOverrideModal,
    closeOverrideModal,
    overrideTrains,
    overrideStationId,
    overrideLoading,
    overrideError,
    overrideBusyTripId,
    handleOverrideTrain,
    handleUndoOverride,
    confirmEndOpen,
    setConfirmEndOpen,
    handleEndSyncForAll,
    leaveBusy,
    triggerPreviewAdjust,
  };
}

export type UseSyncRoomResult = ReturnType<typeof useSyncRoom>;
