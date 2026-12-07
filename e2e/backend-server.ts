import { meta } from "../packages/bart-data/src/index";
import {
  deriveScheduledDepartures,
  getTransitIndex,
  gtfsWeekdayIndex,
  isServiceActiveOnDate,
  serviceClockToEpochSec,
  shiftGtfsDate,
  type BartStaticData,
} from "../packages/bart-math/src/index";

import { loadConfig } from "../apps/backend/src/config";
import { createBackendServer } from "../apps/backend/src/server";
import { getStaticData } from "../apps/backend/src/static-data";
import { InMemorySnapshotStore } from "../apps/backend/src/stores/snapshot-store";
import type {
  PlannedAdvisory,
  RealtimeSnapshot,
  ServiceAlert,
} from "../apps/backend/src/stores/types";
import { synthesizeBaselineSnapshot } from "../apps/backend/src/sync-sim/synthesizer";

function findActiveWeekday(data: BartStaticData): string {
  const services = Object.values(data.timetable.services);
  let candidate = meta.calendarStartDate;
  while (candidate <= meta.calendarEndDate) {
    if (gtfsWeekdayIndex(candidate) === 2) {
      if (services.some((cal) => isServiceActiveOnDate(cal, candidate))) {
        return candidate;
      }
    }
    candidate = shiftGtfsDate(candidate, 1);
  }
  throw new Error("No active weekday found in dataset");
}

function buildBaselineAlerts(pinnedNowMs: number): {
  alerts: ServiceAlert[];
  plannedAdvisories: PlannedAdvisory[];
} {
  return {
    alerts: [
      {
        id: "e2e-service-alert-1",
        source: "gtfs-rt",
        header: "Yellow line trains running on weekday schedule",
        description: "Seeded deterministic advisory for end-to-end verification.",
        effect: "OTHER_EFFECT",
        activePeriods: [{ startEpochSec: Math.floor(pinnedNowMs / 1000) - 600 }],
        affectedLineIds: ["yellow"],
        affectedStationIds: ["ROCK", "EMBR"],
      },
      {
        id: "e2e-elevator-alert-1",
        source: "elevator",
        header: "Embarcadero and Lake Merritt elevator out of service",
        description: "Street-to-concourse elevator temporarily out of service for maintenance.",
        effect: "ACCESSIBILITY_ISSUE",
        activePeriods: [{ startEpochSec: Math.floor(pinnedNowMs / 1000) - 900 }],
        affectedLineIds: [],
        affectedStationIds: ["EMBR", "LAKE"],
      },
    ],
    plannedAdvisories: [
      {
        id: "e2e-planned-1",
        kind: "service",
        title: "Single-tracking near Bay Fair and Hayward on upcoming weekend",
        url: "https://www.bart.gov/news/articles/2026/news20260101",
        publishedDate: "2026-12-01",
      },
    ],
  };
}

interface SimTickBody {
  deltaMs?: number;
  nowMs?: number;
  tripDelays?: Record<string, number> | null;
  canceledTripIds?: string[] | null;
  dropOriginStopTripIds?: string[] | null;
  excludedTripIds?: string[] | null;
}

async function main() {
  const staticData = getStaticData();
  const index = getTransitIndex(staticData);
  const activeWeekday = findActiveWeekday(staticData);
  const pinnedNowMs =
    serviceClockToEpochSec({
      serviceDate: activeWeekday,
      timeSec: 8 * 3600 + 30 * 60,
    }) * 1000;

  // Preserve Stage-1 baseline: 2nd departure in each direction at EMBR has delaySec=240.
  const baseTripDelays: Record<string, number> = {};
  const embrDirCounts = new Map<string, number>();
  for (const dep of deriveScheduledDepartures(
    staticData,
    { trips: {} },
    { stationId: "EMBR", now: new Date(pinnedNowMs), limit: 12 },
  )) {
    const count = (embrDirCounts.get(dep.direction) ?? 0) + 1;
    embrDirCounts.set(dep.direction, count);
    if (count === 2) {
      baseTripDelays[dep.tripId] = 240;
    }
  }
  const { alerts: baselineAlerts, plannedAdvisories: baselinePlanned } =
    buildBaselineAlerts(pinnedNowMs);

  let bootNowMs = Date.now();
  let frozenNowMs: number | null = null;
  let simTripDelays: Record<string, number> = {};
  let simCanceledTripIds: string[] = [];
  let simDropOriginStopTripIds: string[] = [];
  let simExcludedTripIds: string[] = [];

  const readNowMs = () => frozenNowMs ?? pinnedNowMs + (Date.now() - bootNowMs);

  const buildSnapshot = (targetNowMs: number, version: number): RealtimeSnapshot =>
    synthesizeBaselineSnapshot(staticData, targetNowMs, {
      index,
      version,
      tripDelays: { ...baseTripDelays, ...simTripDelays },
      canceledTripIds: simCanceledTripIds,
      dropOriginStopTripIds: simDropOriginStopTripIds,
      excludedTripIds: simExcludedTripIds,
      alerts: baselineAlerts,
      plannedAdvisories: baselinePlanned,
    }).snapshot;

  // Ensure session expiresAtMs > Date.now() in browser even when pinnedNowMs is in the past.
  const sessionTtlMs = Math.max(4 * 3600_000, Date.now() - pinnedNowMs + 4 * 3600_000);
  const port = Number(process.env.E2E_API_PORT ?? process.env.PORT ?? 4399);

  const config = {
    ...loadConfig({
      ...process.env,
      PORT: String(port),
      RAW_LOG_DIR: "off",
      SYNC_LOG_DIR: "off",
      STATE_DIR: "off",
      WEB_PUSH_ENABLED: "false",
    }),
    sessionTtlMs,
  };

  const snapshotStore = new InMemorySnapshotStore(buildSnapshot(pinnedNowMs, 1));

  const server = createBackendServer({
    config,
    staticData,
    snapshotStore,
    nowMs: readNowMs,
    enablePoller: false,
  });

  // E2E-only time-travel endpoints
  server.app.post("/__sim/tick", (req, res) => {
    const body = (req.body ?? {}) as SimTickBody;
    if (typeof body.nowMs === "number" && Number.isFinite(body.nowMs)) {
      frozenNowMs = body.nowMs;
    } else {
      const delta =
        typeof body.deltaMs === "number" && Number.isFinite(body.deltaMs) ? body.deltaMs : 0;
      frozenNowMs = readNowMs() + delta;
    }

    if (body.tripDelays === null) {
      simTripDelays = {};
    } else if (body.tripDelays && typeof body.tripDelays === "object") {
      simTripDelays = { ...simTripDelays, ...body.tripDelays };
    }
    if (body.canceledTripIds === null) {
      simCanceledTripIds = [];
    } else if (Array.isArray(body.canceledTripIds)) {
      simCanceledTripIds = body.canceledTripIds;
    }
    if (body.dropOriginStopTripIds === null) {
      simDropOriginStopTripIds = [];
    } else if (Array.isArray(body.dropOriginStopTripIds)) {
      simDropOriginStopTripIds = body.dropOriginStopTripIds;
    }
    if (body.excludedTripIds === null) {
      simExcludedTripIds = [];
    } else if (Array.isArray(body.excludedTripIds)) {
      simExcludedTripIds = body.excludedTripIds;
    }

    const nextVersion = snapshotStore.get().version + 1;
    const nextSnapshot = buildSnapshot(frozenNowMs, nextVersion);
    snapshotStore.update(() => nextSnapshot);
    server.evaluateNow();
    const snapshotMeta = {
      version: nextSnapshot.version,
      updatedAtMs: frozenNowMs,
      ageMs: 0,
      stale: false,
    };
    for (const session of server.sessionStore.listActive(frozenNowMs)) {
      server.io.to(`sync:${session.code}`).emit("sync:state", {
        session,
        snapshot: snapshotMeta,
      });
    }
    res.json({ nowMs: frozenNowMs, snapshotVersion: nextSnapshot.version });
  });

  server.app.post("/__sim/reset", (_req, res) => {
    frozenNowMs = null;
    bootNowMs = Date.now();
    simTripDelays = {};
    simCanceledTripIds = [];
    simDropOriginStopTripIds = [];
    simExcludedTripIds = [];
    server.disruptionWatcher.reset();
    const nextVersion = snapshotStore.get().version + 1;
    const resetSnap = buildSnapshot(pinnedNowMs, nextVersion);
    snapshotStore.update(() => resetSnap);
    server.evaluateNow();
    res.json({ ok: true, nowMs: readNowMs(), snapshotVersion: resetSnap.version });
  });

  const boundPort = await server.start(port);
  console.log(
    `[e2e-backend] listening on http://127.0.0.1:${boundPort} (pinned ${activeWeekday} 08:30 PT)`,
  );

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[e2e-backend] failed to start:", err);
  process.exit(1);
});
