import { meta } from "../packages/bart-data/src/index";
import {
  deriveScheduledDepartures,
  deriveTrainPositions,
  gtfsWeekdayIndex,
  isServiceActiveOnDate,
  serviceClockToEpochSec,
  shiftGtfsDate,
  type BartStaticData,
  type RealtimeOverlay,
} from "../packages/bart-math/src/index";

import { loadConfig } from "../apps/backend/src/config";
import { createBackendServer } from "../apps/backend/src/server";
import { getStaticData } from "../apps/backend/src/static-data";
import { InMemorySnapshotStore } from "../apps/backend/src/stores/snapshot-store";
import type {
  RawEtdEstimate,
  RealtimeSnapshot,
  ServiceAlert,
} from "../apps/backend/src/stores/types";

const SEEDED_STATIONS = [
  "ROCK",
  "19TH",
  "RICH",
  "EMBR",
  "MCAR",
  "WOAK",
  "POWL",
  "12TH",
  "DALY",
  "BALB",
  "BAYF",
  "LAKE",
] as const;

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

function buildSeededSnapshot(staticData: BartStaticData, pinnedNowMs: number): RealtimeSnapshot {
  const pinnedDate = new Date(pinnedNowMs);
  const pinnedTimeSec = 8 * 3600 + 30 * 60;
  const stationNameById = new Map(staticData.stations.map((s) => [s.id, s.name]));

  const overlay: RealtimeOverlay = { trips: {} };

  const embrDirCounts = new Map<string, number>();
  for (const dep of deriveScheduledDepartures(
    staticData,
    { trips: {} },
    { stationId: "EMBR", now: pinnedDate, limit: 12 },
  )) {
    const count = (embrDirCounts.get(dep.direction) ?? 0) + 1;
    embrDirCounts.set(dep.direction, count);
    if (count === 2) {
      overlay.trips[dep.tripId] = { tripId: dep.tripId, delaySec: 240 };
    }
  }

  const activeTrains = deriveTrainPositions(staticData, { trips: {} }, pinnedDate, {
    includeBus: false,
  });
  for (const train of activeTrains) {
    if (!overlay.trips[train.tripId]) {
      overlay.trips[train.tripId] = { tripId: train.tripId, delaySec: 0 };
    }
  }

  for (const stationId of SEEDED_STATIONS) {
    const scheduled = deriveScheduledDepartures(
      staticData,
      { trips: {} },
      { stationId, now: pinnedDate, limit: 12 },
    );
    for (const dep of scheduled) {
      if (!overlay.trips[dep.tripId]) {
        overlay.trips[dep.tripId] = { tripId: dep.tripId, delaySec: 0 };
      }
    }
  }

  const etdByStation: Record<string, RawEtdEstimate[]> = {};
  for (const stationId of SEEDED_STATIONS) {
    const upcoming = deriveScheduledDepartures(staticData, overlay, {
      stationId,
      now: pinnedDate,
      limit: 12,
    });
    etdByStation[stationId] = upcoming.map((dep) => ({
      destinationStationId: dep.destinationStationId,
      destinationName: stationNameById.get(dep.destinationStationId) ?? dep.headsign,
      minutes: Math.max(0, Math.round((dep.departureSec - pinnedTimeSec) / 60)),
      isLeaving: dep.departureSec - pinnedTimeSec <= 30,
      platformCode: dep.platformCode,
      direction: dep.direction,
      lineId: dep.lineId,
      length: 8,
      delaySec: dep.delaySec,
    }));
  }

  const alerts: ServiceAlert[] = [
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
  ];

  return {
    version: 1,
    updatedAtMs: pinnedNowMs,
    tripUpdatesUpdatedAtMs: pinnedNowMs,
    etdUpdatedAtMs: pinnedNowMs,
    alertsUpdatedAtMs: pinnedNowMs,
    overlay,
    etdByStation,
    alerts,
    plannedAdvisories: [
      {
        id: "e2e-planned-1",
        kind: "service",
        title: "Single-tracking near Bay Fair and Hayward on upcoming weekend",
        url: "https://www.bart.gov/news/articles/2026/news20260101",
        publishedDate: "2026-12-01",
      },
    ],
    lastErrors: {},
  };
}

async function main() {
  const staticData = getStaticData();
  const activeWeekday = findActiveWeekday(staticData);
  const pinnedNowMs =
    serviceClockToEpochSec({
      serviceDate: activeWeekday,
      timeSec: 8 * 3600 + 30 * 60,
    }) * 1000;

  const bootNowMs = Date.now();
  const currentPinnedNowMs = () => pinnedNowMs + (Date.now() - bootNowMs);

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

  const snapshotStore = new InMemorySnapshotStore(buildSeededSnapshot(staticData, pinnedNowMs));

  const server = createBackendServer({
    config,
    staticData,
    snapshotStore,
    nowMs: currentPinnedNowMs,
    enablePoller: false,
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
