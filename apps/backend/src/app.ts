import type { BartStaticData } from "@tidebound/bart-math";
import compression from "compression";
import cors from "cors";
import express, { type Express } from "express";

import type { BackendConfig } from "./config";
import { DisruptionWatcher } from "./disruptions/watcher";
import { buildHealthPayload } from "./health";
import type { WebPushService } from "./push/push-service";
import type { SyncBroadcastMeta } from "./realtime/socket";
import { createV1Router } from "./routes/v1";
import { getStaticData } from "./static-data";
import { InMemorySessionStore } from "./stores/session-store";
import { InMemorySnapshotStore } from "./stores/snapshot-store";
import type { RealtimeSnapshot, SessionStore, SnapshotStore, SyncSession } from "./stores/types";

export interface CreateAppOptions {
  staticData?: BartStaticData;
  snapshotStore?: SnapshotStore;
  sessionStore?: SessionStore;
  sessionTtlMs?: number;
  corsOrigin?: BackendConfig["corsOrigin"];
  nowMs?: () => number;
  onSessionPlanned?: (
    session: SyncSession,
    snapshot: RealtimeSnapshot,
    meta?: SyncBroadcastMeta,
  ) => void;
  onEvaluateSession?: (code: string) => SyncSession | null;
  /** Started by the caller. Without one, the app starts its own. */
  disruptionWatcher?: DisruptionWatcher;
  pushService?: WebPushService;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  app.set("trust proxy", 1);
  app.set("etag", false);
  app.use(
    cors({
      origin: options.corsOrigin ?? true,
      maxAge: 86_400,
      exposedHeaders: ["Age", "Date", "ETag"],
    }),
  );
  app.use(compression());
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json(buildHealthPayload());
  });

  const staticData = options.staticData ?? getStaticData();
  const snapshotStore = options.snapshotStore ?? new InMemorySnapshotStore();
  const sessionStore = options.sessionStore ?? new InMemorySessionStore();
  const sessionTtlMs = options.sessionTtlMs ?? 4 * 3600 * 1000;
  let disruptionWatcher = options.disruptionWatcher;
  if (!disruptionWatcher) {
    disruptionWatcher = new DisruptionWatcher({ staticData, snapshotStore, nowMs: options.nowMs });
    disruptionWatcher.start();
  }

  app.use(
    "/v1",
    createV1Router({
      staticData,
      snapshotStore,
      sessionStore,
      sessionTtlMs,
      nowMs: options.nowMs,
      onSessionPlanned: options.onSessionPlanned,
      onEvaluateSession: options.onEvaluateSession,
      disruptions: () => disruptionWatcher.current(),
      heldTrains: () => disruptionWatcher.heldTrains(),
      etdPinnedStations: () => disruptionWatcher.etdPinnedStations(),
      observedDepartures: () => disruptionWatcher.observedDepartures(),
      pushService: options.pushService,
    }),
  );

  return app;
}
