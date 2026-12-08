"use client";

import type { StationId } from "@tidebound/bart-data";
import {
  APPROXIMATE_POSITION_EXPLANATION,
  APPROXIMATE_POSITION_TITLE,
  getLineColor,
} from "@tidebound/bart-ui";
import { formatCarPosition, formatTrainMicroLocation, toServiceClock } from "@tidebound/bart-math";
import {
  Bell,
  BellRing,
  Bookmark,
  Check,
  ChevronDown,
  Clock,
  PanelLeftClose,
  PanelLeftOpen,
  Route,
  X,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { DepartureBoard } from "@/components/transit/DepartureBoard";
import { AlertCard } from "@/components/transit/AlertCard";
import { LineSchematicStrip } from "@/components/transit/LineSchematicStrip";
import { MapAttribution, MapCanvas, SHEET_HALF } from "@/components/transit/MapCanvas";
import { StopAlarmCard } from "@/components/transit/StopAlarmCard";
import { Button, IconButton } from "@/components/ui/Button";
import { FilterChip } from "@/components/ui/FilterChip";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useActiveTrip } from "@/lib/active-trip";
import { ApiError, getSyncSession } from "@/lib/api";
import {
  getStationName,
  lineById,
  railLines,
  stationById,
  stationNameById,
} from "@/lib/bart-static";
import { formatClockTime, formatDelay, formatEpochClockTime, formatShareCode } from "@/lib/format";
import { useLiveData, useLiveDepartures, useLiveTrainDetail, useLiveTrains } from "@/lib/live-data";
import {
  deriveMapActiveTripHighlight,
  deriveMapSyncHighlight,
  resolveMapTrains,
  sliceUpcomingStopsFromNext,
  SYNC_HIGHLIGHT_COLORS,
  visibleTrains,
} from "@/lib/map-style";
import { buildMapSyncUrl } from "@/lib/map-url";
import { SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { resolveRiderActiveLocation } from "@/lib/sync-perspective";
import {
  disruptionLabel,
  formatDisruptionSummary,
  sortDisruptionsBySeverity,
  trainHeldText,
} from "@/lib/map-disruptions";
import {
  DEFAULT_OFFLINE_MAP_BYTES,
  formatOfflineMapStatusLabel,
  getOfflineMapDownloadState,
  getOfflineMapStatus,
  onOfflineMapChange,
  subscribeOfflineMapDownload,
  type OfflineMapDownloadState,
  type OfflineMapStatus,
} from "@/lib/offline-map";
import { readStoredSyncSession, writeStoredSyncSession } from "@/lib/offline-store";
import {
  readSpaSlice,
  resolveMapInitialState,
  subscribeSpaStateReset,
  writeSpaSlice,
  type MapViewportState,
} from "@/lib/page-state";
import { useActiveSync, useClockNowMs, usePreferences } from "@/lib/preferences";
import { registerAlarmPush, unregisterAlarmPush } from "@/lib/push";
import { subscribeSyncSession } from "@/lib/realtime";
import { resolveMapSheetSnap, type MapSheetSnap } from "@/lib/sheet-drag";
import {
  isStopAlarmLeadSelectable,
  resolveAvailableLeadMinutes,
  STOP_ALARM_LEAD_OPTIONS,
  type StopAlarmLeadMinutes,
} from "@/lib/stop-alarm-logic";
import { readStoredRiderId } from "@/lib/sync-storage";
import { TRAIN_ARROW_PATH } from "@/lib/train-arrow";
import type { SyncSession, TrackedTrain, UpcomingStop } from "@/lib/types";

import styles from "./MapView.module.css";

const SHEET_PEEK_PX = 76;
const DESKTOP_PANEL_MIN_PX = 280;
const DESKTOP_PANEL_DEFAULT_PX = 340;
const DESKTOP_PANEL_MAX_PX = 480;
const nextSnap = (s: MapSheetSnap): MapSheetSnap =>
  s === "peek" ? "half" : s === "half" ? "full" : "peek";

function resolveTrainProvenanceLabel(train: TrackedTrain, estimated: boolean): string {
  if (estimated) return "Offline schedule estimate";
  switch (train.positionBasis) {
    case "etd-pinned":
      return "Pinned at platform · ETD";
    case "rt-calibrated":
      return "Live RT · calibrated";
    case "rt-physics":
      return "Live RT · physics";
    case "scheduled":
      return "Schedule estimate";
    default:
      return train.realtime ? "Live RT" : "Schedule estimate";
  }
}

export function MapView({ active = true }: { active?: boolean } = {}) {
  const searchParams = useSearchParams();
  const {
    trains: allTrains,
    disruptions,
    estimated: trainsEstimated,
  } = useLiveTrains(10_000, {
    enabled: active,
  });
  const { alerts: globalAlerts } = useLiveData();

  const initialTrain = active ? searchParams.get("train") : null;
  const initialFollow = active && searchParams.get("follow") === "1";
  const initialStationParam = active ? searchParams.get("station") : null;
  const initialStation =
    !initialTrain && initialStationParam && stationById.has(initialStationParam)
      ? (initialStationParam as StationId)
      : null;
  const initialLine = active ? searchParams.get("line") : null;
  const initialSyncCode = active ? searchParams.get("sync")?.trim().toUpperCase() || null : null;
  const searchKey = active ? searchParams.toString() : "";
  const hasInitializedRef = useRef(false);

  const {
    hydrated,
    resolvedTheme,
    isStationSaved,
    toggleSavedStation,
    stopAlarms = [],
    armStopAlarm,
    updateStopAlarm,
    cancelStopAlarm,
    showToast,
    dismissToast,
    defaultAlarmLeadMin = 2,
    notificationPrefs,
  } = usePreferences();
  const nowMs = useClockNowMs();
  const activeSync = useActiveSync();
  const activeSyncCode = initialSyncCode ?? activeSync?.code ?? null;
  const { activeTrip } = useActiveTrip();

  const [selectedLineFilter, setSelectedLineFilter] = useState<string | null>(initialLine);
  const [selectedTripId, setSelectedTripId] = useState<string | null>(initialTrain ?? null);
  const [selectedStationId, setSelectedStationId] = useState<StationId | null>(initialStation);
  const [selectedDisruptionId, setSelectedDisruptionId] = useState<string | null>(null);
  const [followedTripId, setFollowedTripId] = useState<string | null>(
    initialTrain && initialFollow ? initialTrain : null,
  );
  const [showList, setShowList] = useState(false);
  const [showStrip, setShowStrip] = useState(false);
  const [showAlarm, setShowAlarm] = useState(false);

  const setPanelMode = (mode: "focus" | "list" | "strip") => {
    setShowList(mode === "list");
    setShowStrip(mode === "strip");
  };
  const [showAllUpcomingStops, setShowAllUpcomingStops] = useState(false);
  const [editingAlarmTarget, setEditingAlarmTarget] = useState<{
    tripId: string;
    stationId: StationId;
  } | null>(null);
  const [showDisruptionsMenu, setShowDisruptionsMenu] = useState(false);
  const [focusDisruptionReq, setFocusDisruptionReq] = useState<{
    id: string;
    nonce: number;
  } | null>(null);
  const [focusStationReq, setFocusStationReq] = useState<{
    id: string;
    nonce: number;
  } | null>(() => (initialStation ? { id: initialStation, nonce: 1 } : null));
  const [syncSession, setSyncSession] = useState<SyncSession | null>(null);
  const [syncMyRiderId, setSyncMyRiderId] = useState<string | null>(null);

  const detailTripId = selectedTripId ?? followedTripId;
  const liveTrainSocket = active && detailTripId !== null;
  const { train: detailedTrain, estimated: detailEstimated } = useLiveTrainDetail(detailTripId, {
    enabled: active,
    liveSocket: liveTrainSocket,
  });
  const selectedTrainEstimated = detailEstimated || trainsEstimated;
  const [sheetSnap, setSheetSnap] = useState<MapSheetSnap>(
    initialTrain || initialStation ? "half" : "peek",
  );
  // While the handle or top header is dragged, the sheet follows the finger at this height (px).
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const mobileScrollRef = useRef<HTMLDivElement>(null);
  const mobileDetailRef = useRef<HTMLDivElement>(null);
  const mobileAlarmRef = useRef<HTMLDivElement>(null);
  const desktopScrollRef = useRef<HTMLDivElement>(null);
  const desktopAlarmRef = useRef<HTMLDivElement>(null);
  const [scrollToDetailNonce, setScrollToDetailNonce] = useState(0);
  const [resetZoomNonce, setResetZoomNonce] = useState(0);

  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [desktopWidth, setDesktopWidth] = useState(DESKTOP_PANEL_DEFAULT_PX);
  const [resizingDesktop, setResizingDesktop] = useState(false);
  const desktopResizeDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const viewportRef = useRef<MapViewportState | null>(null);
  const [stateRestored, setStateRestored] = useState(false);

  const [offlineStatus, setOfflineStatus] = useState<OfflineMapStatus>({
    saved: false,
    bytes: null,
    backend: null,
  });
  const [offlineDownload, setOfflineDownload] = useState<OfflineMapDownloadState>(() =>
    getOfflineMapDownloadState(),
  );

  useEffect(() => {
    let active = true;
    const refreshStatus = () => {
      void getOfflineMapStatus().then((st) => {
        if (active) setOfflineStatus(st);
      });
    };
    refreshStatus();
    setOfflineDownload(getOfflineMapDownloadState());
    const unsubStatus = onOfflineMapChange(refreshStatus);
    const unsubDownload = subscribeOfflineMapDownload((next) => {
      if (active) setOfflineDownload(next);
    });
    return () => {
      active = false;
      unsubStatus();
      unsubDownload();
    };
  }, []);

  const clampDesktopWidth = (rawWidth: number) => {
    const viewportCap =
      typeof window !== "undefined"
        ? Math.max(DESKTOP_PANEL_MIN_PX, Math.floor(window.innerWidth * 0.55))
        : DESKTOP_PANEL_MAX_PX;
    const maxW = Math.min(DESKTOP_PANEL_MAX_PX, viewportCap);
    return Math.round(Math.min(maxW, Math.max(DESKTOP_PANEL_MIN_PX, rawWidth)));
  };

  useEffect(() => {
    if (!active) return;
    const params = new URLSearchParams(searchKey);
    const paramTrain = params.get("train");
    const paramFollow = params.get("follow") === "1";
    const paramStationRaw = params.get("station");
    const paramStation =
      !paramTrain && paramStationRaw && stationById.has(paramStationRaw)
        ? (paramStationRaw as StationId)
        : null;
    const paramLine = params.get("line");
    const paramSync = params.get("sync")?.trim().toUpperCase() || null;

    if (!hasInitializedRef.current) {
      hasInitializedRef.current = true;
      const resolved = resolveMapInitialState(
        {
          line: paramLine,
          train: paramTrain,
          station: paramStation,
          follow: paramFollow,
        },
        readSpaSlice("map"),
        clampDesktopWidth,
      );
      setSelectedLineFilter(
        resolved.selectedLineFilter && lineById.has(resolved.selectedLineFilter)
          ? resolved.selectedLineFilter
          : null,
      );
      setSelectedTripId(resolved.selectedTripId);
      setSelectedStationId(
        resolved.selectedStationId && stationById.has(resolved.selectedStationId)
          ? resolved.selectedStationId
          : null,
      );
      setSelectedDisruptionId(resolved.selectedDisruptionId);
      setFollowedTripId(resolved.followedTripId);
      setShowList(resolved.showList);
      setShowStrip(Boolean(resolved.showStrip));
      setShowAlarm(resolved.showAlarm);
      setSheetSnap(resolved.sheetSnap);
      setDesktopCollapsed(resolved.desktopCollapsed);
      setDesktopWidth(resolved.desktopWidth);
      viewportRef.current = resolved.viewport;
      setStateRestored(true);
    } else if (paramTrain || paramStation || paramLine) {
      if (paramLine !== null) {
        setSelectedLineFilter(lineById.has(paramLine) ? paramLine : null);
      }
      if (paramTrain) {
        setSelectedTripId(paramTrain);
        setFollowedTripId(paramFollow ? paramTrain : null);
        setSelectedStationId(null);
        setSelectedDisruptionId(null);
        setPanelMode("focus");
        setShowAlarm(false);
        setDesktopCollapsed(false);
        setSheetSnap("half");
        setScrollToDetailNonce((n) => n + 1);
      } else if (paramStation) {
        setSelectedStationId(paramStation);
        setSelectedTripId(null);
        setSelectedDisruptionId(null);
        setFollowedTripId(null);
        setPanelMode("focus");
        setShowAlarm(false);
        setDesktopCollapsed(false);
        setSheetSnap("half");
        setScrollToDetailNonce((n) => n + 1);
        setFocusStationReq((prev) => ({ id: paramStation, nonce: (prev?.nonce ?? 0) + 1 }));
      }
    }

    if (window.location.pathname === "/map") {
      const cleanTarget = buildMapSyncUrl({ sync: paramSync });
      if (window.location.pathname + window.location.search !== cleanTarget) {
        window.history.replaceState(null, "", cleanTarget);
      }
    }
  }, [active, searchKey]);

  const startDesktopResize = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    desktopResizeDrag.current = { startX: e.clientX, startWidth: desktopWidth };
    setResizingDesktop(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const moveDesktopResize = (e: PointerEvent<HTMLDivElement>) => {
    const d = desktopResizeDrag.current;
    if (!d) return;
    setDesktopWidth(clampDesktopWidth(d.startWidth + (e.clientX - d.startX)));
  };

  const endDesktopResize = () => {
    desktopResizeDrag.current = null;
    setResizingDesktop(false);
  };

  const handleDesktopResizeKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setDesktopWidth((w) => clampDesktopWidth(w - 20));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setDesktopWidth((w) => clampDesktopWidth(w + 20));
    }
  };
  const drag = useRef<{
    startSnap: MapSheetSnap;
    startY: number;
    startHeight: number;
    lastY: number;
    lastTime: number;
    velocityY: number;
    moved: boolean;
    tapToStep: boolean;
  } | null>(null);

  const sheetHeightAt = (clientY: number) => {
    const d = drag.current;
    const mapHeight = sheetRef.current?.parentElement?.clientHeight ?? 0;
    if (!d) return 0;
    return Math.min(mapHeight, Math.max(SHEET_PEEK_PX, d.startHeight + d.startY - clientY));
  };

  const snapSheet = (
    height: number,
    deltaY: number,
    velocityY: number,
    startSnap: MapSheetSnap,
  ) => {
    const mapHeight = sheetRef.current?.parentElement?.clientHeight ?? 0;
    setSheetSnap(
      resolveMapSheetSnap({
        startSnap,
        height,
        peekHeight: SHEET_PEEK_PX,
        halfHeight: mapHeight * SHEET_HALF,
        fullHeight: mapHeight,
        deltaY,
        velocityY,
      }),
    );
  };

  const startSheetDrag = (
    e: PointerEvent<HTMLElement>,
    opts: { ignoreInteractive: boolean; tapToStep: boolean },
  ) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (
      opts.ignoreInteractive &&
      (e.target as HTMLElement).closest("button, a, input, select, textarea")
    ) {
      return;
    }
    const now = performance.now();
    drag.current = {
      startSnap: sheetSnap,
      startY: e.clientY,
      startHeight: sheetRef.current?.offsetHeight ?? 0,
      lastY: e.clientY,
      lastTime: now,
      velocityY: 0,
      moved: false,
      tapToStep: opts.tapToStep,
    };
    // Capture on the persistent <aside> so swapping compact peek DOM mid-drag keeps tracking pointer.
    sheetRef.current?.setPointerCapture(e.pointerId);
  };

  const moveSheetDrag = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || (!d.moved && Math.abs(d.startY - e.clientY) < 6)) return;
    d.moved = true;
    const now = performance.now();
    const dt = now - d.lastTime;
    if (dt > 0) {
      d.velocityY = (e.clientY - d.lastY) / dt;
      d.lastY = e.clientY;
      d.lastTime = now;
    }
    setDragHeight(sheetHeightAt(e.clientY));
  };

  const finishSheetDrag = (e: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const d = drag.current;
    const finalHeight = d?.moved ? sheetHeightAt(e.clientY) : 0;
    drag.current = null;
    setDragHeight(null);
    if (!d || cancelled) return;
    if (d.moved) {
      snapSheet(finalHeight, e.clientY - d.startY, d.velocityY, d.startSnap);
    } else if (d.tapToStep) {
      setSheetSnap(nextSnap);
    }
  };

  // Load & subscribe to active Train Sync so the map highlights boarded trains & rider origins live.
  useEffect(() => {
    if (SAMPLE_DATA_ONLY || !activeSyncCode) {
      setSyncSession(null);
      setSyncMyRiderId(null);
      return;
    }
    if (!active) return;

    const storedRider = readStoredRiderId(activeSyncCode);
    setSyncMyRiderId(storedRider);
    const cached = readStoredSyncSession(activeSyncCode);
    if (cached && cached.expiresAtMs > Date.now()) {
      setSyncSession(cached);
    }

    let cancelled = false;
    const controller = new AbortController();
    void getSyncSession(activeSyncCode, { signal: controller.signal })
      .then((res) => {
        if (cancelled) return;
        writeStoredSyncSession(res.session);
        setSyncSession(res.session);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setSyncSession(null);
        }
      });

    const unsub = subscribeSyncSession(activeSyncCode, {
      onState: (payload) => {
        if (cancelled) return;
        writeStoredSyncSession(payload.session);
        setSyncSession((cur) =>
          cur && cur.code === payload.session.code && payload.session.revision < cur.revision
            ? cur
            : payload.session,
        );
      },
      onUpdate: (payload) => {
        if (cancelled) return;
        if (payload.event === "ROOM_ENDED") {
          setSyncSession(null);
          return;
        }
        writeStoredSyncSession(payload.session);
        setSyncSession((cur) =>
          cur && cur.code === payload.session.code && payload.session.revision < cur.revision
            ? cur
            : payload.session,
        );
      },
    });

    return () => {
      cancelled = true;
      controller.abort();
      unsub();
    };
  }, [active, activeSyncCode]);

  const mapTrains = useMemo(
    () => resolveMapTrains(allTrains, detailedTrain, liveTrainSocket),
    [allTrains, detailedTrain, liveTrainSocket],
  );

  const syncActive = Boolean(syncSession && syncSession.status !== "COMPLETED");
  const activeTripRunning = !syncActive && Boolean(activeTrip && activeTrip.planStatus !== "COMPLETED");

  const syncHighlight = useMemo(
    () =>
      deriveMapSyncHighlight(syncSession, syncMyRiderId, mapTrains) ??
      deriveMapActiveTripHighlight(activeTrip, mapTrains),
    [syncSession, syncMyRiderId, activeTrip, mapTrains],
  );

  // Keep map UI, selections, and camera in SPA memory across route swaps; reload resets cleanly.
  useEffect(() => {
    if (!active || !stateRestored) return;
    writeSpaSlice("map", {
      selectedLineFilter,
      selectedTripId,
      selectedStationId,
      selectedDisruptionId,
      followedTripId,
      showList,
      showStrip,
      showAlarm,
      sheetSnap,
      desktopCollapsed,
      desktopWidth,
      viewport: viewportRef.current,
    });
  }, [
    desktopCollapsed,
    desktopWidth,
    followedTripId,
    selectedDisruptionId,
    selectedLineFilter,
    selectedStationId,
    selectedTripId,
    sheetSnap,
    showAlarm,
    showList,
    showStrip,
    stateRestored,
    active,
  ]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        setSelectedLineFilter(null);
        setSelectedTripId(null);
        setSelectedStationId(null);
        setSelectedDisruptionId(null);
        setFollowedTripId(null);
        setPanelMode("focus");
        setShowAlarm(false);
        setShowDisruptionsMenu(false);
        setFocusDisruptionReq(null);
        setFocusStationReq(null);
        setSheetSnap("peek");
        setDesktopCollapsed(false);
        setDesktopWidth(DESKTOP_PANEL_DEFAULT_PX);
        viewportRef.current = null;
      }),
    [],
  );

  useEffect(() => {
    setShowAllUpcomingStops(false);
  }, [selectedTripId]);

  const handleViewportChange = (viewport: MapViewportState) => {
    viewportRef.current = viewport;
    if (!stateRestored) return;
    writeSpaSlice("map", {
      selectedLineFilter,
      selectedTripId,
      selectedStationId,
      selectedDisruptionId,
      followedTripId,
      showList,
      showStrip,
      showAlarm,
      sheetSnap,
      desktopCollapsed,
      desktopWidth,
      viewport,
    });
  };

  const highlightedTripIds = useMemo(
    () => syncHighlight?.trains.map((t) => t.tripId) ?? [],
    [syncHighlight],
  );

  const filteredTrains = useMemo(
    () =>
      visibleTrains(
        allTrains,
        selectedLineFilter ? [selectedLineFilter] : [],
        highlightedTripIds,
      ),
    [allTrains, selectedLineFilter, highlightedTripIds],
  );

  const followedTrain = useMemo(
    () => (followedTripId ? (allTrains.find((t) => t.tripId === followedTripId) ?? null) : null),
    [allTrains, followedTripId],
  );

  const selectedTrain = useMemo(() => {
    if (!selectedTripId) return null;
    const fromAll = allTrains.find((t) => t.tripId === selectedTripId) ?? null;
    const detail = detailedTrain && detailedTrain.tripId === selectedTripId ? detailedTrain : null;
    if (detail && fromAll) {
      if (!liveTrainSocket || (fromAll.computedAtMs ?? 0) > (detail.computedAtMs ?? 0)) {
        return { ...fromAll, upcomingStops: detail.upcomingStops };
      }
      return detail;
    }
    return detail ?? fromAll;
  }, [allTrains, detailedTrain, liveTrainSocket, selectedTripId]);

  const nowSec = !SAMPLE_DATA_ONLY && nowMs > 0 ? toServiceClock(new Date(nowMs)).timeSec : null;
  const editingAlarm = useMemo(
    () =>
      editingAlarmTarget
        ? (stopAlarms.find(
            (a) =>
              a.tripId === editingAlarmTarget.tripId &&
              a.stationId === editingAlarmTarget.stationId &&
              a.state === "ARMED",
          ) ?? null)
        : null,
    [editingAlarmTarget, stopAlarms],
  );
  const editingModalTrain = useMemo(() => {
    if (!editingAlarmTarget) return null;
    if (selectedTrain?.tripId === editingAlarmTarget.tripId) return selectedTrain;
    return mapTrains.find((t) => t.tripId === editingAlarmTarget.tripId) ?? null;
  }, [editingAlarmTarget, mapTrains, selectedTrain]);
  const editingModalStop = useMemo(
    () =>
      editingAlarmTarget && editingModalTrain
        ? (editingModalTrain.upcomingStops.find(
            (s) => s.stationId === editingAlarmTarget.stationId,
          ) ?? null)
        : null,
    [editingAlarmTarget, editingModalTrain],
  );
  const editingModalArrivalSec = editingModalStop?.arrivalSec ?? editingAlarm?.arrivalSec ?? 0;

  useEffect(() => {
    if (!editingAlarmTarget) return;
    if (!editingAlarm) {
      setEditingAlarmTarget(null);
      return;
    }
    const windowPassed =
      Boolean(editingModalStop?.skipped) ||
      (nowSec !== null && resolveAvailableLeadMinutes(editingModalArrivalSec, 1, nowSec) === null);
    if (!windowPassed) return;
    cancelStopAlarm?.(editingAlarmTarget.tripId);
    if (!SAMPLE_DATA_ONLY) {
      void unregisterAlarmPush({
        id: editingAlarm.pushRegistrationId,
        tripId: editingAlarmTarget.tripId,
      });
    }
    setEditingAlarmTarget(null);
    showToast?.(`Alarm window passed for ${getStationName(editingAlarmTarget.stationId)}`);
  }, [
    cancelStopAlarm,
    editingAlarm,
    editingAlarmTarget,
    editingModalArrivalSec,
    editingModalStop?.skipped,
    nowSec,
    showToast,
  ]);

  useEffect(() => {
    if (!editingAlarm || !editingAlarmTarget) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setEditingAlarmTarget(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingAlarm, editingAlarmTarget]);

  const { departures: nextStationDepartures } = useLiveDepartures(
    selectedTrain?.nextStationId ?? "",
    { enabled: active && Boolean(selectedTrain?.nextStationId) },
  );

  const selectedDisruption = useMemo(
    () =>
      selectedDisruptionId
        ? (disruptions.find((d) => d.id === selectedDisruptionId) ?? null)
        : null,
    [disruptions, selectedDisruptionId],
  );

  const visibleDisruptions = useMemo(() => {
    const filtered = selectedLineFilter
      ? disruptions.filter((d) => d.lineId === selectedLineFilter)
      : disruptions;
    return sortDisruptionsBySeverity(filtered);
  }, [disruptions, selectedLineFilter]);

  useEffect(() => {
    if (visibleDisruptions.length === 0) setShowDisruptionsMenu(false);
  }, [visibleDisruptions.length]);

  const elevatorStationIds = useMemo(() => {
    const ids = new Set<string>();
    for (const alert of globalAlerts) {
      if (alert.source !== "elevator") continue;
      for (const stationId of alert.affectedStationIds) ids.add(stationId);
    }
    return [...ids];
  }, [globalAlerts]);

  const activeLines = useMemo(
    () => (selectedLineFilter ? [selectedLineFilter] : []),
    [selectedLineFilter],
  );

  const handleSelectTrain = (tripId: string, options?: { follow?: boolean }) => {
    setSelectedTripId(tripId);
    if (options?.follow) {
      setFollowedTripId(tripId);
    }
    setSelectedStationId(null);
    setSelectedDisruptionId(null);
    setShowAlarm(false);
    setPanelMode("focus");
    setDesktopCollapsed(false);
    setSheetSnap("half");
    setScrollToDetailNonce((n) => n + 1);
  };

  const focusMapTarget = (tripId: string | null, stationId: string | null) => {
    setSelectedLineFilter(null);
    if (tripId) {
      handleSelectTrain(tripId, { follow: true });
    } else if (stationId && stationById.has(stationId)) {
      setSelectedStationId(stationId as StationId);
      setSelectedTripId(null);
      setSelectedDisruptionId(null);
      setFollowedTripId(null);
      setShowAlarm(false);
      setPanelMode("focus");
      setDesktopCollapsed(false);
      setSheetSnap((prev) => (prev === "peek" ? "half" : prev));
      setScrollToDetailNonce((n) => n + 1);
      setFocusStationReq((prev) => ({
        id: stationId,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    }
  };

  const handleSelectStation = (stationId: string) => {
    if (!stationById.has(stationId)) return;
    if (stationId === selectedStationId) {
      setSelectedStationId(null);
      setSheetSnap("peek");
      if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
      return;
    }
    setSelectedStationId(stationId as StationId);
    setSelectedTripId(null);
    setSelectedDisruptionId(null);
    setShowAlarm(false);
    setPanelMode("focus");
    setDesktopCollapsed(false);
    setSheetSnap((prev) => (prev === "peek" ? "half" : prev));
    setScrollToDetailNonce((n) => n + 1);
  };

  const handleSelectDisruption = (disruptionId: string) => {
    if (disruptionId === selectedDisruptionId) {
      setSelectedDisruptionId(null);
      setSheetSnap("peek");
      if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
      return;
    }
    setSelectedDisruptionId(disruptionId);
    setSelectedStationId(null);
    setSelectedTripId(null);
    setShowAlarm(false);
    setPanelMode("focus");
    setDesktopCollapsed(false);
    setSheetSnap((prev) => (prev === "peek" ? "half" : prev));
    setScrollToDetailNonce((n) => n + 1);
  };

  const handlePickDisruptionFromHud = (disruptionId: string) => {
    setSelectedDisruptionId(disruptionId);
    setSelectedStationId(null);
    setSelectedTripId(null);
    setShowAlarm(false);
    setPanelMode("focus");
    setShowDisruptionsMenu(false);
    setDesktopCollapsed(false);
    setSheetSnap((prev) => (prev === "peek" ? "half" : prev));
    setScrollToDetailNonce((n) => n + 1);
    setFocusDisruptionReq((prev) => ({ id: disruptionId, nonce: (prev?.nonce ?? 0) + 1 }));
  };

  // Clicking the selected followed train stops following it; clicking elsewhere preserves follow.
  const handleMapClick = (tripId: string | null) => {
    setShowDisruptionsMenu(false);
    if (tripId && tripId === followedTripId && tripId === selectedTripId) {
      setFollowedTripId(null);
      setResetZoomNonce((n) => n + 1);
      setSelectedTripId(null);
      setSelectedStationId(null);
      setSelectedDisruptionId(null);
      setShowAlarm(false);
      setSheetSnap("peek");
      if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
      return;
    }
    if (tripId && tripId !== selectedTripId) {
      handleSelectTrain(tripId);
      return;
    }
    setSelectedTripId(followedTripId);
    setSelectedStationId(null);
    setSelectedDisruptionId(null);
    setShowAlarm(false);
    setSheetSnap("peek");
    if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
  };

  const handleToggleLineFilter = (lineId: string) => {
    const nextLine = selectedLineFilter === lineId ? null : lineId;
    setSelectedLineFilter(nextLine);
    if (nextLine !== null && followedTripId) {
      const followedLineId =
        followedTrain?.lineId ??
        (selectedTrain?.tripId === followedTripId ? selectedTrain.lineId : null);
      if (followedLineId !== null && followedLineId !== nextLine) {
        setFollowedTripId(null);
        setResetZoomNonce((n) => n + 1);
        if (selectedTripId === followedTripId) {
          setSelectedTripId(null);
          setShowAlarm(false);
          setSheetSnap("peek");
          if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
        }
      }
    }
  };

  // Scroll the mobile sheet past the train-count header and filters when tapping a train/station.
  useEffect(() => {
    if (scrollToDetailNonce === 0) return;
    const rafId = requestAnimationFrame(() => {
      const scrollEl = mobileScrollRef.current;
      const detailEl = mobileDetailRef.current;
      if (!scrollEl || !detailEl) return;
      const targetTop = Math.max(
        0,
        Math.round(
          detailEl.getBoundingClientRect().top -
            scrollEl.getBoundingClientRect().top +
            scrollEl.scrollTop,
        ) + 1,
      );
      scrollEl.scrollTop = targetTop;
    });
    return () => cancelAnimationFrame(rafId);
  }, [scrollToDetailNonce]);

  // Auto-scroll the active sheet/panel down to the StopAlarmCard when opened (especially in half snap).
  useEffect(() => {
    if (!showAlarm) return;
    const rafId = requestAnimationFrame(() => {
      const reduceMotion =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const targets: Array<[HTMLDivElement | null, HTMLDivElement | null]> = [
        [mobileScrollRef.current, mobileAlarmRef.current],
        [desktopScrollRef.current, desktopAlarmRef.current],
      ];
      for (const [scrollEl, alarmEl] of targets) {
        if (!scrollEl || !alarmEl || scrollEl.clientHeight === 0) continue;
        const targetTop = Math.max(
          0,
          Math.round(
            alarmEl.getBoundingClientRect().top -
              scrollEl.getBoundingClientRect().top +
              scrollEl.scrollTop -
              8,
          ),
        );
        scrollEl.scrollTo({
          top: targetTop,
          behavior: reduceMotion ? "auto" : "smooth",
        });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [showAlarm]);

  const renderSelectedStationCard = () => {
    if (!selectedStationId) return null;
    const station = stationById.get(selectedStationId);
    const railLineIds = station?.lines.filter((lid) => lineById.get(lid)?.kind === "rail") ?? [];
    const saved = hydrated && isStationSaved(selectedStationId);
    const stationElevatorAlerts = globalAlerts.filter(
      (a) => a.source === "elevator" && a.affectedStationIds.includes(selectedStationId),
    );

    return (
      <div className={styles.stationCard}>
        <div className={styles.stationCardHeader}>
          <div className={styles.stationCardTitleWrap}>
            <span className="type-subheading">{getStationName(selectedStationId)}</span>
            {railLineIds.length > 0 && (
              <div className={styles.stationCardLines}>
                {railLineIds.map((lid) => (
                  <LineTag key={lid} lineId={lid} variant="full" />
                ))}
              </div>
            )}
          </div>
          <div className={styles.stationCardActions}>
            <button
              type="button"
              className={`${styles.stationSaveBtn} ${saved ? styles.stationSaveBtnSaved : ""}`}
              aria-pressed={saved}
              onClick={() => toggleSavedStation(selectedStationId)}
            >
              {saved ? (
                <Check size={13} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Bookmark size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>{saved ? "Saved" : "Save"}</span>
            </button>
            <IconButton
              aria-label="Close station departures"
              onClick={() => {
                setSelectedStationId(null);
                setSheetSnap("peek");
                if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
              }}
            >
              <X size={16} strokeWidth={1.5} />
            </IconButton>
          </div>
        </div>

        <div className={styles.stationQuickLinks}>
          <Link href={`/stations/${selectedStationId}`} className={styles.stationQuickLink}>
            <Clock size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>Timetable &amp; details</span>
          </Link>
          <Link href={`/plan?from=${selectedStationId}`} className={styles.stationQuickLink}>
            <Route size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>Plan from here</span>
          </Link>
        </div>

        {stationElevatorAlerts.length > 0 && (
          <div className={styles.disruptionAlerts}>
            {stationElevatorAlerts.map((alert) => (
              <AlertCard key={alert.id} alert={alert} />
            ))}
          </div>
        )}

        <DepartureBoard
          stationId={selectedStationId}
          embedded
          onSelectTrain={(tripId) => handleSelectTrain(tripId, { follow: true })}
        />
      </div>
    );
  };

  const renderSelectedDisruptionCard = () => {
    if (!selectedDisruption) return null;
    const matchedAlerts = globalAlerts.filter((a) => selectedDisruption.alertIds.includes(a.id));
    const alertsHref = matchedAlerts[0] ? `/alerts#${matchedAlerts[0].id}` : "/alerts";

    return (
      <div className={styles.disruptionCard}>
        <div className={styles.stationCardHeader}>
          <div className={styles.stationCardTitleWrap}>
            <LineTag lineId={selectedDisruption.lineId} variant="full" />
            <span className="type-subheading">{disruptionLabel(selectedDisruption)}</span>
            <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
              Since {formatEpochClockTime(selectedDisruption.sinceMs)}
            </span>
          </div>
          <IconButton
            aria-label="Close disruption details"
            onClick={() => {
              setSelectedDisruptionId(null);
              setSheetSnap("peek");
              if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
            }}
          >
            <X size={16} strokeWidth={1.5} />
          </IconButton>
        </div>

        {matchedAlerts.length > 0 && (
          <div className={styles.disruptionAlerts}>
            {matchedAlerts.map((alert) => (
              <AlertCard key={alert.id} alert={alert} />
            ))}
          </div>
        )}

        <Link
          href={alertsHref}
          className={`type-small hairline-link ${styles.disruptionAlertsLink}`}
        >
          See all alerts
        </Link>
      </div>
    );
  };

  const armQuickStopAlarm = (
    trainMeta: Pick<TrackedTrain, "tripId" | "lineId" | "headsign" | "delaySec">,
    stop: { stationId: StationId; arrivalSec: number; delaySec?: number },
    leadMinutes: StopAlarmLeadMinutes,
    options?: { previousPushId?: string; toast?: boolean },
  ) => {
    if (options?.previousPushId && !SAMPLE_DATA_ONLY) {
      void unregisterAlarmPush({ id: options.previousPushId, tripId: trainMeta.tripId });
    }
    const delaySec = stop.delaySec ?? trainMeta.delaySec;
    armStopAlarm?.({
      tripId: trainMeta.tripId,
      lineId: trainMeta.lineId,
      headsign: trainMeta.headsign,
      stationId: stop.stationId,
      leadMinutes,
      arrivalSec: stop.arrivalSec,
      delaySec,
      alarmSec: stop.arrivalSec - leadMinutes * 60,
    });
    if (!SAMPLE_DATA_ONLY && notificationPrefs?.enabled && notificationPrefs?.stopAlarms) {
      void registerAlarmPush(
        {
          tripId: trainMeta.tripId,
          stationId: stop.stationId,
          leadMinutes,
          lineId: trainMeta.lineId,
          headsign: trainMeta.headsign,
          arrivalSec: stop.arrivalSec,
        },
        { requestPermission: false },
      ).then((reg) => {
        if (reg) {
          updateStopAlarm?.(trainMeta.tripId, (cur) => ({ ...cur, pushRegistrationId: reg.id }));
        }
      });
    }
    if (options?.toast) {
      showToast?.(`Alarm set for ${leadMinutes} min before ${getStationName(stop.stationId)}`, {
        durationMs: 5000,
        actionLabel: "Change",
        onAction: () => {
          dismissToast?.();
          setEditingAlarmTarget({ tripId: trainMeta.tripId, stationId: stop.stationId });
        },
      });
    }
  };

  const handleToggleQuickStopAlarm = (train: TrackedTrain, stop: UpcomingStop) => {
    const existing = stopAlarms.find((a) => a.tripId === train.tripId);
    if (existing?.stationId === stop.stationId && existing.state !== "CANCELED") {
      cancelStopAlarm?.(train.tripId);
      if (!SAMPLE_DATA_ONLY) {
        void unregisterAlarmPush({ id: existing.pushRegistrationId, tripId: train.tripId });
      }
      if (
        editingAlarmTarget?.tripId === train.tripId &&
        editingAlarmTarget.stationId === stop.stationId
      ) {
        setEditingAlarmTarget(null);
      }
      return;
    }
    const leadMinutes = resolveAvailableLeadMinutes(stop.arrivalSec, defaultAlarmLeadMin, nowSec);
    if (leadMinutes === null) return;
    armQuickStopAlarm(train, stop, leadMinutes, {
      previousPushId: existing?.pushRegistrationId,
      toast: true,
    });
  };

  const renderSelectedTrainCard = (alarmRef?: RefObject<HTMLDivElement | null>) => {
    if (!selectedTrain) {
      return (
        <p className="type-small" style={{ margin: 0, color: "var(--text-2)" }}>
          Select a train or station to see live info.
        </p>
      );
    }
    const isFollowing = followedTripId === selectedTrain.tripId;
    const existingAlarm = stopAlarms.find((a) => a.tripId === selectedTrain.tripId) ?? null;
    const lineColor = getLineColor(
      selectedTrain.lineId,
      lineById.get(selectedTrain.lineId)?.color ?? "var(--text-1)",
      resolvedTheme,
    );
    const futureUpcomingStops = sliceUpcomingStopsFromNext(
      selectedTrain.upcomingStops,
      selectedTrain.nextStationId,
    );
    const provenanceLabel = resolveTrainProvenanceLabel(selectedTrain, selectedTrainEstimated);
    const visibleUpcomingStops =
      futureUpcomingStops.length > 3 && !showAllUpcomingStops
        ? futureUpcomingStops.slice(0, 3)
        : futureUpcomingStops;
    const activeUpcomingCount = futureUpcomingStops.filter((s) => !s.skipped).length;
    const heldLabel = trainHeldText(selectedTrain);
    const delayLabel = formatDelay(selectedTrain.delaySec);
    const etaMin = Math.max(1, Math.round(selectedTrain.etaNextSec / 60));
    const syncTrainEntry = syncHighlight?.trains.find((t) => t.tripId === selectedTrain.tripId);
    const riderById =
      syncActive && syncSession ? new Map(syncSession.riders.map((r) => [r.id, r])) : null;
    const syncRidersAboard =
      syncTrainEntry && riderById
        ? syncTrainEntry.occupiedRiderIds
            .map((id) => riderById.get(id))
            .filter((r): r is NonNullable<typeof r> => Boolean(r))
        : [];
    const syncRidersWaiting =
      syncTrainEntry && riderById
        ? syncTrainEntry.waitingRiderIds
            .map((id) => riderById.get(id))
            .filter((r): r is NonNullable<typeof r> => Boolean(r))
        : [];
    const activeTripTrainLabel =
      !syncActive && activeTripRunning && syncTrainEntry
        ? syncTrainEntry.occupiedRiderIds.length > 0
          ? "Your active train"
          : syncTrainEntry.waitingRiderIds.length > 0
            ? "Your next leg"
            : null
        : null;

    const nextPlatformDep =
      nextStationDepartures.find((d) => d.tripId === selectedTrain.tripId) ?? null;
    const effectiveNextPlatform = nextPlatformDep?.platformCode || selectedTrain.nextPlatformCode;
    const nextPlatformChanged = Boolean(nextPlatformDep?.platformChanged);
    const displayTrain =
      effectiveNextPlatform !== selectedTrain.nextPlatformCode
        ? { ...selectedTrain, nextPlatformCode: effectiveNextPlatform }
        : selectedTrain;
    const positionText = formatTrainMicroLocation(displayTrain, stationNameById);

    return (
      <div className={styles.trainCard}>
        <div className={styles.trainCardTop} data-testid="train-card-header">
          <div className={styles.trainCardHeading}>
            <div className={styles.trainCardTopRow}>
              <LineTag lineId={selectedTrain.lineId} variant="full" />
              {heldLabel && <span className={styles.heldBadge}>{heldLabel}</span>}
            </div>
            <span className="type-subheading">Toward {selectedTrain.headsign}</span>
          </div>
          <div className={styles.trainHeaderActions}>
            {isFollowing ? (
              <>
                <Button variant="primary" className={styles.headerFollowBtn} disabled>
                  Following
                </Button>
                <Button
                  variant="quiet"
                  className={styles.headerFollowBtn}
                  onClick={() => {
                    setFollowedTripId(null);
                    setResetZoomNonce((n) => n + 1);
                    setSelectedTripId(null);
                    setShowAlarm(false);
                    setSheetSnap("peek");
                    if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
                  }}
                >
                  Stop following
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                className={styles.headerFollowBtn}
                onClick={() => setFollowedTripId(selectedTrain.tripId)}
              >
                Follow train
              </Button>
            )}
          </div>
        </div>

        <div className={styles.trainMeta}>
          <p className="type-body">{positionText}</p>
          {activeTripTrainLabel && (
            <p className="type-small-strong" style={{ color: "var(--text-1)" }}>
              {activeTripTrainLabel}
            </p>
          )}
          {syncRidersAboard.length > 0 && (
            <p className="type-small-strong" style={{ color: "var(--text-1)" }}>
              Sync aboard:{" "}
              {syncRidersAboard
                .map((r) => {
                  const name = r.id === syncMyRiderId ? "You" : r.label || "Friend";
                  return r.carPosition ? `${name} (${formatCarPosition(r.carPosition)})` : name;
                })
                .join(", ")}
            </p>
          )}
          {syncRidersWaiting.length > 0 && (
            <p className="type-small-strong" style={{ color: "var(--text-2)" }}>
              Waiting to board:{" "}
              {syncRidersWaiting
                .map((r) => (r.id === syncMyRiderId ? "You" : r.label || "Friend"))
                .join(", ")}
            </p>
          )}
          {futureUpcomingStops.length === 0 &&
            !(selectedTrain.status === "AT_STATION" && selectedTrain.etaNextSec === 0) && (
              <p className="type-small tnum" style={{ color: "var(--text-2)" }}>
                Next: {getStationName(selectedTrain.nextStationId)} in{" "}
                {`${selectedTrainEstimated ? "~" : ""}${etaMin} min`}, Platform{" "}
                {effectiveNextPlatform}
              </p>
            )}
          {nextPlatformChanged && (
            <p className="type-small">
              <span
                className={styles.platformChangedBadge}
                title={
                  nextPlatformDep?.scheduledPlatformCode
                    ? `Normally Platform ${nextPlatformDep.scheduledPlatformCode}`
                    : undefined
                }
              >
                Platform {effectiveNextPlatform} (changed)
              </span>
            </p>
          )}
          {heldLabel && (
            <p className="type-small tnum" style={{ color: "var(--signal-critical)" }}>
              {selectedTrain.heldSinceMs !== undefined
                ? `${heldLabel} · ETA slipped since ${formatEpochClockTime(selectedTrain.heldSinceMs)} without advancing`
                : `${heldLabel} · ETA slipping without advancing`}
            </p>
          )}
          {delayLabel && (
            <p className="type-small" style={{ color: "var(--signal-attention)" }}>
              {selectedTrainEstimated ? `~${delayLabel}` : delayLabel}
            </p>
          )}
          <p className={`${styles.provenanceLine} type-micro`} data-testid="train-provenance">
            {provenanceLabel}
          </p>
        </div>

        {futureUpcomingStops.length > 0 && (
          <section className={styles.upcomingSection} aria-label="Upcoming stops">
            <div className={styles.upcomingHeader}>
              <span className="type-small-strong">Upcoming stops</span>
              <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
                {activeUpcomingCount} {activeUpcomingCount === 1 ? "stop" : "stops"}
                {selectedTrainEstimated ? " · Offline est." : ""}
              </span>
            </div>
            <ol className={styles.upcomingList}>
              {visibleUpcomingStops.map((stop, idx) => {
                const stationName = getStationName(stop.stationId);
                const delayMin = !stop.skipped ? Math.floor((stop.delaySec ?? 0) / 60) : 0;
                const rowPlatform =
                  idx === 0 && stop.stationId === selectedTrain.nextStationId
                    ? effectiveNextPlatform || stop.platformCode
                    : stop.platformCode;
                const isArmed =
                  !stop.skipped &&
                  existingAlarm?.stationId === stop.stationId &&
                  existingAlarm.state !== "CANCELED";
                const lead = stop.skipped
                  ? null
                  : resolveAvailableLeadMinutes(stop.arrivalSec, defaultAlarmLeadMin, nowSec);
                return (
                  <li
                    key={`${stop.stationId}-${idx}`}
                    className={`${styles.upcomingRow} ${
                      stop.skipped ? styles.upcomingRowSkipped : ""
                    }`}
                  >
                    <span
                      className={styles.upcomingDot}
                      aria-hidden="true"
                      style={
                        stop.skipped
                          ? { borderColor: "var(--text-3)", backgroundColor: "transparent" }
                          : { borderColor: lineColor, backgroundColor: lineColor }
                      }
                    />
                    <div className={styles.upcomingStopInfo}>
                      <span className="type-small-strong">{stationName}</span>
                      <span className={`${styles.upcomingMeta} type-micro tnum`}>
                        {rowPlatform ? `Platform ${rowPlatform}` : ""}
                        {stop.skipped ? `${rowPlatform ? " · " : ""}Skipped` : ""}
                        {delayMin >= 1 ? (
                          <span style={{ color: "var(--signal-attention)" }}> +{delayMin}m</span>
                        ) : null}
                      </span>
                    </div>
                    <span className={`${styles.upcomingTime} type-small tnum`}>
                      {`${selectedTrainEstimated ? "~" : ""}${formatClockTime(stop.arrivalSec)}`}
                    </span>
                    {!stop.skipped && (
                      <button
                        type="button"
                        className={`${styles.upcomingBellBtn} ${
                          isArmed ? styles.upcomingBellArmed : ""
                        }`}
                        aria-pressed={isArmed}
                        aria-label={
                          isArmed
                            ? `Cancel stop alarm for ${stationName}`
                            : `Set stop alarm for ${stationName}`
                        }
                        title={
                          isArmed
                            ? "Cancel stop alarm"
                            : lead === null
                              ? "Too close for stop alarm"
                              : `Alert ${lead} min before arrival`
                        }
                        disabled={!isArmed && lead === null}
                        onClick={() => handleToggleQuickStopAlarm(selectedTrain, stop)}
                      >
                        {isArmed ? (
                          <BellRing size={15} strokeWidth={2} aria-hidden="true" />
                        ) : (
                          <Bell size={15} strokeWidth={1.75} aria-hidden="true" />
                        )}
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
            {futureUpcomingStops.length > 3 && (
              <button
                type="button"
                className={styles.upcomingToggleBtn}
                aria-expanded={showAllUpcomingStops}
                onClick={() => setShowAllUpcomingStops((v) => !v)}
              >
                <span>
                  {showAllUpcomingStops
                    ? "Show fewer"
                    : `Show all ${futureUpcomingStops.length} stops`}
                </span>
                <ChevronDown
                  size={15}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  className={`${styles.upcomingChevron} ${
                    showAllUpcomingStops ? styles.upcomingChevronOpen : ""
                  }`}
                />
              </button>
            )}
          </section>
        )}

        <div className={styles.approxBox}>
          <p className="type-small-strong">{APPROXIMATE_POSITION_TITLE}</p>
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            {APPROXIMATE_POSITION_EXPLANATION}
          </p>
        </div>

        {futureUpcomingStops.length === 0 && (
          <>
            <div className={styles.trainActions}>
              <Button variant="secondary" onClick={() => setShowAlarm((v) => !v)}>
                {showAlarm ? "Hide alarm" : "Set stop alarm"}
              </Button>
            </div>
            {showAlarm && (
              <div ref={alarmRef}>
                <StopAlarmCard train={selectedTrain} />
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  const renderPanelBody = (
    compactPeek = false,
    detailRef?: RefObject<HTMLDivElement | null>,
    alarmRef?: RefObject<HTMLDivElement | null>,
  ) => {
    if (compactPeek) {
      return (
        <div
          className={styles.peekInner}
          onPointerDown={(e) => startSheetDrag(e, { ignoreInteractive: true, tapToStep: false })}
        >
          <div className={styles.peekCountWrap}>
            <span className="type-body-strong tnum">
              {filteredTrains.length} {filteredTrains.length === 1 ? "train" : "trains"}
            </span>
            {selectedLineFilter && <LineTag lineId={selectedLineFilter} variant="full" />}
          </div>
          <div className={styles.peekActions}>
            <Button
              variant="quiet"
              className={styles.peekActionBtn}
              onClick={() => {
                setPanelMode("focus");
                setSheetSnap("half");
                if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
              }}
            >
              Filter
            </Button>
            <Button
              variant="quiet"
              className={styles.peekActionBtn}
              onClick={() => {
                setPanelMode("strip");
                setSheetSnap("half");
                if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
              }}
            >
              Strip
            </Button>
            <Button
              variant="quiet"
              className={styles.peekActionBtn}
              onClick={() => {
                setPanelMode("list");
                setSheetSnap("half");
                if (mobileScrollRef.current) mobileScrollRef.current.scrollTop = 0;
              }}
            >
              List
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className={styles.panelInner}>
        <div className={styles.panelHeader}>
          <div
            className={styles.countRow}
            onPointerDown={(e) => startSheetDrag(e, { ignoreInteractive: true, tapToStep: false })}
          >
            <h1 className="type-subheading tnum">
              {filteredTrains.length} {filteredTrains.length === 1 ? "train" : "trains"} running
            </h1>
            <div className={styles.countActions}>
              <Button
                variant="quiet"
                onClick={() => setPanelMode(showStrip ? "focus" : "strip")}
              >
                {showStrip ? "Map focus" : "Line strip"}
              </Button>
              <Button
                variant="quiet"
                onClick={() => setPanelMode(showList ? "focus" : "list")}
              >
                {showList ? "Show map focus" : "Show as list"}
              </Button>
              <IconButton
                className={styles.desktopCollapseBtn}
                aria-label="Collapse train panel"
                title="Collapse panel"
                onClick={() => setDesktopCollapsed(true)}
              >
                <PanelLeftClose size={18} strokeWidth={1.5} />
              </IconButton>
            </div>
          </div>

          <p className={`type-micro ${styles.mapKey}`}>
            <span className={styles.mapKeyItem}>
              <svg width="18" height="18" viewBox="-9 -9 18 18" aria-hidden="true">
                <path d={TRAIN_ARROW_PATH} transform="rotate(90)" fill="var(--text-1)" />
              </svg>
              Train and its direction
            </span>
            <span className={styles.mapKeyItem}>
              <svg width="10" height="10" viewBox="-5 -5 10 10" aria-hidden="true">
                <circle r={3.2} fill="var(--bg)" stroke="var(--text-1)" strokeWidth={1.6} />
              </svg>
              Station
            </span>
            <span className={styles.mapKeyItem}>
              <span className={styles.mapKeyGlow} aria-hidden="true" />
              Delayed
            </span>
            <span className={styles.mapKeyItem}>
              <svg width="16" height="6" viewBox="0 0 16 6" aria-hidden="true">
                <line
                  x1="1"
                  y1="3"
                  x2="15"
                  y2="3"
                  stroke="var(--text-2)"
                  strokeWidth="2.5"
                  strokeDasharray="3 3"
                />
              </svg>
              No service
            </span>
            <span className={styles.mapKeyItem}>
              <svg width="16" height="16" viewBox="-8 -8 16 16" aria-hidden="true">
                <circle r="7" fill="var(--surface-2)" stroke="var(--text-1)" strokeWidth="1" />
                <polygon points="0,-4.9 2.5,-1.3 -2.5,-1.3" fill="var(--text-1)" />
                <polygon points="0,4.9 2.5,1.3 -2.5,1.3" fill="var(--text-1)" />
                <line
                  x1="4.2"
                  y1="-4.2"
                  x2="-4.2"
                  y2="4.2"
                  stroke="var(--surface-2)"
                  strokeWidth="2.4"
                  strokeLinecap="butt"
                />
                <line
                  x1="4.7"
                  y1="-4.7"
                  x2="-4.7"
                  y2="4.7"
                  stroke="var(--text-1)"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
              Elevator out
            </span>
          </p>

          <div className={styles.chipsRow} role="group" aria-label="Filter trains by line">
            {railLines.map((line) => {
              const active = selectedLineFilter === line.id;
              return (
                <FilterChip
                  key={line.id}
                  selected={active}
                  onClick={() => handleToggleLineFilter(line.id)}
                >
                  <LineTag lineId={line.id} variant="full" />
                </FilterChip>
              );
            })}
          </div>

          {syncActive && syncSession && (
            <div className={styles.syncStrip} role="region" aria-label="Active train sync">
              <div className={styles.syncStripHeader}>
                <span className="type-small-strong tnum">
                  Sync {formatShareCode(syncSession.code)}
                </span>
                <Link href={`/sync/${syncSession.code}`} className="type-small hairline-link">
                  Open sync
                </Link>
              </div>
              <div className={styles.syncRidersRow}>
                {syncSession.riders.map((rider) => {
                  const isSelf = rider.id === syncMyRiderId;
                  const palette = SYNC_HIGHLIGHT_COLORS[resolvedTheme];
                  const dotColor = isSelf ? palette.self : palette.friend;
                  const occupiedTrip = syncHighlight?.trains.find((t) =>
                    t.occupiedRiderIds.includes(rider.id),
                  )?.tripId;
                  const pinnedStation = syncHighlight?.stations.find((s) =>
                    s.riderIds.includes(rider.id),
                  )?.stationId;
                  const location = resolveRiderActiveLocation(rider, syncSession);
                  const boardedTrip = syncHighlight
                    ? (occupiedTrip ?? null)
                    : location.boardedTripId;
                  const targetStationId = pinnedStation ?? location.mapStationId;
                  const isFocused = boardedTrip
                    ? selectedTripId === boardedTrip && followedTripId === boardedTrip
                    : selectedStationId === targetStationId;
                  const name = isSelf ? "You" : rider.label || "Friend";
                  return (
                    <button
                      key={rider.id}
                      type="button"
                      className={`${styles.syncRiderBtn} ${
                        isFocused ? styles.syncRiderBtnActive : ""
                      }`}
                      onClick={() => focusMapTarget(boardedTrip, targetStationId)}
                    >
                      <span
                        className={styles.syncRiderDot}
                        style={{ backgroundColor: dotColor }}
                        aria-hidden="true"
                      />
                      <span className="type-small-strong">{name}</span>
                      <span className="type-micro" style={{ color: "var(--text-2)" }}>
                        {boardedTrip
                          ? "On train"
                          : location.arrived
                            ? "Arrived"
                            : getStationName(pinnedStation ?? location.stationId ?? rider.origin)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeTripRunning && activeTrip && (() => {
            const palette = SYNC_HIGHLIGHT_COLORS[resolvedTheme];
            const occupiedTrip =
              syncHighlight?.trains.find((t) => t.occupiedRiderIds.includes("self"))?.tripId ??
              null;
            const waitingTrip =
              syncHighlight?.trains.find((t) => t.waitingRiderIds.includes("self"))?.tripId ??
              null;
            const waitingIsCurrentLeg = Boolean(
              waitingTrip &&
                waitingTrip === activeTrip.itinerary.legs[activeTrip.activeLegIndex]?.tripId,
            );
            const pinnedStation = syncHighlight?.stations[0]?.stationId ?? null;
            const isArrived =
              activeTrip.progress === "ARRIVED" || activeTrip.progress === "LIKELY_ARRIVED";
            const isSelfFocused = occupiedTrip
              ? selectedTripId === occupiedTrip && followedTripId === occupiedTrip
              : Boolean(pinnedStation && selectedStationId === pinnedStation);
            const isWaitingTripFocused = Boolean(
              waitingTrip && selectedTripId === waitingTrip && followedTripId === waitingTrip,
            );
            return (
              <div className={styles.syncStrip} role="region" aria-label="Active trip">
                <div className={styles.syncStripHeader}>
                  <span className="type-small-strong">
                    Trip to {getStationName(activeTrip.destinationStationId)}
                  </span>
                  <Link href="/trip" className="type-small hairline-link">
                    Back to trip ›
                  </Link>
                </div>
                <div className={styles.syncRidersRow}>
                  <button
                    type="button"
                    className={`${styles.syncRiderBtn} ${
                      isSelfFocused ? styles.syncRiderBtnActive : ""
                    }`}
                    onClick={() => focusMapTarget(occupiedTrip, pinnedStation)}
                  >
                    <span
                      className={styles.syncRiderDot}
                      style={{ backgroundColor: palette.self }}
                      aria-hidden="true"
                    />
                    <span className="type-small-strong">You</span>
                    <span className="type-micro" style={{ color: "var(--text-2)" }}>
                      {occupiedTrip
                        ? "On train"
                        : isArrived
                          ? "Arrived"
                          : getStationName(pinnedStation ?? activeTrip.originStationId)}
                    </span>
                  </button>
                  {waitingTrip && (
                    <button
                      type="button"
                      className={`${styles.syncRiderBtn} ${
                        isWaitingTripFocused ? styles.syncRiderBtnActive : ""
                      }`}
                      onClick={() => focusMapTarget(waitingTrip, null)}
                    >
                      <span className="type-small-strong">
                        {waitingIsCurrentLeg && !occupiedTrip ? "Your train" : "Next leg"}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            );
          })()}
        </div>

        {showList ? (
          <div className={styles.trainList} role="list" aria-label="Active trains">
            {filteredTrains.map((train) => {
              const heldLabel = trainHeldText(train);
              return (
                <button
                  key={train.tripId}
                  type="button"
                  role="listitem"
                  className={`${styles.trainListRow} ${train.tripId === selectedTripId ? styles.trainListRowActive : ""}`}
                  onClick={() => handleSelectTrain(train.tripId)}
                >
                  <LineTag lineId={train.lineId} variant="bar" />
                  <div className={styles.trainListText}>
                    <span className="type-small-strong">Toward {train.headsign}</span>
                    <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                      Next {getStationName(train.nextStationId)}, Platform {train.nextPlatformCode}
                    </span>
                  </div>
                  {heldLabel && <span className={styles.heldBadge}>{heldLabel}</span>}
                </button>
              );
            })}
          </div>
        ) : showStrip ? (
          <LineSchematicStrip
            trains={filteredTrains}
            disruptions={visibleDisruptions}
            activeLineIds={selectedLineFilter ? [selectedLineFilter] : undefined}
            selectedTripId={selectedTripId}
            selectedStationId={selectedStationId}
            onSelectTrain={handleSelectTrain}
            onSelectStation={handleSelectStation}
          />
        ) : (
          <div ref={detailRef} className={styles.detailAnchor}>
            {followedTrain && selectedTripId !== followedTrain.tripId && (
              <div className={styles.followingBanner} role="region" aria-label="Followed train">
                <button
                  type="button"
                  className={styles.followingBannerFocus}
                  onClick={() => handleSelectTrain(followedTrain.tripId)}
                >
                  <LineTag lineId={followedTrain.lineId} variant="bar" />
                  <span className="type-small-strong">
                    Following toward {followedTrain.headsign}
                  </span>
                </button>
                <Button
                  variant="quiet"
                  onClick={() => {
                    setFollowedTripId(null);
                    setResetZoomNonce((n) => n + 1);
                  }}
                >
                  Stop
                </Button>
              </div>
            )}
            {selectedDisruption
              ? renderSelectedDisruptionCard()
              : selectedStationId
                ? renderSelectedStationCard()
                : renderSelectedTrainCard(alarmRef)}
          </div>
        )}

        <div className={styles.panelLegal}>
          <p className="type-small tnum" style={{ margin: 0, color: "var(--text-2)" }}>
            {formatOfflineMapStatusLabel(offlineStatus, DEFAULT_OFFLINE_MAP_BYTES, offlineDownload)}
            {" · "}
            <Link href="/settings#settings-offline-heading" className="hairline-link">
              Settings
            </Link>
          </p>

          <div className={styles.panelLegalLinks}>
            <Link href="/privacy" className="type-micro" style={{ color: "var(--text-3)" }}>
              Privacy
            </Link>
            <Link href="/terms" className="type-micro" style={{ color: "var(--text-3)" }}>
              Terms
            </Link>
          </div>
        </div>
      </div>
    );
  };

  const dragProgress =
    dragHeight === null
      ? sheetSnap === "peek"
        ? 0
        : 1
      : Math.max(0, Math.min(1, (dragHeight - 84) / 52));
  const showPeekLayer = sheetSnap === "peek" || dragHeight !== null;
  const showFullLayer = sheetSnap !== "peek" || (dragHeight !== null && dragHeight > 80);

  return (
    <div className={styles.mapPage}>
      <MapCanvas
        active={active}
        trains={mapTrains}
        disruptions={disruptions}
        elevatorStationIds={elevatorStationIds}
        activeLineIds={activeLines}
        selectedTripId={selectedTripId}
        selectedTrain={selectedTrain}
        selectedTrainEstimated={selectedTrainEstimated}
        selectedStationId={selectedStationId}
        followedTripId={followedTripId}
        syncHighlight={syncHighlight}
        desktopPanelWidth={desktopCollapsed ? 0 : desktopWidth}
        focusDisruption={focusDisruptionReq}
        focusStation={focusStationReq}
        resetZoomNonce={resetZoomNonce}
        skipSavedViewport={Boolean(initialTrain || initialStation)}
        onViewportChange={handleViewportChange}
        onMapClick={handleMapClick}
        onStationClick={handleSelectStation}
        onDisruptionClick={handleSelectDisruption}
      />

      {visibleDisruptions.length > 0 && (
        <div
          className={styles.disruptionsHud}
          onKeyDown={(e) => {
            if (e.key === "Escape") setShowDisruptionsMenu(false);
          }}
        >
          <button
            type="button"
            className={styles.disruptionsHudPill}
            aria-expanded={showDisruptionsMenu}
            aria-haspopup="true"
            onClick={() => setShowDisruptionsMenu((open) => !open)}
          >
            <span className={styles.disruptionsDot} aria-hidden="true" />
            <span className="type-small-strong tnum">
              {formatDisruptionSummary(visibleDisruptions)}
            </span>
            <ChevronDown
              size={15}
              strokeWidth={1.75}
              aria-hidden="true"
              className={`${styles.disruptionsChevron} ${
                showDisruptionsMenu ? styles.disruptionsChevronOpen : ""
              }`}
            />
          </button>

          {showDisruptionsMenu && (
            <div
              className={styles.disruptionsMenu}
              role="region"
              aria-label="Active delays and closures"
            >
              {visibleDisruptions.map((d) => {
                const active = selectedDisruptionId === d.id;
                return (
                  <button
                    key={d.id}
                    type="button"
                    className={`${styles.disruptionsRow} ${
                      active ? styles.disruptionsRowActive : ""
                    }`}
                    onClick={() => handlePickDisruptionFromHud(d.id)}
                  >
                    <LineTag lineId={d.lineId} variant="bar" />
                    <span className={styles.disruptionsRowText}>
                      <span className="type-small-strong">{disruptionLabel(d)}</span>
                      <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
                        Since {formatEpochClockTime(d.sinceMs)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Desktop floating collapsible & resizable panel */}
      {desktopCollapsed ? (
        <button
          type="button"
          className={styles.desktopCollapsedPill}
          aria-label="Expand train panel"
          onClick={() => setDesktopCollapsed(false)}
        >
          <PanelLeftOpen size={16} strokeWidth={1.75} aria-hidden="true" />
          <span className="type-small-strong tnum">
            {filteredTrains.length} {filteredTrains.length === 1 ? "train" : "trains"}
          </span>
          {selectedLineFilter && <LineTag lineId={selectedLineFilter} variant="bar" />}
        </button>
      ) : (
        <aside
          className={`${styles.desktopPanel} ${resizingDesktop ? styles.desktopPanelResizing : ""}`}
          style={{ width: desktopWidth }}
          aria-label="Train map panel"
        >
          <div ref={desktopScrollRef} className={styles.desktopPanelScroll}>
            {renderPanelBody(false, undefined, desktopAlarmRef)}
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize train panel"
            aria-valuemin={DESKTOP_PANEL_MIN_PX}
            aria-valuemax={DESKTOP_PANEL_MAX_PX}
            aria-valuenow={desktopWidth}
            tabIndex={0}
            className={styles.desktopResizeHandle}
            onPointerDown={startDesktopResize}
            onPointerMove={moveDesktopResize}
            onPointerUp={endDesktopResize}
            onPointerCancel={endDesktopResize}
            onKeyDown={handleDesktopResizeKey}
          />
        </aside>
      )}

      {/* Mobile bottom sheet: 76px peek (default), 40% of the map, or the whole map below the header */}
      <aside
        ref={sheetRef}
        style={dragHeight === null ? undefined : { height: dragHeight, transition: "none" }}
        className={`${styles.mobileSheet} ${
          sheetSnap === "peek"
            ? styles.sheetPeek
            : sheetSnap === "full"
              ? styles.sheetFull
              : styles.sheetHalf
        }`}
        aria-label="Train map details"
        onPointerMove={moveSheetDrag}
        onPointerUp={(e) => finishSheetDrag(e, false)}
        onPointerCancel={(e) => finishSheetDrag(e, true)}
      >
        {/* Rides on the sheet's top edge; a full sheet hides the map, so it needs no credit. */}
        {sheetSnap !== "full" && <MapAttribution className={styles.sheetAttribution} />}
        <button
          type="button"
          className={styles.sheetHandleBar}
          aria-label="Resize the panel"
          // Drag to resize (snaps to the nearest height or flicks between stops); a tap steps through heights.
          onPointerDown={(e) => startSheetDrag(e, { ignoreInteractive: false, tapToStep: true })}
          // Pointer taps are handled above; this catches the keyboard and screen readers.
          onClick={(e) => {
            if (e.detail === 0) setSheetSnap(nextSnap);
          }}
        >
          <span className={styles.sheetGrip} aria-hidden="true" />
        </button>
        <div ref={mobileScrollRef} className={styles.mobileSheetScroll}>
          {showPeekLayer && (
            <div
              className={`${styles.peekLayer} ${showFullLayer ? styles.peekLayerOverlay : ""}`}
              style={
                showFullLayer
                  ? {
                      opacity: 1 - dragProgress,
                      pointerEvents: dragProgress > 0.3 ? "none" : "auto",
                    }
                  : undefined
              }
            >
              {renderPanelBody(true)}
            </div>
          )}
          {showFullLayer && (
            <div
              className={styles.fullLayer}
              style={
                dragHeight !== null
                  ? {
                      opacity: dragProgress,
                      pointerEvents: dragProgress < 0.45 ? "none" : "auto",
                    }
                  : undefined
              }
            >
              {renderPanelBody(false, mobileDetailRef, mobileAlarmRef)}
            </div>
          )}
        </div>
      </aside>

      {editingAlarm && editingAlarmTarget && (
        <div
          className={styles.alarmScrim}
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingAlarmTarget(null);
          }}
        >
          <div
            className={styles.alarmDialog}
            role="dialog"
            aria-modal="true"
            aria-label="Change stop alarm"
          >
            <div className={styles.alarmDialogHeader}>
              <div>
                <h2 className="type-subheading">
                  Stop alarm · {getStationName(editingAlarm.stationId)}
                </h2>
                <p className="type-small tnum" style={{ color: "var(--text-2)" }}>
                  Toward {editingAlarm.headsign} · Arrives{" "}
                  {`${selectedTrainEstimated ? "~" : ""}${formatClockTime(editingModalArrivalSec)}`}
                </p>
              </div>
              <IconButton
                aria-label="Close stop alarm dialog"
                onClick={() => setEditingAlarmTarget(null)}
              >
                <X size={18} strokeWidth={1.5} />
              </IconButton>
            </div>

            <div className={styles.alarmDialogField}>
              <span className="type-small" style={{ color: "var(--text-2)" }}>
                Alert lead time
              </span>
              <SegmentedControl
                ariaLabel="Alert lead time"
                options={STOP_ALARM_LEAD_OPTIONS.map((mins) => ({
                  value: String(mins) as `${StopAlarmLeadMinutes}`,
                  label: `${mins} min`,
                  disabled: !isStopAlarmLeadSelectable(editingModalArrivalSec, mins, nowSec),
                }))}
                value={String(editingAlarm.leadMinutes) as `${StopAlarmLeadMinutes}`}
                onChange={(val) => {
                  const nextLead = Number(val) as StopAlarmLeadMinutes;
                  armQuickStopAlarm(
                    {
                      tripId: editingAlarm.tripId,
                      lineId: editingAlarm.lineId,
                      headsign: editingAlarm.headsign,
                      delaySec: editingAlarm.delaySec,
                    },
                    {
                      stationId: editingAlarm.stationId,
                      arrivalSec: editingModalArrivalSec,
                      delaySec: editingModalStop?.delaySec,
                    },
                    nextLead,
                    { previousPushId: editingAlarm.pushRegistrationId },
                  );
                }}
              />
            </div>

            <p className="type-body tnum">
              Alarm at {formatClockTime(editingModalArrivalSec - editingAlarm.leadMinutes * 60)} (
              {editingAlarm.leadMinutes} min before)
            </p>

            <div className={styles.alarmDialogActions}>
              <Button
                variant="secondary"
                onClick={() => {
                  cancelStopAlarm?.(editingAlarm.tripId);
                  if (!SAMPLE_DATA_ONLY) {
                    void unregisterAlarmPush({
                      id: editingAlarm.pushRegistrationId,
                      tripId: editingAlarm.tripId,
                    });
                  }
                  setEditingAlarmTarget(null);
                  showToast?.("Alarm removed");
                }}
              >
                Delete alarm
              </Button>
              <Button variant="primary" onClick={() => setEditingAlarmTarget(null)}>
                Done
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
