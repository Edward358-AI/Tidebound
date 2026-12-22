import { meta } from "@tidebound/bart-data";
import {
  annotateHeldTrain,
  annotateHeldTrains,
  calculateAllFares,
  calculateFare,
  deriveLineHealth,
  deriveScheduledDepartures,
  deriveTrainPosition,
  deriveTrainPositions,
  deriveUpcomingStops,
  planTrip,
  resolveDepartures,
  type EtdEstimate,
  type ServiceClock,
} from "@tidebound/bart-math";
import { Router, type Request, type Response } from "express";

import { findAlertsForItinerary, findAlertsForStation } from "../alerts";
import { ALERTS_STALE_SNAPSHOT_MS, buildSnapshotMeta } from "../stores/snapshot-store";
import type { V1Context } from "./v1-context";
import {
  alertsQuerySchema,
  fareQuerySchema,
  resolveClockInput,
  sendValidationError,
  stationsQuerySchema,
  trainsQuerySchema,
  tripBodySchema,
} from "./v1-schemas";

const SNAPSHOT_CACHE_CONTROL = "public, max-age=5, stale-while-revalidate=10";
// /v1/trains, /v1/departures, and /v1/overlay drive live 10s polls and clock sync; browser max-age/SWR stalls updates and rewinds.
const MUST_REVALIDATE_CACHE_CONTROL = "public, max-age=0, s-maxage=5, must-revalidate";

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
}

/** RFC 9110 weak comparison for `If-None-Match` (`*`, comma-separated tags, `W/` prefix). */
function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = stripWeakPrefix(etag);
  const candidates = trimmed.match(/(?:W\/)?"[^"]*"|\*/g);
  if (!candidates) return false;
  return candidates.some((tag) => tag === "*" || stripWeakPrefix(tag) === target);
}

function sendNotModifiedIfMatch(
  req: Request,
  res: Response,
  etag: string,
  stale: boolean,
  cacheControl: string = SNAPSHOT_CACHE_CONTROL,
): boolean {
  if (stale) {
    res.set("Cache-Control", "no-store");
    return false;
  }
  res.set("Cache-Control", cacheControl);
  res.set("ETag", etag);
  if (ifNoneMatchMatches(req.get("if-none-match"), etag)) {
    res.status(304).end();
    return true;
  }
  return false;
}

export function createTransitRouter(ctx: V1Context): Router {
  const router = Router();
  const { deps, staticData, snapshotStore, nowMs, index } = ctx;

  // GET /v1/stations
  router.get("/stations", (req, res) => {
    const parsed = stationsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const transferOnly = parsed.data.transferOnly === "true";
    const stations = transferOnly
      ? staticData.stations.filter((s) => s.isTransfer)
      : staticData.stations;
    res.json({
      stations,
      lines: staticData.lines,
      meta,
    });
  });

  // GET /v1/fare?orig=EMBR&dest=MCAR&category=clipper
  router.get("/fare", (req, res) => {
    const parsed = fareQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const orig = parsed.data.orig.trim().toUpperCase();
    const dest = parsed.data.dest.trim().toUpperCase();
    const category = parsed.data.category?.trim().toLowerCase() ?? "clipper";

    try {
      const fare = calculateFare(staticData.fares, orig, dest, category);
      const allCategories = calculateAllFares(staticData.fares, orig, dest);
      res.json({ fare, allCategories });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid fare query",
      });
    }
  });

  // GET /v1/departures/:station
  router.get("/departures/:station", (req, res) => {
    const stationId = String(req.params.station ?? "")
      .trim()
      .toUpperCase();
    const station = index.stationById.get(stationId);
    if (!station) {
      res.status(404).json({ error: `Unknown station "${stationId}"` });
      return;
    }

    const now = nowMs();
    const snapshot = snapshotStore.get();
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.etdUpdatedAtMs);
    if (
      sendNotModifiedIfMatch(
        req,
        res,
        `W/"departures-${station.id}-${snapshot.version}"`,
        snapshotMeta.stale,
        MUST_REVALIDATE_CACHE_CONTROL,
      )
    ) {
      return;
    }
    const rawList = snapshot.etdByStation[stationId] ?? [];
    const estimates: EtdEstimate[] = rawList.map((r) => ({
      minutes: r.minutes,
      platformCode: r.platformCode,
      destinationStationId: r.destinationStationId,
      destinationName: r.destinationName,
      lineId: r.lineId,
      direction: r.direction,
      delaySec: r.delaySec,
    }));

    const resolvedList = resolveDepartures(staticData, snapshot.overlay, {
      stationId,
      estimates,
      now: new Date(now),
    });

    const departures = rawList.map((raw, idx) => {
      const resolved = resolvedList[idx] ?? null;
      const scheduledPlatformCode = resolved?.platformCode ? resolved.platformCode : null;
      const platformChanged = Boolean(
        resolved && scheduledPlatformCode && raw.platformCode && !resolved.platformMatched,
      );
      return {
        ...raw,
        lineId: raw.lineId ?? resolved?.lineId,
        resolved,
        scheduledPlatformCode,
        platformChanged,
      };
    });

    // BART publishes no countdowns for some lines (the OAK connector), so fill those from the timetable.
    const scheduleOnlyLines = station.lines.filter(
      (id) => index.lineById.get(id)?.realtime === false,
    );
    const scheduled =
      scheduleOnlyLines.length > 0
        ? deriveScheduledDepartures(staticData, snapshot.overlay, {
            stationId,
            now: new Date(now),
            lineIds: scheduleOnlyLines,
          })
        : [];

    const alerts = findAlertsForStation(stationId, station.lines, snapshot.alerts);

    res.json({
      stationId: station.id,
      stationName: station.name,
      departures,
      scheduled,
      alerts,
      snapshot: snapshotMeta,
    });
  });

  // POST /v1/trip
  router.post("/trip", (req, res) => {
    const parsed = tripBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }

    const body = parsed.data;
    const origin = body.origin.trim().toUpperCase();
    const destination = body.destination.trim().toUpperCase();
    const now = nowMs();

    let clock: ServiceClock;
    try {
      clock = resolveClockInput(now, body.serviceDate, body.timeSec, body.timestamp);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid clock input",
      });
      return;
    }

    const snapshot = snapshotStore.get();
    const avoidTransferStations = body.avoidElevatorOutages
      ? Array.from(
          new Set(
            snapshot.alerts
              .filter((a) => a.source === "elevator")
              .flatMap((a) => a.affectedStationIds),
          ),
        )
      : undefined;
    try {
      const itineraries = planTrip(staticData, snapshot.overlay, {
        origin,
        destination,
        serviceDate: clock.serviceDate,
        timeSec: clock.timeSec,
        mode: body.mode,
        maxTransfers: body.maxTransfers,
        maxResults: body.maxResults,
        searchWindowSec: body.searchWindowSec,
        fareCategory: body.fareCategory,
        includeBus: body.includeBus,
        avoidElevatorOutages: body.avoidElevatorOutages,
        avoidTransferStations,
      });

      res.json({
        itineraries: itineraries.map((itinerary) => ({
          ...itinerary,
          warnings: findAlertsForItinerary(itinerary, snapshot.alerts),
        })),
        snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid trip query",
      });
    }
  });

  // GET /v1/trains
  router.get("/trains", (req, res) => {
    const parsed = trainsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const now = nowMs();
    const snapshot = snapshotStore.get();
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
    res.set("Cache-Control", snapshotMeta.stale ? "no-store" : MUST_REVALIDATE_CACHE_CONTROL);
    const rawTrains = deriveTrainPositions(staticData, snapshot.overlay, new Date(now), {
      lineId: parsed.data.lineId,
      includeBus: parsed.data.includeBus === "true",
      hideUnconfirmedRealtime: true,
      etdPinnedStations: deps.etdPinnedStations?.(),
      observedDepartures: deps.observedDepartures?.(),
    });
    const trains = annotateHeldTrains(rawTrains, deps.heldTrains?.());
    const lineId = parsed.data.lineId;
    const disruptions = (deps.disruptions?.() ?? []).filter((d) => !lineId || d.lineId === lineId);

    res.json({
      trains,
      count: trains.length,
      disruptions,
      snapshot: snapshotMeta,
    });
  });

  // GET /v1/trains/:tripId
  router.get("/trains/:tripId", (req, res) => {
    const tripId = String(req.params.tripId ?? "").trim();
    const now = nowMs();
    const snapshot = snapshotStore.get();
    const rawTrain = deriveTrainPosition(staticData, snapshot.overlay, tripId, new Date(now), {
      etdPinnedStations: deps.etdPinnedStations?.(),
      observedDepartures: deps.observedDepartures?.(),
    });
    if (!rawTrain) {
      res.status(404).json({
        error: `Active train "${tripId}" not found`,
        snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
      });
      return;
    }
    const train = annotateHeldTrain(rawTrain, deps.heldTrains?.());
    const upcomingStops =
      deriveUpcomingStops(staticData, snapshot.overlay, tripId, new Date(now)) ?? [];
    res.json({
      train: {
        ...train,
        upcomingStops,
      },
      snapshot: buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs),
    });
  });

  // GET /v1/alerts
  router.get("/alerts", (req, res) => {
    const parsed = alertsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendValidationError(res, parsed.error);
      return;
    }
    const now = nowMs();
    const snapshot = snapshotStore.get();
    const snapshotMeta = buildSnapshotMeta(
      snapshot,
      now,
      snapshot.alertsUpdatedAtMs,
      ALERTS_STALE_SNAPSHOT_MS,
    );
    const lineFilter = parsed.data.lineId?.trim().toLowerCase();
    const stationFilter = parsed.data.stationId?.trim().toUpperCase();
    const sourceFilter = parsed.data.source;
    const etagSuffix =
      lineFilter || stationFilter || sourceFilter
        ? `:${lineFilter ?? ""}:${stationFilter ?? ""}:${sourceFilter ?? ""}`
        : "";
    if (
      sendNotModifiedIfMatch(
        req,
        res,
        `W/"alerts-${snapshot.version}${etagSuffix}"`,
        snapshotMeta.stale,
      )
    ) {
      return;
    }

    const alerts = snapshot.alerts.filter((alert) => {
      if (sourceFilter && alert.source !== sourceFilter) return false;
      const isSystemWide =
        alert.affectedLineIds.length === 0 && alert.affectedStationIds.length === 0;
      if (isSystemWide) return true;
      if (lineFilter && !alert.affectedLineIds.includes(lineFilter)) {
        return false;
      }
      if (stationFilter && !alert.affectedStationIds.includes(stationFilter)) {
        return false;
      }
      return true;
    });

    const evalAt = new Date(now);
    const rawTrains = deriveTrainPositions(staticData, snapshot.overlay, evalAt, {
      lineId: lineFilter,
      includeBus: false,
      hideUnconfirmedRealtime: true,
      etdPinnedStations: deps.etdPinnedStations?.(),
      observedDepartures: deps.observedDepartures?.(),
    });
    const trains = annotateHeldTrains(rawTrains, deps.heldTrains?.());
    const allLineHealth = deriveLineHealth(staticData, snapshot.overlay, evalAt, {
      trains,
      hideUnconfirmedRealtime: true,
    });
    const lineHealth = lineFilter
      ? allLineHealth.filter((h) => h.lineId === lineFilter)
      : allLineHealth;

    res.json({
      alerts,
      count: alerts.length,
      // Upcoming work from bart.gov's RSS. It carries no line or station data, so it's unfiltered.
      planned: snapshot.plannedAdvisories,
      lineHealth,
      snapshot: snapshotMeta,
    });
  });

  // GET /v1/overlay
  router.get("/overlay", (req, res) => {
    const now = nowMs();
    const snapshot = snapshotStore.get();
    const snapshotMeta = buildSnapshotMeta(snapshot, now, snapshot.tripUpdatesUpdatedAtMs);
    if (
      sendNotModifiedIfMatch(
        req,
        res,
        `W/"overlay-${snapshot.version}"`,
        snapshotMeta.stale,
        MUST_REVALIDATE_CACHE_CONTROL,
      )
    ) {
      return;
    }
    res.json({
      overlay: snapshot.overlay,
      snapshot: snapshotMeta,
    });
  });

  return router;
}
