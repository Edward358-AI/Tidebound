import type { Header, PMTiles, RangeResponse, Source } from "pmtiles";
import type { AddProtocolAction } from "maplibre-gl";

let pmTilesClassPromise: Promise<typeof PMTiles> | null = null;

function loadPMTiles(): Promise<typeof PMTiles> {
  if (!pmTilesClassPromise) {
    pmTilesClassPromise = import("pmtiles")
      .then((m) => m.PMTiles)
      .catch((err) => {
        pmTilesClassPromise = null;
        throw err;
      });
  }
  return pmTilesClassPromise;
}

export const MAP_OFFLINE_TILES_URL =
  process.env.NEXT_PUBLIC_MAP_OFFLINE_TILES_URL?.trim() || "/map/bay-area-offline.pmtiles";

/** Measured size of `bay-area-offline.pmtiles` (zoom 0–14 around BART, T-22). */
export const DEFAULT_OFFLINE_MAP_BYTES = 43_736_592;

const OFFLINE_OPFS_FILENAME = "bay-area-offline.pmtiles";
const OFFLINE_OPFS_TEMP_FILENAME = "bay-area-offline.pmtiles.part";
// Must not start with "tidebound-" so the service worker activate cleanup never deletes it.
const OFFLINE_CACHE_NAME = "offline-map-v1";
const OFFLINE_PARTS_CACHE_NAME = "offline-map-parts-v1";
const OFFLINE_CACHE_KEY = "/offline/bay-area-offline.pmtiles";
const OFFLINE_PARTS_META_KEY = "/offline/__parts_meta__";
const OFFLINE_PART_KEY_PREFIX = "/offline/__part__/";
const OFFLINE_BG_FETCH_ID = "tidebound-offline-map-v1";
const OFFLINE_MAP_CHANNEL = "tidebound-offline-map";
const OFFLINE_CHUNK_BYTES = 4 * 1024 * 1024;
const OFFLINE_PART_TTL_MS = 24 * 60 * 60 * 1000;
const OFFLINE_RETRY_DELAYS_MS = [1000, 2000, 4000];
const ONLINE_ARCHIVE_TIMEOUT_MS = 6_000;
const PMTILES_MIN_BYTES = 127;

export type OfflineMapBackend = "opfs" | "cache";

export interface OfflineMapStatus {
  saved: boolean;
  bytes: number | null;
  backend: OfflineMapBackend | null;
}

export type OfflineMapDownloadPhase =
  | "idle"
  | "downloading"
  | "saving"
  | "paused"
  | "saved"
  | "error";

export type OfflineMapDownloadMode = "background-fetch" | "sw" | "page" | null;

export interface OfflineMapDownloadState {
  phase: OfflineMapDownloadPhase;
  loadedBytes: number;
  totalBytes: number;
  pct: number;
  mode: OfflineMapDownloadMode;
  error: string | null;
}

interface BackgroundFetchRegistrationLike {
  id?: string;
  downloaded?: number;
  downloadTotal?: number;
  result?: string;
  failureReason?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  abort?: () => Promise<boolean>;
}

interface BackgroundFetchManagerLike {
  fetch: (
    id: string,
    requests: string[],
    options?: {
      title?: string;
      downloadTotal?: number;
      icons?: Array<{ src: string; sizes?: string; type?: string }>;
    },
  ) => Promise<BackgroundFetchRegistrationLike>;
  get?: (id: string) => Promise<BackgroundFetchRegistrationLike | undefined>;
}

interface SwRegistrationWithBgFetch extends ServiceWorkerRegistration {
  backgroundFetch?: BackgroundFetchManagerLike;
}

interface PartsMetaRecord {
  url: string;
  totalBytes: number;
  etag: string | null;
  lastModified: string | null;
  chunkCount: number;
  loadedBytes: number;
  updatedAt: number;
}

class BlobRangeSource implements Source {
  constructor(
    private readonly blob: Blob,
    private readonly key: string,
  ) {}

  getKey(): string {
    return this.key;
  }

  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const data = await this.blob.slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}

function toArrayBuffer(bytes: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return copy.buffer;
}

function makePct(loaded: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
}

function resolveOfflineMapUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    try {
      return new URL(MAP_OFFLINE_TILES_URL, window.location.origin).href;
    } catch {
      return MAP_OFFLINE_TILES_URL;
    }
  }
  return MAP_OFFLINE_TILES_URL;
}

function urlsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const base =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "https://tidebound.invalid";
    const parsedA = new URL(a, base);
    const parsedB = new URL(b, base);
    if (/^https?:/i.test(a) && /^https?:/i.test(b)) {
      return parsedA.href === parsedB.href;
    }
    return `${parsedA.pathname}${parsedA.search}` === `${parsedB.pathname}${parsedB.search}`;
  } catch {
    return false;
  }
}

export function isValidPmtilesHeaderBytes(
  bytes: Uint8Array,
  totalSize: number,
  expectedSize?: number,
): boolean {
  if (!Number.isFinite(totalSize) || totalSize < PMTILES_MIN_BYTES) return false;
  if (typeof expectedSize === "number" && expectedSize > 0 && totalSize !== expectedSize) {
    return false;
  }
  if (bytes.byteLength < 8) return false;
  // "PMTiles" ASCII magic + version byte (2 or 3)
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4d &&
    bytes[2] === 0x54 &&
    bytes[3] === 0x69 &&
    bytes[4] === 0x6c &&
    bytes[5] === 0x65 &&
    bytes[6] === 0x73 &&
    (bytes[7] === 2 || bytes[7] === 3)
  );
}

async function validatePmtilesBlob(blob: Blob, expectedBytes?: number): Promise<void> {
  const headerSlice = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (!isValidPmtilesHeaderBytes(headerSlice, blob.size, expectedBytes)) {
    throw new Error("Downloaded map archive was incomplete or invalid.");
  }
  try {
    const PMTilesCtor = await loadPMTiles();
    const pmtiles = new PMTilesCtor(new BlobRangeSource(blob, "verify://bay-area-offline"));
    await pmtiles.getHeader();
  } catch {
    throw new Error("Downloaded map archive could not be read as PMTiles.");
  }
}

async function getOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
  try {
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
}

async function clearOpfsOfflineFiles(): Promise<void> {
  const root = await getOpfsRoot();
  if (!root) return;
  await root.removeEntry(OFFLINE_OPFS_FILENAME).catch(() => {});
  await root.removeEntry(OFFLINE_OPFS_TEMP_FILENAME).catch(() => {});
}

async function readOpfsBlob(): Promise<Blob | null> {
  const root = await getOpfsRoot();
  if (!root) return null;
  try {
    const handle = await root.getFileHandle(OFFLINE_OPFS_FILENAME);
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function readCacheBlob(): Promise<Blob | null> {
  if (typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(OFFLINE_CACHE_NAME);
    const res = await cache.match(OFFLINE_CACHE_KEY);
    if (!res) return null;
    return await res.blob();
  } catch {
    return null;
  }
}

let cachedOfflinePmtiles: PMTiles | null | undefined;
const offlineMapListeners = new Set<() => void>();

export function onOfflineMapChange(listener: () => void): () => void {
  offlineMapListeners.add(listener);
  return () => {
    offlineMapListeners.delete(listener);
  };
}

export function invalidateOfflinePmtiles(): void {
  cachedOfflinePmtiles = undefined;
  for (const listener of offlineMapListeners) {
    listener();
  }
}

export async function getOfflineMapStatus(): Promise<OfflineMapStatus> {
  const opfsFile = await readOpfsBlob();
  if (opfsFile && opfsFile.size > 0) {
    return { saved: true, bytes: opfsFile.size, backend: "opfs" };
  }
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(OFFLINE_CACHE_NAME);
      const res = await cache.match(OFFLINE_CACHE_KEY);
      if (res) {
        const headerLen = Number(res.headers.get("content-length"));
        const bytes =
          Number.isFinite(headerLen) && headerLen > 0 ? headerLen : (await res.blob()).size;
        if (bytes > 0) {
          return { saved: true, bytes, backend: "cache" };
        }
      }
    } catch {
      // Ignore cache read failures.
    }
  }
  return { saved: false, bytes: null, backend: null };
}

export async function fetchOfflineMapSize(signal?: AbortSignal): Promise<number> {
  try {
    const res = await fetch(MAP_OFFLINE_TILES_URL, { method: "HEAD", signal });
    const len = Number(res.headers.get("content-length"));
    if (res.ok && Number.isFinite(len) && len > 0) {
      return len;
    }
  } catch {
    // Fall back to known archive size when offline or HEAD is unavailable.
  }
  return DEFAULT_OFFLINE_MAP_BYTES;
}

async function openSavedOfflinePmtiles(): Promise<PMTiles | null> {
  if (cachedOfflinePmtiles !== undefined) return cachedOfflinePmtiles;
  const opfsBlob = await readOpfsBlob();
  if (opfsBlob && opfsBlob.size > 0) {
    const PMTilesCtor = await loadPMTiles();
    cachedOfflinePmtiles = new PMTilesCtor(new BlobRangeSource(opfsBlob, "opfs://bay-area-offline"));
    return cachedOfflinePmtiles;
  }
  const cacheBlob = await readCacheBlob();
  if (cacheBlob && cacheBlob.size > 0) {
    const PMTilesCtor = await loadPMTiles();
    cachedOfflinePmtiles = new PMTilesCtor(
      new BlobRangeSource(cacheBlob, "cache://bay-area-offline"),
    );
    return cachedOfflinePmtiles;
  }
  cachedOfflinePmtiles = null;
  return null;
}

// ---- Singleton download manager & cross-route / background sync ----

const IDLE_DOWNLOAD_STATE: OfflineMapDownloadState = {
  phase: "idle",
  loadedBytes: 0,
  totalBytes: 0,
  pct: 0,
  mode: null,
  error: null,
};

let downloadState: OfflineMapDownloadState = { ...IDLE_DOWNLOAD_STATE };
const downloadSubscribers = new Set<(state: OfflineMapDownloadState) => void>();

let activePageAbortController: AbortController | null = null;
let abortedByPageHide = false;
let abortedByUserCancel = false;
let activePageRunPromise: Promise<void> | null = null;
let attachedBgFetch: BackgroundFetchRegistrationLike | null = null;
let attachedBgFetchProgressHandler: (() => void) | null = null;
let interruptedDuringSession = false;

let syncRefCount = 0;
let teardownSyncListeners: (() => void) | null = null;
let swAckWaiter: ((state: OfflineMapDownloadState | { phase: "sw-idle" }) => void) | null = null;
let reconcileInFlight: Promise<OfflineMapDownloadState> | null = null;

function setDownloadState(next: OfflineMapDownloadState): void {
  downloadState = { ...next };
  for (const listener of downloadSubscribers) {
    listener(downloadState);
  }
}

function broadcastPageState(state: OfflineMapDownloadState | { phase: "removed" }): void {
  if (typeof BroadcastChannel !== "function") return;
  try {
    const channel = new BroadcastChannel(OFFLINE_MAP_CHANNEL);
    channel.postMessage({ type: "OFFLINE_MAP_STATE", ...state });
    channel.close();
  } catch {
    // Ignore BroadcastChannel errors.
  }
}

export function getOfflineMapDownloadState(): OfflineMapDownloadState {
  return { ...downloadState };
}

export function subscribeOfflineMapDownload(
  listener: (state: OfflineMapDownloadState) => void,
): () => void {
  downloadSubscribers.add(listener);
  return () => {
    downloadSubscribers.delete(listener);
  };
}

function detachBgFetchListeners(): void {
  if (attachedBgFetch && attachedBgFetchProgressHandler && attachedBgFetch.removeEventListener) {
    attachedBgFetch.removeEventListener("progress", attachedBgFetchProgressHandler);
  }
  attachedBgFetch = null;
  attachedBgFetchProgressHandler = null;
}

function attachBgFetchRegistration(
  bg: BackgroundFetchRegistrationLike,
  fallbackTotal: number,
): void {
  if (attachedBgFetch === bg) return;
  detachBgFetchListeners();
  attachedBgFetch = bg;

  const syncFromBg = () => {
    const loaded = typeof bg.downloaded === "number" ? bg.downloaded : 0;
    const total =
      typeof bg.downloadTotal === "number" && bg.downloadTotal > 0
        ? bg.downloadTotal
        : fallbackTotal || DEFAULT_OFFLINE_MAP_BYTES;
    if (bg.result === "failure") {
      detachBgFetchListeners();
      setDownloadState({
        phase: "error",
        loadedBytes: 0,
        totalBytes: 0,
        pct: 0,
        mode: "background-fetch",
        error:
          bg.failureReason === "quota-exceeded"
            ? "Not enough free storage on this device to save the offline map."
            : "Offline map download was interrupted before finishing.",
      });
      return;
    }
    if (bg.result === "success") {
      // Final verification/commit is handled by sw.js backgroundfetchsuccess, which broadcasts `saved`.
      setDownloadState({
        phase: "saving",
        loadedBytes: total,
        totalBytes: total,
        pct: 100,
        mode: "background-fetch",
        error: null,
      });
      return;
    }
    setDownloadState({
      phase: "downloading",
      loadedBytes: loaded,
      totalBytes: Math.max(total, loaded),
      pct: makePct(loaded, Math.max(total, loaded)),
      mode: "background-fetch",
      error: null,
    });
  };

  attachedBgFetchProgressHandler = syncFromBg;
  bg.addEventListener?.("progress", syncFromBg);
  syncFromBg();
}

function handleExternalStatePayload(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const payload = raw as Record<string, unknown>;
  if (payload.type !== "OFFLINE_MAP_STATE") return;

  const phase = payload.phase;
  if (phase === "sw-idle") {
    if (swAckWaiter) {
      const resolve = swAckWaiter;
      swAckWaiter = null;
      resolve({ phase: "sw-idle" });
    }
    return;
  }

  if (phase === "removed") {
    detachBgFetchListeners();
    interruptedDuringSession = false;
    setDownloadState({ ...IDLE_DOWNLOAD_STATE });
    invalidateOfflinePmtiles();
    return;
  }

  if (
    phase !== "idle" &&
    phase !== "downloading" &&
    phase !== "saving" &&
    phase !== "paused" &&
    phase !== "saved" &&
    phase !== "error"
  ) {
    return;
  }

  const nextState: OfflineMapDownloadState = {
    phase,
    loadedBytes: typeof payload.loadedBytes === "number" ? payload.loadedBytes : 0,
    totalBytes: typeof payload.totalBytes === "number" ? payload.totalBytes : 0,
    pct: typeof payload.pct === "number" ? payload.pct : 0,
    mode:
      payload.mode === "background-fetch" || payload.mode === "sw" || payload.mode === "page"
        ? payload.mode
        : null,
    error: typeof payload.error === "string" ? payload.error : null,
  };

  if (phase === "paused") {
    interruptedDuringSession = true;
  } else if (phase === "saved" || phase === "idle") {
    interruptedDuringSession = false;
  }

  if (phase === "saved") {
    detachBgFetchListeners();
    void clearOpfsOfflineFiles().finally(() => {
      invalidateOfflinePmtiles();
    });
  } else if (phase === "idle" || phase === "error") {
    detachBgFetchListeners();
  }

  setDownloadState(nextState);

  if (swAckWaiter) {
    const resolve = swAckWaiter;
    swAckWaiter = null;
    resolve(nextState);
  }
}

async function getActiveServiceWorkerRegistration(): Promise<SwRegistrationWithBgFetch | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    if (!reg) return null;
    return reg as SwRegistrationWithBgFetch;
  } catch {
    return null;
  }
}

async function readPartsProgress(expectedUrl: string): Promise<{
  meta: PartsMetaRecord;
  loadedBytes: number;
  totalBytes: number;
  chunkCount: number;
  stale: boolean;
} | null> {
  if (typeof caches === "undefined") return null;
  try {
    const cacheKeys = await caches.keys();
    if (!cacheKeys.includes(OFFLINE_PARTS_CACHE_NAME)) return null;
    const partsCache = await caches.open(OFFLINE_PARTS_CACHE_NAME);
    const metaRes = await partsCache.match(OFFLINE_PARTS_META_KEY);
    if (!metaRes) {
      await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
      return null;
    }
    const meta = (await metaRes.json()) as Partial<PartsMetaRecord>;
    const isFresh =
      typeof meta.updatedAt === "number" && Date.now() - meta.updatedAt <= OFFLINE_PART_TTL_MS;
    if (!isFresh || typeof meta.url !== "string" || !urlsMatch(meta.url, expectedUrl)) {
      await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
      return {
        meta: meta as PartsMetaRecord,
        loadedBytes: 0,
        totalBytes: 0,
        chunkCount: 0,
        stale: true,
      };
    }

    const chunkTotal = typeof meta.chunkCount === "number" ? meta.chunkCount : 0;
    let validCount = 0;
    let loadedBytes = 0;
    for (let i = 0; i < chunkTotal; i += 1) {
      const partRes = await partsCache.match(`${OFFLINE_PART_KEY_PREFIX}${i}`);
      if (!partRes) break;
      const len = Number(partRes.headers.get("content-length"));
      const partBytes =
        Number.isFinite(len) && len > 0 ? len : (await partRes.clone().blob()).size;
      if (partBytes <= 0) break;
      loadedBytes += partBytes;
      validCount += 1;
    }

    if (validCount === 0) {
      await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
      return null;
    }

    const totalBytes =
      typeof meta.totalBytes === "number" && meta.totalBytes > 0
        ? meta.totalBytes
        : DEFAULT_OFFLINE_MAP_BYTES;

    return {
      meta: {
        url: meta.url,
        totalBytes,
        etag: typeof meta.etag === "string" ? meta.etag : null,
        lastModified: typeof meta.lastModified === "string" ? meta.lastModified : null,
        chunkCount: validCount,
        loadedBytes,
        updatedAt: meta.updatedAt ?? Date.now(),
      },
      loadedBytes,
      totalBytes,
      chunkCount: validCount,
      stale: false,
    };
  } catch {
    return null;
  }
}

async function querySwDownloadStatus(
  activeWorker: ServiceWorker,
): Promise<OfflineMapDownloadState | null> {
  return await new Promise<OfflineMapDownloadState | null>((resolve) => {
    let settled = false;
    const prevWaiter = swAckWaiter;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (swAckWaiter === onReply) swAckWaiter = null;
      resolve(null);
    }, 500);

    const onReply = (msg: OfflineMapDownloadState | { phase: "sw-idle" }) => {
      prevWaiter?.(msg);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(msg.phase === "sw-idle" ? null : msg);
    };
    swAckWaiter = onReply;

    try {
      activeWorker.postMessage({ type: "OFFLINE_MAP_STATUS" });
    } catch {
      clearTimeout(timer);
      if (swAckWaiter === onReply) swAckWaiter = null;
      resolve(null);
    }
  });
}

export async function reconcileOfflineMapDownload(opts?: {
  autoResumeInterrupted?: boolean;
}): Promise<OfflineMapDownloadState> {
  if (reconcileInFlight) return await reconcileInFlight;

  reconcileInFlight = (async (): Promise<OfflineMapDownloadState> => {
    // 1. If a page download is actively running right now, keep it as-is.
    if (activePageRunPromise && (downloadState.phase === "downloading" || downloadState.phase === "saving")) {
      return getOfflineMapDownloadState();
    }

    const resolvedUrl = resolveOfflineMapUrl();
    const status = await getOfflineMapStatus();
    if (status.saved) {
      detachBgFetchListeners();
      interruptedDuringSession = false;
      if (typeof caches !== "undefined") {
        await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
      }
      if (downloadState.phase !== "idle" && downloadState.phase !== "saved") {
        setDownloadState({ ...IDLE_DOWNLOAD_STATE });
      }
      return getOfflineMapDownloadState();
    }

    // 2. Check active OS Background Fetch first.
    const reg = await getActiveServiceWorkerRegistration();
    if (reg?.backgroundFetch?.get) {
      try {
        const bg = await reg.backgroundFetch.get(OFFLINE_BG_FETCH_ID);
        if (bg) {
          attachBgFetchRegistration(bg, downloadState.totalBytes || DEFAULT_OFFLINE_MAP_BYTES);
          return getOfflineMapDownloadState();
        }
      } catch {
        // Ignore Background Fetch inspection failures.
      }
    }

    // 3. Query active Service Worker chunked download.
    if (reg?.active) {
      const swState = await querySwDownloadStatus(reg.active);
      if (swState && (swState.phase === "downloading" || swState.phase === "saving")) {
        setDownloadState(swState);
        return getOfflineMapDownloadState();
      }
    }

    // 4. Inspect persisted resumable chunks (handles reload / interrupted sleep recovery).
    const partial = await readPartsProgress(resolvedUrl);
    if (partial && !partial.stale && partial.loadedBytes > 0) {
      const paused: OfflineMapDownloadState = {
        phase: "paused",
        loadedBytes: partial.loadedBytes,
        totalBytes: Math.max(partial.totalBytes, partial.loadedBytes),
        pct: makePct(partial.loadedBytes, Math.max(partial.totalBytes, partial.loadedBytes)),
        mode: reg?.active ? "sw" : "page",
        error: downloadState.error,
      };
      setDownloadState(paused);

      const isOnline = typeof navigator === "undefined" || navigator.onLine !== false;
      if (opts?.autoResumeInterrupted && interruptedDuringSession && isOnline) {
        interruptedDuringSession = false;
        void startOfflineMapDownload({ resume: true, expectedBytes: partial.totalBytes });
      }
      return getOfflineMapDownloadState();
    }

    if (downloadState.phase === "downloading" || downloadState.phase === "saving" || downloadState.phase === "paused") {
      setDownloadState({ ...IDLE_DOWNLOAD_STATE });
    }
    return getOfflineMapDownloadState();
  })();

  try {
    return await reconcileInFlight;
  } finally {
    reconcileInFlight = null;
  }
}

export function initOfflineMapDownloadSync(): () => void {
  syncRefCount += 1;
  if (!teardownSyncListeners) {
    let channel: BroadcastChannel | null = null;
    const onChannelMessage = (event: MessageEvent) => {
      handleExternalStatePayload(event.data);
    };
    if (typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel(OFFLINE_MAP_CHANNEL);
        channel.addEventListener("message", onChannelMessage);
      } catch {
        channel = null;
      }
    }

    const onSwMessage = (event: MessageEvent) => {
      handleExternalStatePayload(event.data);
    };
    if (typeof navigator !== "undefined" && navigator.serviceWorker?.addEventListener) {
      navigator.serviceWorker.addEventListener("message", onSwMessage);
    }

    const onVisibleOrOnline = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void reconcileOfflineMapDownload({ autoResumeInterrupted: true });
    };
    const onPageHide = () => {
      if (activePageAbortController) {
        abortedByPageHide = true;
        activePageAbortController.abort();
      }
    };

    if (typeof document !== "undefined" && document.addEventListener) {
      document.addEventListener("visibilitychange", onVisibleOrOnline);
    }
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("online", onVisibleOrOnline);
      window.addEventListener("pagehide", onPageHide);
    }

    teardownSyncListeners = () => {
      if (channel) {
        channel.removeEventListener("message", onChannelMessage);
        channel.close();
      }
      if (typeof navigator !== "undefined" && navigator.serviceWorker?.removeEventListener) {
        navigator.serviceWorker.removeEventListener("message", onSwMessage);
      }
      if (typeof document !== "undefined" && document.removeEventListener) {
        document.removeEventListener("visibilitychange", onVisibleOrOnline);
      }
      if (typeof window !== "undefined" && window.removeEventListener) {
        window.removeEventListener("online", onVisibleOrOnline);
        window.removeEventListener("pagehide", onPageHide);
      }
    };
  }

  return () => {
    syncRefCount = Math.max(0, syncRefCount - 1);
    if (syncRefCount === 0 && teardownSyncListeners) {
      teardownSyncListeners();
      teardownSyncListeners = null;
    }
  };
}

function parseContentRangeTotal(headerValue: string | null): number {
  if (!headerValue) return 0;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(headerValue.trim());
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "name" in err && err.name === "AbortError");
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= OFFLINE_RETRY_DELAYS_MS.length; attempt += 1) {
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      const res = await fetch(url, { ...init, signal });
      if (res.status >= 500 && res.status < 600 && attempt < OFFLINE_RETRY_DELAYS_MS.length) {
        await waitAbortable(OFFLINE_RETRY_DELAYS_MS[attempt]!, signal);
        continue;
      }
      return res;
    } catch (err) {
      if (isAbortError(err) || signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      lastErr = err;
      if (attempt < OFFLINE_RETRY_DELAYS_MS.length) {
        await waitAbortable(OFFLINE_RETRY_DELAYS_MS[attempt]!, signal);
        continue;
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Network error while downloading offline map.");
}

async function readResponseBlobWithProgress(
  res: Response,
  onChunkProgress: (loadedInResponse: number) => void,
): Promise<Blob> {
  if (!res.body || typeof res.body.getReader !== "function") {
    const blob = await res.blob();
    onChunkProgress(blob.size);
    return blob;
  }
  const reader = res.body.getReader();
  const parts: BlobPart[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      parts.push(toArrayBuffer(value));
      loaded += value.byteLength;
      onChunkProgress(loaded);
    }
  }
  return new Blob(parts, { type: "application/octet-stream" });
}

async function checkStorageQuota(expectedBytes: number): Promise<void> {
  if (typeof navigator === "undefined") return;
  if (navigator.storage?.persist) {
    try {
      await navigator.storage.persist();
    } catch {
      // Persistence request is best-effort.
    }
  }
  if (navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      if (
        typeof est.quota === "number" &&
        typeof est.usage === "number" &&
        Number.isFinite(est.quota) &&
        Number.isFinite(est.usage) &&
        est.quota - est.usage < expectedBytes * 1.15
      ) {
        throw new Error("Not enough free storage on this device to save the offline map.");
      }
    } catch (err) {
      if (err instanceof Error && /storage/i.test(err.message)) {
        throw err;
      }
    }
  }
}

async function commitCacheOfflineBlob(blob: Blob, expectedBytes?: number): Promise<number> {
  await validatePmtilesBlob(blob, expectedBytes);
  const cache = await caches.open(OFFLINE_CACHE_NAME);
  await cache.put(
    OFFLINE_CACHE_KEY,
    new Response(blob, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(blob.size),
      },
    }),
  );
  await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
  await clearOpfsOfflineFiles();
  return blob.size;
}

async function runPageChunkedDownload(opts: {
  url: string;
  expectedBytes: number;
  resume: boolean;
}): Promise<void> {
  const ac = new AbortController();
  activePageAbortController = ac;
  abortedByPageHide = false;
  abortedByUserCancel = false;
  interruptedDuringSession = false;

  let offset = 0;
  let totalBytes = opts.expectedBytes || DEFAULT_OFFLINE_MAP_BYTES;
  let etag: string | null = null;
  let lastModified: string | null = null;
  let chunkCount = 0;
  let restartedAfterEtagMismatch = false;

  try {
    if (typeof caches !== "undefined") {
      if (opts.resume) {
        const partial = await readPartsProgress(opts.url);
        if (partial && !partial.stale && partial.loadedBytes > 0) {
          offset = partial.loadedBytes;
          chunkCount = partial.chunkCount;
          totalBytes = partial.totalBytes;
          etag = partial.meta.etag;
          lastModified = partial.meta.lastModified;
        }
      } else {
        await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
      }

      const initialState: OfflineMapDownloadState = {
        phase: "downloading",
        loadedBytes: offset,
        totalBytes: Math.max(totalBytes, offset),
        pct: makePct(offset, Math.max(totalBytes, offset)),
        mode: "page",
        error: null,
      };
      setDownloadState(initialState);

      const partsCache = await caches.open(OFFLINE_PARTS_CACHE_NAME);
      const writeMeta = async () => {
        const meta: PartsMetaRecord = {
          url: opts.url,
          totalBytes,
          etag,
          lastModified,
          chunkCount,
          loadedBytes: offset,
          updatedAt: Date.now(),
        };
        await partsCache.put(
          OFFLINE_PARTS_META_KEY,
          new Response(JSON.stringify(meta), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      };

      for (;;) {
        const rangeEnd = offset + OFFLINE_CHUNK_BYTES - 1;
        const res = await fetchWithRetry(
          opts.url,
          { headers: { range: `bytes=${offset}-${rangeEnd}` } },
          ac.signal,
        );

        if (res.status === 416 && offset > 0) {
          totalBytes = offset;
          break;
        }

        if (!res.ok && res.status !== 206) {
          throw new Error(`Download failed (${res.status}).`);
        }

        const resEtag = res.headers.get("etag") || null;
        const resLastMod = res.headers.get("last-modified") || null;
        const versionChanged =
          offset > 0 &&
          ((etag && resEtag && resEtag !== etag) ||
            (!resEtag && lastModified && resLastMod && resLastMod !== lastModified));

        if (versionChanged && !restartedAfterEtagMismatch) {
          restartedAfterEtagMismatch = true;
          offset = 0;
          chunkCount = 0;
          etag = null;
          lastModified = null;
          const staleKeys = await partsCache.keys().catch(() => []);
          await Promise.all(staleKeys.map((k) => partsCache.delete(k)));
          setDownloadState({
            phase: "downloading",
            loadedBytes: 0,
            totalBytes,
            pct: 0,
            mode: "page",
            error: null,
          });
          continue;
        }

        if (!etag && resEtag) etag = resEtag;
        if (!lastModified && resLastMod) lastModified = resLastMod;

        if (res.status === 200) {
          const headerLen = Number(res.headers.get("content-length"));
          if (Number.isFinite(headerLen) && headerLen > 0) {
            totalBytes = headerLen;
          }
          const fullBlob = await readResponseBlobWithProgress(res, (chunkLoaded) => {
            const effTotal = Math.max(totalBytes, chunkLoaded);
            setDownloadState({
              phase: "downloading",
              loadedBytes: chunkLoaded,
              totalBytes: effTotal,
              pct: makePct(chunkLoaded, effTotal),
              mode: "page",
              error: null,
            });
          });
          setDownloadState({
            phase: "saving",
            loadedBytes: fullBlob.size,
            totalBytes: fullBlob.size,
            pct: 100,
            mode: "page",
            error: null,
          });
          const committedBytes = await commitCacheOfflineBlob(
            fullBlob,
            Number.isFinite(headerLen) && headerLen > 0 ? headerLen : undefined,
          );
          const savedState: OfflineMapDownloadState = {
            phase: "saved",
            loadedBytes: committedBytes,
            totalBytes: committedBytes,
            pct: 100,
            mode: "page",
            error: null,
          };
          setDownloadState(savedState);
          broadcastPageState(savedState);
          invalidateOfflinePmtiles();
          return;
        }

        const rangeTotal = parseContentRangeTotal(res.headers.get("content-range"));
        if (rangeTotal > 0) {
          totalBytes = rangeTotal;
        }

        const chunkBlob = await readResponseBlobWithProgress(res, (chunkLoaded) => {
          const currentLoaded = offset + chunkLoaded;
          const effTotal = Math.max(totalBytes, currentLoaded);
          setDownloadState({
            phase: "downloading",
            loadedBytes: currentLoaded,
            totalBytes: effTotal,
            pct: makePct(currentLoaded, effTotal),
            mode: "page",
            error: null,
          });
        });

        if (chunkBlob.size === 0) break;

        await partsCache.put(
          `${OFFLINE_PART_KEY_PREFIX}${chunkCount}`,
          new Response(chunkBlob, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(chunkBlob.size),
            },
          }),
        );
        chunkCount += 1;
        offset += chunkBlob.size;
        await writeMeta();
        setDownloadState({
          phase: "downloading",
          loadedBytes: offset,
          totalBytes: Math.max(totalBytes, offset),
          pct: makePct(offset, Math.max(totalBytes, offset)),
          mode: "page",
          error: null,
        });

        if (rangeTotal > 0 && offset >= rangeTotal) {
          totalBytes = rangeTotal;
          break;
        }
        if (chunkBlob.size < OFFLINE_CHUNK_BYTES && rangeTotal === 0) {
          totalBytes = offset;
          break;
        }
      }

      setDownloadState({
        phase: "saving",
        loadedBytes: offset,
        totalBytes: totalBytes || offset,
        pct: 100,
        mode: "page",
        error: null,
      });

      const orderedBlobs: Blob[] = [];
      for (let i = 0; i < chunkCount; i += 1) {
        const partRes = await partsCache.match(`${OFFLINE_PART_KEY_PREFIX}${i}`);
        if (!partRes) {
          throw new Error("Missing offline map chunk while finalizing.");
        }
        orderedBlobs.push(await partRes.clone().blob());
      }
      const finalBlob = new Blob(orderedBlobs, { type: "application/octet-stream" });
      const committedBytes = await commitCacheOfflineBlob(
        finalBlob,
        totalBytes > 0 ? totalBytes : undefined,
      );
      const savedState: OfflineMapDownloadState = {
        phase: "saved",
        loadedBytes: committedBytes,
        totalBytes: committedBytes,
        pct: 100,
        mode: "page",
        error: null,
      };
      setDownloadState(savedState);
      broadcastPageState(savedState);
      invalidateOfflinePmtiles();
      return;
    }

    // Rare fallback when `caches` is unavailable: OPFS writable with full validation.
    const root = await getOpfsRoot();
    if (!root) {
      throw new Error("Offline storage isn't available in this browser.");
    }
    const res = await fetchWithRetry(opts.url, {}, ac.signal);
    if (!res.ok) {
      throw new Error(`Download failed (${res.status}).`);
    }
    const headerLen = Number(res.headers.get("content-length"));
    const expectedLen =
      Number.isFinite(headerLen) && headerLen > 0 ? headerLen : totalBytes;

    const partHandle = await root.getFileHandle(OFFLINE_OPFS_TEMP_FILENAME, { create: true });
    const createWritable = (partHandle as { createWritable?: () => Promise<FileSystemWritableFileStream> }).createWritable;
    if (typeof createWritable !== "function" || !res.body) {
      throw new Error("Offline storage isn't available in this browser.");
    }
    const writable = await createWritable.call(partHandle);
    let opfsLoaded = 0;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
        opfsLoaded += value.byteLength;
        const effTotal = Math.max(expectedLen, opfsLoaded);
        setDownloadState({
          phase: "downloading",
          loadedBytes: opfsLoaded,
          totalBytes: effTotal,
          pct: makePct(opfsLoaded, effTotal),
          mode: "page",
          error: null,
        });
      }
      await writable.close();
      const partFile = await partHandle.getFile();
      await validatePmtilesBlob(partFile, Number.isFinite(headerLen) && headerLen > 0 ? headerLen : undefined);
      setDownloadState({
        phase: "saving",
        loadedBytes: partFile.size,
        totalBytes: partFile.size,
        pct: 100,
        mode: "page",
        error: null,
      });
      const finalHandle = await root.getFileHandle(OFFLINE_OPFS_FILENAME, { create: true });
      const moveFn = (partHandle as unknown as { move?: (name: string) => Promise<void> }).move;
      if (typeof moveFn === "function") {
        await moveFn.call(partHandle, OFFLINE_OPFS_FILENAME);
      } else {
        const finalWritable = await finalHandle.createWritable();
        await finalWritable.write(partFile);
        await finalWritable.close();
        await root.removeEntry(OFFLINE_OPFS_TEMP_FILENAME).catch(() => {});
      }
      const savedState: OfflineMapDownloadState = {
        phase: "saved",
        loadedBytes: partFile.size,
        totalBytes: partFile.size,
        pct: 100,
        mode: "page",
        error: null,
      };
      setDownloadState(savedState);
      broadcastPageState(savedState);
      invalidateOfflinePmtiles();
    } catch (err) {
      await writable.abort().catch(() => {});
      await root.removeEntry(OFFLINE_OPFS_TEMP_FILENAME).catch(() => {});
      throw err;
    }
  } catch (err) {
    if (isAbortError(err) || ac.signal.aborted) {
      if (abortedByUserCancel) {
        if (typeof caches !== "undefined") {
          await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
        }
        setDownloadState({ ...IDLE_DOWNLOAD_STATE });
        return;
      }
      if (abortedByPageHide && offset > 0) {
        setDownloadState({
          phase: "paused",
          loadedBytes: offset,
          totalBytes: Math.max(totalBytes, offset),
          pct: makePct(offset, Math.max(totalBytes, offset)),
          mode: "page",
          error: null,
        });
        return;
      }
      setDownloadState({ ...IDLE_DOWNLOAD_STATE });
      return;
    }

    const message = err instanceof Error ? err.message : "Could not save offline map.";
    if (offset > 0) {
      interruptedDuringSession = true;
      setDownloadState({
        phase: "paused",
        loadedBytes: offset,
        totalBytes: Math.max(totalBytes, offset),
        pct: makePct(offset, Math.max(totalBytes, offset)),
        mode: "page",
        error: message,
      });
    } else {
      if (typeof caches !== "undefined") {
        await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
      }
      setDownloadState({
        phase: "error",
        loadedBytes: 0,
        totalBytes: 0,
        pct: 0,
        mode: "page",
        error: message,
      });
    }
  } finally {
    if (activePageAbortController === ac) {
      activePageAbortController = null;
    }
  }
}

async function tryStartSwDownload(
  activeWorker: ServiceWorker,
  url: string,
  expectedBytes: number,
  resume: boolean,
): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const prevWaiter = swAckWaiter;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (swAckWaiter === onAck) swAckWaiter = null;
      resolve(false);
    }, 1500);

    const onAck = (state: OfflineMapDownloadState | { phase: "sw-idle" }) => {
      prevWaiter?.(state);
      if (settled) return;
      if (state.phase === "downloading" || state.phase === "saving" || state.phase === "saved") {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }
    };
    swAckWaiter = onAck;

    try {
      activeWorker.postMessage({
        type: "OFFLINE_MAP_START",
        url,
        expectedBytes,
        resume,
      });
    } catch {
      clearTimeout(timer);
      if (swAckWaiter === onAck) swAckWaiter = null;
      resolve(false);
    }
  });
}

export async function startOfflineMapDownload(opts?: {
  resume?: boolean;
  expectedBytes?: number;
}): Promise<void> {
  initOfflineMapDownloadSync();

  if (downloadState.phase === "downloading" || downloadState.phase === "saving") {
    return await (activePageRunPromise ?? Promise.resolve());
  }

  const resolvedUrl = resolveOfflineMapUrl();
  const resume = opts?.resume !== false;
  const partial = resume ? await readPartsProgress(resolvedUrl) : null;
  const expectedBytes =
    opts?.expectedBytes && opts.expectedBytes > 0
      ? opts.expectedBytes
      : partial?.totalBytes && partial.totalBytes > 0
        ? partial.totalBytes
        : DEFAULT_OFFLINE_MAP_BYTES;

  try {
    await checkStorageQuota(expectedBytes);
  } catch (err) {
    setDownloadState({
      phase: "error",
      loadedBytes: 0,
      totalBytes: 0,
      pct: 0,
      mode: null,
      error: err instanceof Error ? err.message : "Could not start offline map download.",
    });
    return;
  }

  if (!resume && typeof caches !== "undefined") {
    await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
  }

  const hasResumableParts = Boolean(partial && !partial.stale && partial.loadedBytes > 0);
  const reg = await getActiveServiceWorkerRegistration();

  // Tier 1: Background Fetch API (Android Chrome / Chromium PWAs — survives full sleep/close).
  if (!hasResumableParts && reg?.active && reg.backgroundFetch) {
    try {
      const existing = reg.backgroundFetch.get
        ? await reg.backgroundFetch.get(OFFLINE_BG_FETCH_ID)
        : undefined;
      if (existing && (!existing.result || existing.result === "")) {
        attachBgFetchRegistration(existing, expectedBytes);
        return;
      }
      const bg = await reg.backgroundFetch.fetch(OFFLINE_BG_FETCH_ID, [resolvedUrl], {
        title: "Saving Tidebound offline map",
        downloadTotal: expectedBytes,
        icons: [{ src: "/manifest-icon/192", sizes: "192x192", type: "image/png" }],
      });
      attachBgFetchRegistration(bg, expectedBytes);
      return;
    } catch {
      // Fall back to Service Worker or page download when Background Fetch is blocked/unsupported.
    }
  }

  // Tier 2: Service Worker-hosted resumable 4 MB Range download (survives route navigation/reloads).
  if (reg?.active) {
    const startedInSw = await tryStartSwDownload(reg.active, resolvedUrl, expectedBytes, resume);
    if (startedInSw) return;
  }

  // Tier 3: Page-hosted resumable 4 MB Range download.
  activePageRunPromise = runPageChunkedDownload({
    url: resolvedUrl,
    expectedBytes,
    resume,
  });
  try {
    await activePageRunPromise;
  } finally {
    activePageRunPromise = null;
  }
}

export async function cancelOfflineMapDownload(): Promise<void> {
  interruptedDuringSession = false;

  const prevBg = attachedBgFetch;
  detachBgFetchListeners();
  if (prevBg?.abort) {
    await prevBg.abort().catch(() => {});
  } else {
    const bgReg = await getActiveServiceWorkerRegistration();
    if (bgReg?.backgroundFetch?.get) {
      try {
        const bg = await bgReg.backgroundFetch.get(OFFLINE_BG_FETCH_ID);
        if (bg?.abort) await bg.abort().catch(() => {});
      } catch {
        // Ignore Background Fetch abort failures.
      }
    }
  }

  const reg = await getActiveServiceWorkerRegistration();
  if (reg?.active) {
    try {
      reg.active.postMessage({ type: "OFFLINE_MAP_CANCEL" });
    } catch {
      // Ignore SW messaging failures.
    }
  }

  if (activePageAbortController) {
    abortedByUserCancel = true;
    activePageAbortController.abort();
    if (activePageRunPromise) {
      await activePageRunPromise.catch(() => {});
    }
  }

  if (typeof caches !== "undefined") {
    await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
  }
  await clearOpfsOfflineFiles();
  setDownloadState({ ...IDLE_DOWNLOAD_STATE });
}

export async function saveOfflineMap(opts?: {
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}): Promise<{ bytes: number; backend: OfflineMapBackend }> {
  const unsub = subscribeOfflineMapDownload((state) => {
    if (state.phase === "downloading" || state.phase === "saving") {
      opts?.onProgress?.(state.loadedBytes, Math.max(1, state.totalBytes));
    }
  });
  const onAbort = () => {
    void cancelOfflineMapDownload();
  };
  opts?.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await startOfflineMapDownload({ resume: true });
    if (downloadState.phase === "error") {
      throw new Error(downloadState.error ?? "Could not save offline map.");
    }
    const status = await getOfflineMapStatus();
    if (!status.saved || !status.backend) {
      throw new Error(downloadState.error ?? "Offline map did not finish saving.");
    }
    return {
      bytes: status.bytes ?? DEFAULT_OFFLINE_MAP_BYTES,
      backend: status.backend,
    };
  } finally {
    unsub();
    opts?.signal?.removeEventListener("abort", onAbort);
  }
}

export async function removeOfflineMap(): Promise<void> {
  await cancelOfflineMapDownload();
  await clearOpfsOfflineFiles();
  if (typeof caches !== "undefined") {
    await caches.delete(OFFLINE_CACHE_NAME).catch(() => {});
    await caches.delete(OFFLINE_PARTS_CACHE_NAME).catch(() => {});
  }
  setDownloadState({ ...IDLE_DOWNLOAD_STATE });
  broadcastPageState({ phase: "removed" });
  invalidateOfflinePmtiles();
}

export function _resetOfflineMapDownloadManagerForTests(): void {
  detachBgFetchListeners();
  if (activePageAbortController) {
    abortedByUserCancel = true;
    activePageAbortController.abort();
    activePageAbortController = null;
  }
  activePageRunPromise = null;
  abortedByPageHide = false;
  abortedByUserCancel = false;
  interruptedDuringSession = false;
  swAckWaiter = null;
  reconcileInFlight = null;
  if (teardownSyncListeners) {
    teardownSyncListeners();
    teardownSyncListeners = null;
  }
  syncRefCount = 0;
  downloadSubscribers.clear();
  offlineMapListeners.clear();
  cachedOfflinePmtiles = undefined;
  downloadState = { ...IDLE_DOWNLOAD_STATE };
}

export function formatMb(bytes: number): string {
  const mb = bytes / 1_000_000;
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

export function formatOfflineMapStatusLabel(
  status: OfflineMapStatus,
  fallbackBytes = DEFAULT_OFFLINE_MAP_BYTES,
  download?: OfflineMapDownloadState,
): string {
  if (download?.phase === "downloading") {
    return `Saving offline map… ${download.pct}%`;
  }
  if (download?.phase === "saving") {
    return "Saving offline map…";
  }
  if (download?.phase === "paused") {
    return `Offline map paused (${download.pct}%)`;
  }
  return status.saved
    ? `Offline map saved (${formatMb(status.bytes ?? fallbackBytes)})`
    : "Offline map not saved";
}

export function isIosSafariNotStandalone(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const navStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const displayStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches === true;
  return !navStandalone && !displayStandalone;
}

export interface PmtilesArchiveLike {
  getHeader(): Promise<
    Pick<Header, "minZoom" | "maxZoom" | "minLon" | "minLat" | "maxLon" | "maxLat">
  >;
  getZxy(
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<
    { data: ArrayBuffer | ArrayBufferView; cacheControl?: string; expires?: string } | undefined
  >;
}

const DEFAULT_FALLBACK_HEADER: Pick<
  Header,
  "minZoom" | "maxZoom" | "minLon" | "minLat" | "maxLon" | "maxLat"
> = {
  minZoom: 0,
  maxZoom: 14,
  minLon: -123.03,
  minLat: 37.1,
  maxLon: -121.25,
  maxLat: 38.32,
};

function stripHash(url: string): string {
  const idx = url.indexOf("#");
  return idx >= 0 ? url.slice(0, idx) : url;
}

function withTimeoutSignal(
  parent: AbortSignal,
  timeoutMs: number,
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(parent.reason);
  if (parent.aborted) {
    ctrl.abort(parent.reason);
  } else {
    parent.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new Error("PMTiles request timed out")), timeoutMs);
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onAbort);
    },
  };
}

async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Tile-by-tile PMTiles handler: requests each tile from the online archive first, and falls
 * back to the saved offline archive (or empty tile bytes so BART lines never blank) on failure.
 */
export function createFallbackPmtilesHandler(deps?: {
  isOnline?: () => boolean;
  getOnlineArchive?: (url: string) => PmtilesArchiveLike;
  getOfflineArchive?: () => Promise<PmtilesArchiveLike | null>;
  onlineTimeoutMs?: number;
}): AddProtocolAction {
  const onlineCache = new Map<string, PMTiles>();
  const onlineTimeoutMs = deps?.onlineTimeoutMs ?? ONLINE_ARCHIVE_TIMEOUT_MS;
  const isOnline =
    deps?.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const getOnlineArchive = async (archiveUrl: string): Promise<PmtilesArchiveLike> => {
    if (deps?.getOnlineArchive) {
      return deps.getOnlineArchive(archiveUrl);
    }
    let inst = onlineCache.get(archiveUrl);
    if (!inst) {
      const PMTilesCtor = await loadPMTiles();
      inst = new PMTilesCtor(archiveUrl);
      onlineCache.set(archiveUrl, inst);
    }
    return inst;
  };
  const getOfflineArchive = deps?.getOfflineArchive ?? openSavedOfflinePmtiles;

  return async (params, abortController) => {
    if (params.type === "json") {
      const rawUrl = stripHash(params.url);
      const archiveUrl = rawUrl.replace(/^pmtiles:\/\//, "");
      let header: Pick<
        Header,
        "minZoom" | "maxZoom" | "minLon" | "minLat" | "maxLon" | "maxLat"
      > | null = null;

      if (isOnline()) {
        const { signal, cleanup } = withTimeoutSignal(abortController.signal, onlineTimeoutMs);
        try {
          const online = await getOnlineArchive(archiveUrl);
          header = await raceWithSignal(online.getHeader(), signal);
        } catch (err) {
          onlineCache.delete(archiveUrl);
          if (abortController.signal.aborted) throw err;
          header = null;
        } finally {
          cleanup();
        }
      }
      abortController.signal.throwIfAborted();

      if (!header) {
        try {
          const offline = await getOfflineArchive();
          if (offline) header = await offline.getHeader();
        } catch {
          header = null;
        }
      }
      abortController.signal.throwIfAborted();

      const h = header ?? DEFAULT_FALLBACK_HEADER;
      return {
        data: {
          tiles: [`${rawUrl}/{z}/{x}/{y}`],
          minzoom: h.minZoom,
          maxzoom: h.maxZoom,
          bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat],
        },
      };
    }

    const match = /^pmtiles:\/\/(.+)\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
    if (!match) {
      throw new Error("Invalid PMTiles protocol URL");
    }

    const archiveUrl = stripHash(match[1]!);
    const z = Number(match[2]);
    const x = Number(match[3]);
    const y = Number(match[4]);

    if (isOnline()) {
      const { signal, cleanup } = withTimeoutSignal(abortController.signal, onlineTimeoutMs);
      try {
        const online = await getOnlineArchive(archiveUrl);
        const res = await online.getZxy(z, x, y, signal);
        if (abortController.signal.aborted) abortController.signal.throwIfAborted();
        return res
          ? {
              data: toArrayBuffer(res.data),
              cacheControl: res.cacheControl,
              expires: res.expires,
            }
          : { data: new ArrayBuffer(0) };
      } catch (err) {
        if (abortController.signal.aborted) throw err;
        // Online fetch failed or timed out — fall through to saved offline archive.
      } finally {
        cleanup();
      }
    }

    try {
      const offline = await getOfflineArchive();
      if (offline) {
        const res = await offline.getZxy(z, x, y, abortController.signal);
        if (abortController.signal.aborted) abortController.signal.throwIfAborted();
        if (res) {
          return {
            data: toArrayBuffer(res.data),
            cacheControl: res.cacheControl,
            expires: res.expires,
          };
        }
      }
    } catch (err) {
      if (abortController.signal.aborted) throw err;
    }

    return { data: new ArrayBuffer(0) };
  };
}
