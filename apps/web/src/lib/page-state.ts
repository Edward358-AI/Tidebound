import type { StationId } from "@tidebound/bart-data";
import type { SyncPadding } from "@tidebound/bart-math";
import { STORAGE_KEYS } from "@tidebound/bart-ui";

import type { MapSheetSnap } from "./sheet-drag";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const PAGE_STATE_TTL_MS = 4 * 60 * 60 * 1000;
export const STANDALONE_RESUME_RESET_MS = 30_000;

export interface MapViewportState {
  center: [number, number];
  zoom: number;
}

/**
 * Only these slices survive full reloads (Ctrl+R / Ctrl+Shift+R) and iOS Home Screen app close.
 */
export interface PersistentHomeState {
  carouselIndex: number;
  previewStationId: StationId | null;
}

export interface PersistentDeparturesState {
  selectedStation: StationId | null;
}

export interface PersistentSyncTabState {
  mobileTab: "start" | "join";
}

export interface PersistentStateMap {
  home: PersistentHomeState;
  departures: PersistentDeparturesState;
  syncActiveTab: PersistentSyncTabState;
}

export type PersistentStateKey = keyof PersistentStateMap;

/**
 * Everything below stays in JS module memory across in-app route swaps and resets on reload / iOS close.
 */
export interface HomeDraftState {
  fromStation: StationId | null;
  toStation: StationId | null;
  activeTabId: "arrivals" | "tracking" | "alarms" | "sync";
}

export interface SyncHomePageState {
  mobileTab: "start" | "join";
  startOrigin: StationId | null;
  startName: string;
  startDest: StationId | null;
  moreOpen: boolean;
  nexusHint: StationId | null;
  padding: SyncPadding;
  rawCode: string;
  joinOrigin: StationId | null;
  joinName: string;
}

export interface SyncRoomJoinDraft {
  joinOrigin: StationId | null;
  joinName: string;
  watchOnly: boolean;
}

export interface SyncRoomPageState {
  byCode: Record<string, SyncRoomJoinDraft>;
}

export interface PlanPageState {
  fromStation: StationId | null;
  toStation: StationId | null;
  mode: "now" | "depart" | "arrive";
  dateInput: string;
  timeInput: string;
  laterOffsetSec: number;
  laterFromSec: number | null;
  mobileFormOpen: boolean;
  avoidElevatorOutages?: boolean;
}

export interface MapPageState {
  selectedLineFilter: string | null;
  selectedTripId: string | null;
  selectedStationId: StationId | null;
  selectedDisruptionId: string | null;
  followedTripId: string | null;
  showList: boolean;
  showStrip?: boolean;
  showAlarm: boolean;
  sheetSnap: MapSheetSnap;
  desktopCollapsed: boolean;
  desktopWidth: number;
  viewport: MapViewportState | null;
}

export interface AlertsPageState {
  sourceFilter: "all" | "gtfs-rt" | "elevator";
  lineFilter: string | null;
  stationFilter: StationId | null;
}

export interface StationsDirectoryPageState {
  query: string;
  viewMode: "az" | "line";
  selectedLineId: string;
  reversed: boolean;
}

export interface StationDetailEntry {
  dayType: "weekday" | "saturday" | "sunday";
  selectedDestKey: string;
}

export interface StationDetailPageState {
  byStationId: Record<string, StationDetailEntry>;
}

export interface SpaStateMap {
  homeDraft: HomeDraftState;
  syncHome: SyncHomePageState;
  syncRoom: SyncRoomPageState;
  plan: PlanPageState;
  map: MapPageState;
  alerts: AlertsPageState;
  stations: StationsDirectoryPageState;
  stationDetail: StationDetailPageState;
}

export type SpaStateKey = keyof SpaStateMap;

interface StoredEntry<T> {
  updatedAtMs: number;
  data: T;
}

type StoredEnvelope = Partial<{ [K in PersistentStateKey]: StoredEntry<PersistentStateMap[K]> }>;

function resolvePersistentStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readEnvelope(storage: StorageLike | null): StoredEnvelope {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEYS.pageState);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StoredEnvelope;
  } catch {
    return {};
  }
}

function sanitizePersistentSlice<K extends PersistentStateKey>(
  key: K,
  rawData: unknown,
): PersistentStateMap[K] | null {
  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) return null;
  const obj = rawData as Record<string, unknown>;
  if (key === "home") {
    const carouselIndex =
      typeof obj.carouselIndex === "number" && Number.isFinite(obj.carouselIndex)
        ? Math.max(0, Math.floor(obj.carouselIndex))
        : 0;
    const previewStationId =
      typeof obj.previewStationId === "string" && obj.previewStationId.length > 0
        ? (obj.previewStationId as StationId)
        : null;
    return { carouselIndex, previewStationId } as PersistentStateMap[K];
  }
  if (key === "departures") {
    const selectedStation =
      typeof obj.selectedStation === "string" && obj.selectedStation.length > 0
        ? (obj.selectedStation as StationId)
        : null;
    return { selectedStation } as PersistentStateMap[K];
  }
  if (key === "syncActiveTab") {
    const mobileTab = obj.mobileTab === "join" ? "join" : "start";
    return { mobileTab } as PersistentStateMap[K];
  }
  return null;
}

export function readPersistentSlice<K extends PersistentStateKey>(
  key: K,
  nowMs: number = Date.now(),
  storage?: StorageLike,
): PersistentStateMap[K] | null {
  const store = resolvePersistentStorage(storage);
  const env = readEnvelope(store);
  const entry = env[key];
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.updatedAtMs !== "number" || !Number.isFinite(entry.updatedAtMs)) return null;
  if (nowMs - entry.updatedAtMs > PAGE_STATE_TTL_MS) return null;
  return sanitizePersistentSlice(key, entry.data);
}

export function writePersistentSlice<K extends PersistentStateKey>(
  key: K,
  data: PersistentStateMap[K],
  nowMs: number = Date.now(),
  storage?: StorageLike,
): void {
  const store = resolvePersistentStorage(storage);
  if (!store) return;
  try {
    const sanitized = sanitizePersistentSlice(key, data);
    if (!sanitized) return;
    const env = readEnvelope(store);
    const next: StoredEnvelope = {};
    for (const k of ["home", "departures", "syncActiveTab"] as const) {
      if (k === key) continue;
      const entry = env[k];
      if (!entry || typeof entry !== "object") continue;
      if (
        typeof entry.updatedAtMs === "number" &&
        Number.isFinite(entry.updatedAtMs) &&
        nowMs - entry.updatedAtMs <= PAGE_STATE_TTL_MS
      ) {
        const cleanOther = sanitizePersistentSlice(k, entry.data);
        if (cleanOther) {
          (next as Record<string, unknown>)[k] = {
            updatedAtMs: entry.updatedAtMs,
            data: cleanOther,
          };
        }
      }
    }
    (next as Record<string, unknown>)[key] = { updatedAtMs: nowMs, data: sanitized };
    store.setItem(STORAGE_KEYS.pageState, JSON.stringify(next));
  } catch {
    // Ignore quota / private browsing errors.
  }
}

// Pure SPA-session memory: persists across route swaps, resets on reload or iOS app close.
const spaStateStore: Partial<{ [K in SpaStateKey]: SpaStateMap[K] }> = {};
const spaScrollStore = new Map<string, number>();

export function readSpaSlice<K extends SpaStateKey>(key: K): SpaStateMap[K] | null {
  return (spaStateStore[key] as SpaStateMap[K] | undefined) ?? null;
}

export function writeSpaSlice<K extends SpaStateKey>(key: K, data: SpaStateMap[K]): void {
  (spaStateStore as Record<string, unknown>)[key] = data;
}

export function readSpaScroll(pathname: string): number | null {
  const y = spaScrollStore.get(pathname);
  return typeof y === "number" && Number.isFinite(y) ? y : null;
}

export function writeSpaScroll(pathname: string, scrollY: number): void {
  if (!pathname || !Number.isFinite(scrollY)) return;
  spaScrollStore.set(pathname, Math.max(0, Math.round(scrollY)));
}

export function clearSpaState(): void {
  for (const key of Object.keys(spaStateStore)) {
    delete (spaStateStore as Record<string, unknown>)[key];
  }
  spaScrollStore.clear();
}

const spaResetListeners = new Set<() => void>();
let hiddenAtMs: number | null = null;
let detachResumeListeners: (() => void) | null = null;

export function isStandaloneDisplay(): boolean {
  if (typeof window === "undefined") return false;
  const navStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const mediaStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches === true;
  return navStandalone || mediaStandalone;
}

export function shouldResetSpaStateOnResume(params: {
  standalone: boolean;
  hiddenAtMs: number | null;
  resumedAtMs: number;
  thresholdMs?: number;
}): boolean {
  const threshold = params.thresholdMs ?? STANDALONE_RESUME_RESET_MS;
  return (
    params.standalone &&
    params.hiddenAtMs !== null &&
    params.resumedAtMs - params.hiddenAtMs >= threshold
  );
}

export function handleStandaloneResume(params: {
  standalone: boolean;
  hiddenAtMs: number | null;
  resumedAtMs: number;
  thresholdMs?: number;
}): boolean {
  if (!shouldResetSpaStateOnResume(params)) return false;
  clearSpaState();
  for (const listener of spaResetListeners) {
    listener();
  }
  return true;
}

function attachResumeListenersIfNeeded(): void {
  if (detachResumeListeners || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  const onHide = () => {
    if (hiddenAtMs === null) {
      hiddenAtMs = Date.now();
    }
  };
  const onResume = () => {
    const startHidden = hiddenAtMs;
    hiddenAtMs = null;
    handleStandaloneResume({
      standalone: isStandaloneDisplay(),
      hiddenAtMs: startHidden,
      resumedAtMs: Date.now(),
    });
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      onHide();
    } else if (document.visibilityState === "visible") {
      onResume();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onHide);
  window.addEventListener("pageshow", onResume);
  detachResumeListeners = () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onHide);
    window.removeEventListener("pageshow", onResume);
    detachResumeListeners = null;
  };
}

export function subscribeSpaStateReset(listener: () => void): () => void {
  spaResetListeners.add(listener);
  attachResumeListenersIfNeeded();
  return () => {
    spaResetListeners.delete(listener);
    if (spaResetListeners.size === 0 && detachResumeListeners) {
      detachResumeListeners();
    }
  };
}

export function clearPageState(storage?: StorageLike): void {
  clearSpaState();
  const store = resolvePersistentStorage(storage);
  if (!store) return;
  try {
    store.removeItem(STORAGE_KEYS.pageState);
  } catch {
    // Ignore storage removal errors.
  }
}

export function resolveSyncHomeMobileTab(params: {
  hasActiveSync: boolean;
  savedMobileTab: "start" | "join" | null | undefined;
  spaMobileTab: "start" | "join" | null | undefined;
}): "start" | "join" {
  if (params.spaMobileTab === "start" || params.spaMobileTab === "join") {
    return params.spaMobileTab;
  }
  if (
    params.hasActiveSync &&
    (params.savedMobileTab === "start" || params.savedMobileTab === "join")
  ) {
    return params.savedMobileTab;
  }
  return "start";
}

export function resolvePlanInitialState(
  urlParams: {
    from: StationId | null;
    to: StationId | null;
    mode: "now" | "depart" | "arrive" | null;
    time: string | null;
  },
  saved: Partial<PlanPageState> | null,
  fallbackDateTime: { date: string; time: string },
): PlanPageState & { hasScheduledTimeOverride: boolean } {
  const hasExplicitStation = Boolean(urlParams.from || urlParams.to);
  const mode = urlParams.mode ?? saved?.mode ?? "now";

  const paramDate = urlParams.time?.split("T")[0];
  const paramClock = urlParams.time?.split("T")[1];
  const validParamDate = paramDate && /^\d{4}-\d{2}-\d{2}$/.test(paramDate) ? paramDate : null;
  const validParamClock = paramClock && /^\d{2}:\d{2}$/.test(paramClock) ? paramClock : null;

  const validSavedDate =
    saved?.dateInput && /^\d{4}-\d{2}-\d{2}$/.test(saved.dateInput) ? saved.dateInput : null;
  const validSavedClock =
    saved?.timeInput && /^\d{2}:\d{2}$/.test(saved.timeInput) ? saved.timeInput : null;

  const restoreScheduledSaved = mode !== "now" && !validParamDate && !validParamClock;
  const dateInput =
    validParamDate ?? (restoreScheduledSaved ? validSavedDate : null) ?? fallbackDateTime.date;
  const timeInput =
    validParamClock ?? (restoreScheduledSaved ? validSavedClock : null) ?? fallbackDateTime.time;

  const hasScheduledTimeOverride = Boolean(
    validParamDate ||
    validParamClock ||
    (restoreScheduledSaved && validSavedDate && validSavedClock),
  );

  const sameTripAsSaved = !hasExplicitStation && !urlParams.mode && !urlParams.time;

  return {
    fromStation: urlParams.from ?? saved?.fromStation ?? null,
    toStation: urlParams.to ?? saved?.toStation ?? null,
    mode,
    dateInput,
    timeInput,
    laterOffsetSec:
      sameTripAsSaved && typeof saved?.laterOffsetSec === "number" && saved.laterOffsetSec > 0
        ? saved.laterOffsetSec
        : 0,
    laterFromSec: sameTripAsSaved ? (saved?.laterFromSec ?? null) : null,
    mobileFormOpen: saved?.mobileFormOpen ?? false,
    ...(saved?.avoidElevatorOutages !== undefined
      ? { avoidElevatorOutages: saved.avoidElevatorOutages }
      : {}),
    hasScheduledTimeOverride,
  };
}

export function resolveAlertsInitialState(
  urlParams: {
    type: "gtfs-rt" | "elevator" | null;
    line: string | null;
    station: StationId | null;
  },
  saved: Partial<AlertsPageState> | null,
): AlertsPageState {
  return {
    sourceFilter: urlParams.type ?? saved?.sourceFilter ?? "all",
    lineFilter: urlParams.line ?? saved?.lineFilter ?? null,
    stationFilter: urlParams.station ?? saved?.stationFilter ?? null,
  };
}

export function resolveMapInitialState(
  urlParams: {
    line: string | null;
    train: string | null;
    station: StationId | null;
    follow: boolean;
  },
  saved: Partial<MapPageState> | null,
  clampDesktopWidth: (width: number) => number,
): MapPageState {
  const desktopWidth =
    typeof saved?.desktopWidth === "number" && Number.isFinite(saved.desktopWidth)
      ? clampDesktopWidth(saved.desktopWidth)
      : clampDesktopWidth(340);
  const selectedLineFilter = urlParams.line ?? saved?.selectedLineFilter ?? null;

  if (urlParams.train) {
    return {
      selectedLineFilter,
      selectedTripId: urlParams.train,
      selectedStationId: null,
      selectedDisruptionId: null,
      followedTripId: urlParams.follow ? urlParams.train : null,
      showList: saved?.showList ?? false,
      showAlarm: false,
      sheetSnap: "half",
      desktopCollapsed: saved?.desktopCollapsed ?? false,
      desktopWidth,
      viewport: null,
    };
  }

  if (urlParams.station) {
    return {
      selectedLineFilter,
      selectedTripId: null,
      selectedStationId: urlParams.station,
      selectedDisruptionId: null,
      followedTripId: null,
      showList: saved?.showList ?? false,
      showAlarm: false,
      sheetSnap: "half",
      desktopCollapsed: saved?.desktopCollapsed ?? false,
      desktopWidth,
      viewport: null,
    };
  }

  const validViewport =
    saved?.viewport &&
    Array.isArray(saved.viewport.center) &&
    saved.viewport.center.length === 2 &&
    saved.viewport.center.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    typeof saved.viewport.zoom === "number" &&
    Number.isFinite(saved.viewport.zoom)
      ? saved.viewport
      : null;

  return {
    selectedLineFilter,
    selectedTripId: saved?.selectedTripId ?? null,
    selectedStationId: saved?.selectedStationId ?? null,
    selectedDisruptionId: saved?.selectedDisruptionId ?? null,
    followedTripId: saved?.followedTripId ?? null,
    showList: saved?.showList ?? false,
    ...(saved?.showStrip && !saved?.showList ? { showStrip: true } : {}),
    showAlarm: saved?.showAlarm ?? false,
    sheetSnap: saved?.sheetSnap ?? "peek",
    desktopCollapsed: saved?.desktopCollapsed ?? false,
    desktopWidth,
    viewport: validViewport,
  };
}

export function resolveDeparturesStation(
  selectedStation: StationId | null | undefined,
  savedStations: readonly StationId[],
  isValidStation?: (id: StationId) => boolean,
): StationId | null {
  if (selectedStation && (!isValidStation || isValidStation(selectedStation))) {
    return selectedStation;
  }
  return savedStations[0] ?? null;
}

export function resolveStationDetailSelection(
  saved: Partial<StationDetailEntry> | null | undefined,
  timetableGroups: readonly {
    dayType: "weekday" | "saturday" | "sunday";
    destinations: readonly { headsign: string; lineId: string }[];
  }[],
): StationDetailEntry {
  const defaultGroup = timetableGroups[0];
  const matchedGroup =
    (saved?.dayType ? timetableGroups.find((g) => g.dayType === saved.dayType) : undefined) ??
    defaultGroup;
  if (!matchedGroup) {
    return { dayType: "weekday", selectedDestKey: "" };
  }
  const destKey = (d: { headsign: string; lineId: string }) => `${d.headsign}::${d.lineId}`;
  const validDest = saved?.selectedDestKey
    ? matchedGroup.destinations.find((d) => destKey(d) === saved.selectedDestKey)
    : undefined;
  const fallbackDest = matchedGroup.destinations[0];
  return {
    dayType: matchedGroup.dayType,
    selectedDestKey: validDest ? destKey(validDest) : fallbackDest ? destKey(fallbackDest) : "",
  };
}
