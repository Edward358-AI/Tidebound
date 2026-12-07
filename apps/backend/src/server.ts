import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import type { BartStaticData } from "@tidebound/bart-math";
import type { Express } from "express";
import type { Server as SocketIOServer } from "socket.io";

import { createApp } from "./app";
import { loadConfig, type BackendConfig } from "./config";
import { DisruptionWatcher } from "./disruptions/watcher";
import { BartPoller } from "./poller/bart-poller";
import { FileRawFeedLogger, NoopRawFeedLogger, type RawFeedLogger } from "./poller/raw-logger";
import { WebPushService } from "./push/push-service";
import { attachRealtime, type SyncBroadcastMeta } from "./realtime/socket";
import { getStaticData } from "./static-data";
import { InMemorySessionStore } from "./stores/session-store";
import { InMemorySnapshotStore } from "./stores/snapshot-store";
import {
  FileSyncTransitionLogger,
  NoopSyncTransitionLogger,
  type SyncTransitionLogger,
} from "./stores/sync-transition-logger";
import type { RealtimeSnapshot, SessionStore, SnapshotStore, SyncSession } from "./stores/types";

export interface BackendServerOptions {
  config?: BackendConfig;
  staticData?: BartStaticData;
  snapshotStore?: SnapshotStore;
  sessionStore?: SessionStore;
  rawLogger?: RawFeedLogger;
  syncTransitionLogger?: SyncTransitionLogger;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  enablePoller?: boolean;
  disruptionWatcher?: DisruptionWatcher;
  pushService?: WebPushService;
}

export interface BackendServer {
  app: Express;
  httpServer: HttpServer;
  io: SocketIOServer;
  staticData: BartStaticData;
  snapshotStore: SnapshotStore;
  sessionStore: SessionStore;
  disruptionWatcher: DisruptionWatcher;
  poller: BartPoller;
  pushService: WebPushService;
  evaluateNow: (opts?: { respectObservers?: boolean }) => void;
  setNowMs: (fn: () => number) => void;
  port: () => number;
  start: (port?: number) => Promise<number>;
  close: () => Promise<void>;
}

export function createBackendServer(options: BackendServerOptions = {}): BackendServer {
  const config = options.config ?? loadConfig();
  const staticData = options.staticData ?? getStaticData();
  const snapshotStore = options.snapshotStore ?? new InMemorySnapshotStore();
  let clockFn: () => number = options.nowMs ?? Date.now;
  const nowMs = (): number => clockFn();
  const syncTransitionLogger =
    options.syncTransitionLogger ??
    (config.syncLogDir
      ? new FileSyncTransitionLogger(config.syncLogDir)
      : new NoopSyncTransitionLogger());
  const sessionStore =
    options.sessionStore ??
    new InMemorySessionStore({
      filePath: config.stateDir ? path.join(config.stateDir, "sessions.json") : null,
      nowMs,
      onTransition: (prev, next, op, ts) => syncTransitionLogger.log(prev, next, op, ts),
    });
  const rawLogger =
    options.rawLogger ??
    (config.logDir ? new FileRawFeedLogger(config.logDir) : new NoopRawFeedLogger());

  const broadcastRef: {
    fn?: (session: SyncSession, snapshot: RealtimeSnapshot, meta?: SyncBroadcastMeta) => void;
  } = {};
  const evaluateSessionRef: {
    fn?: (code: string) => SyncSession | null;
  } = {};

  const disruptionWatcher =
    options.disruptionWatcher ?? new DisruptionWatcher({ staticData, snapshotStore, nowMs });
  disruptionWatcher.start();

  const pushService =
    options.pushService ??
    new WebPushService({
      staticData,
      snapshotStore,
      nowMs,
      enabled: config.pushEnabled,
      vapidPublicKey: config.vapidPublicKey,
      vapidPrivateKey: config.vapidPrivateKey,
      vapidSubject: config.vapidSubject,
      stateFilePath: config.stateDir ? path.join(config.stateDir, "push-state.json") : null,
    });
  pushService.start();

  const app = createApp({
    staticData,
    snapshotStore,
    sessionStore,
    sessionTtlMs: config.sessionTtlMs,
    corsOrigin: config.corsOrigin,
    nowMs,
    disruptionWatcher,
    pushService,
    onSessionPlanned: (session, snapshot, meta) => {
      broadcastRef.fn?.(session, snapshot, meta);
    },
    onEvaluateSession: (code) => evaluateSessionRef.fn?.(code) ?? null,
  });

  const httpServer = createServer(app);
  const realtime = attachRealtime(httpServer, {
    staticData,
    snapshotStore,
    sessionStore,
    sessionTtlMs: config.sessionTtlMs,
    corsOrigin: config.corsOrigin,
    nowMs,
    syncWatcherCount: (code) => pushService.syncWatcherCount(code),
    heldTrains: () => disruptionWatcher.heldTrains(),
    etdPinnedStations: () => disruptionWatcher.etdPinnedStations(),
    observedDepartures: () => disruptionWatcher.observedDepartures(),
    disruptions: () => disruptionWatcher.current(),
    onSyncEvent: (evt) => {
      void pushService.notifySyncEvent(evt);
    },
  });
  broadcastRef.fn = realtime.broadcastPlanned;
  evaluateSessionRef.fn = realtime.evaluateSessionNow;

  const poller = new BartPoller({
    staticData,
    snapshotStore,
    rawLogger,
    config,
    fetchFn: options.fetchFn,
    nowMs,
  });

  const pruneInterval = setInterval(() => {
    const now = nowMs();
    sessionStore.pruneExpired(now);
    pushService.pruneExpired(now);
  }, 60_000);
  pruneInterval.unref?.();

  const start = async (listenPort: number = config.port): Promise<number> => {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        httpServer.off("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListen);
      httpServer.listen(listenPort);
    });
    if (options.enablePoller) {
      poller.start();
    }
    return port();
  };

  const port = (): number => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object") {
      return (addr as AddressInfo).port;
    }
    return config.port;
  };

  const close = async (): Promise<void> => {
    poller.stop();
    disruptionWatcher.stop();
    pushService.stop();
    sessionStore.flush?.();
    await syncTransitionLogger.flush();
    clearInterval(pruneInterval);
    await realtime.dispose();
    if (httpServer.listening) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  };

  return {
    app,
    httpServer,
    io: realtime.io,
    staticData,
    snapshotStore,
    sessionStore,
    disruptionWatcher,
    poller,
    pushService,
    evaluateNow: realtime.evaluateNow,
    setNowMs: (fn: () => number) => {
      clockFn = fn;
    },
    port,
    start,
    close,
  };
}
