import type { ActiveTripSession, Disruption } from "@tidebound/bart-math";
import {
  DARK_LINE_COLORS,
  getBasemapPalette,
  getLineColor,
  getThemeTokens,
  LIGHT_LINE_COLORS,
  OSM_ATTRIBUTION,
  type ResolvedTheme,
} from "@tidebound/bart-ui";
import { layers, namedFlavor, type Flavor } from "@protomaps/basemaps";
import type {
  ExpressionSpecification,
  LayerSpecification,
  StyleSpecification,
  SymbolLayerSpecification,
} from "maplibre-gl";

import { MAP_STATIONS } from "../generated/map-geo";
import { lineById } from "./bart-static";
import { formatClockTime } from "./format";
import {
  buildDisruptionsGeoJson,
  splitLinesForClosures,
  trainDelayText,
  trainDelayTier,
  trainHeldText,
  type CalloutCorner,
  type DelayRingTier,
} from "./map-disruptions";
import { getStitchedTracks, projectOntoTrack } from "./track-snap";
import type { SyncSession, TrackedTrain, UpcomingStop } from "./types";

// The tile file lives on Cloudflare R2 in production (NEXT_PUBLIC_MAP_TILES_URL, see
// apps/web/README.md); in dev it's served from the gitignored public/map folder.
export const MAP_TILES_PATH = process.env.NEXT_PUBLIC_MAP_TILES_URL || "/map/bay-area.pmtiles";

/** The extract's box ([[west, south], [east, north]], see apps/web/README.md). The map can't pan past it. */
export const MAP_TILE_BOUNDS: [[number, number], [number, number]] = [
  [-123.03, 37.1],
  [-121.25, 38.32],
];

const FONT = "Manrope Medium";
const FONT_BOLD = "Manrope SemiBold";

/** Basemap layers riders need (DESIGN.md §11.5): land, water, roads, street and place labels. */
const BASEMAP_LAYER_IDS =
  /^(background|earth|water|water_river|water_stream|landuse_pier|roads_pier|roads_(tunnels_|bridges_)?(other|link|minor_service|minor|major|highway)|roads_labels_(minor|major)|places_(subplace|locality)|water_label_(ocean|lakes)|water_waterway_label|earth_label_islands)$/;

function basemapFlavor(theme: ResolvedTheme): Flavor {
  const p = getBasemapPalette(theme);
  return {
    ...namedFlavor(theme === "light" ? "white" : "black"),
    background: p.land,
    earth: p.land,
    pier: p.land,
    water: p.water,
    other: p.minorRoads,
    minor_service: p.minorRoads,
    minor_a: p.minorRoads,
    minor_b: p.minorRoads,
    link: p.majorRoads,
    major: p.majorRoads,
    highway: p.highways,
    tunnel_other: p.minorRoads,
    tunnel_minor: p.minorRoads,
    tunnel_link: p.majorRoads,
    tunnel_major: p.majorRoads,
    tunnel_highway: p.highways,
    bridges_other: p.minorRoads,
    bridges_minor: p.minorRoads,
    bridges_link: p.majorRoads,
    bridges_major: p.majorRoads,
    bridges_highway: p.highways,
    roads_label_minor: p.labels,
    roads_label_minor_halo: p.land,
    roads_label_major: p.labels,
    roads_label_major_halo: p.land,
    ocean_label: p.labels,
    subplace_label: p.labels,
    subplace_label_halo: p.land,
    city_label: p.labels,
    city_label_halo: p.land,
    regular: FONT,
    bold: FONT_BOLD,
    italic: FONT,
  };
}

function basemapLayers(theme: ResolvedTheme): LayerSpecification[] {
  return (layers("protomaps", basemapFlavor(theme), { lang: "en" }) as LayerSpecification[])
    .filter((layer) => BASEMAP_LAYER_IDS.test(layer.id))
    .map((layer) => {
      if (layer.type !== "symbol") return layer;
      const layout = { ...layer.layout };
      // We ship no sprite sheet, so drop the town-dot icons and keep the labels.
      delete layout["icon-image"];
      delete layout["icon-size"];
      // No all-caps or tracked-out labels (DESIGN.md §14).
      delete layout["text-transform"];
      delete layout["text-letter-spacing"];
      // Town names stay smaller than station names, which are what riders look for.
      if (layer.id === "places_locality") {
        layout["text-size"] = ["interpolate", ["linear"], ["zoom"], 8, 11, 12, 13, 15, 14];
      }
      return { ...layer, layout };
    });
}

export const SYNC_HIGHLIGHT_COLORS = {
  dark: { self: "#22D3EE", friend: "#E879F9" },
  light: { self: "#0891B2", friend: "#C026D3" },
} as const;

export interface MapSyncHighlight {
  trains: ReadonlyArray<{
    tripId: string;
    role: "self" | "friend";
    label?: string;
    occupiedRiderIds: string[];
    waitingRiderIds: string[];
  }>;
  stations: ReadonlyArray<{
    stationId: string;
    role: "self" | "friend";
    label: string;
    riderIds: string[];
  }>;
}

const syncStationCoords = new Map(
  MAP_STATIONS.features.map((f) => [f.properties.id, f.geometry.coordinates] as const),
);

function formatSyncGroupLabel(
  riders: ReadonlyArray<{ id: string; label?: string }>,
  myRiderId: string | null,
): { role: "self" | "friend"; label: string } {
  const hasSelf = Boolean(myRiderId && riders.some((r) => r.id === myRiderId));
  const sorted = hasSelf
    ? [...riders.filter((r) => r.id === myRiderId), ...riders.filter((r) => r.id !== myRiderId)]
    : [...riders];
  const names = sorted.map((r) =>
    myRiderId && r.id === myRiderId ? "You" : r.label?.trim() || "Friend",
  );
  const label =
    names.length === 1
      ? names[0]!
      : names.length === 2
        ? `${names[0]} & ${names[1]}`
        : `${names[0]} + ${names.length - 1}`;
  return { role: hasSelf ? "self" : "friend", label };
}

export function deriveMapSyncHighlight(
  session: SyncSession | null,
  myRiderId: string | null,
  trains?: ReadonlyArray<Pick<TrackedTrain, "tripId">>,
): MapSyncHighlight | null {
  if (!session || session.status === "COMPLETED") return null;

  const presentTripIds = trains ? new Set(trains.map((t) => t.tripId)) : null;
  const trainBuckets = new Map<
    string,
    {
      occupied: Array<{ id: string; label?: string }>;
      waiting: Array<{ id: string; label?: string }>;
    }
  >();
  const addTrainRider = (
    tripId: string,
    kind: "occupied" | "waiting",
    rider: { id: string; label?: string },
  ) => {
    let bucket = trainBuckets.get(tripId);
    if (!bucket) {
      bucket = { occupied: [], waiting: [] };
      trainBuckets.set(tripId, bucket);
    }
    if (!bucket[kind].some((item) => item.id === rider.id)) {
      bucket[kind].push(rider);
    }
  };

  const byStation = new Map<string, Array<{ id: string; label?: string }>>();
  const addStationRider = (stationId: string, rider: { id: string; label?: string }) => {
    const list = byStation.get(stationId) ?? [];
    list.push(rider);
    byStation.set(stationId, list);
  };

  const destFallback =
    session.destination ?? session.itinerary?.destination ?? session.itinerary?.meetStationId;

  for (const r of session.riders) {
    if (r.progress === "ARRIVED" || r.progress === "LIKELY_ARRIVED") {
      addStationRider(destFallback ?? r.origin, r);
      continue;
    }

    const rPlan = session.itinerary?.riders.find((rp) => rp.riderId === r.id);
    const legIdx = r.activeLegIndex ?? 0;
    const activeLeg = rPlan?.legs[legIdx];

    const aboardStatus =
      r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT" || r.progress === "MISSED_STOP";
    const trainExists = !presentTripIds || Boolean(r.boardedTripId && presentTripIds.has(r.boardedTripId));
    const isPhysicallyAboard = Boolean(
      aboardStatus &&
        r.boardedTripId &&
        r.departedLegTripId === r.boardedTripId &&
        trainExists,
    );

    if (isPhysicallyAboard && r.boardedTripId) {
      addTrainRider(r.boardedTripId, "occupied", r);
      if (rPlan) {
        for (const upcomingLeg of rPlan.legs.slice(legIdx + 1)) {
          if (
            upcomingLeg.tripId &&
            upcomingLeg.tripId !== r.boardedTripId &&
            (!presentTripIds || presentTripIds.has(upcomingLeg.tripId))
          ) {
            addTrainRider(upcomingLeg.tripId, "waiting", r);
          }
        }
      }
      continue;
    }

    const waitStation = activeLeg?.originStationId ?? r.origin;
    addStationRider(waitStation, r);

    const isMissed = r.progress === "ASSUMED_MISSED" || r.progress === "MISSED";
    if (!isMissed) {
      const targetTripId =
        r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT"
          ? (r.boardedTripId ?? activeLeg?.tripId)
          : activeLeg?.tripId;
      if (targetTripId && (!presentTripIds || presentTripIds.has(targetTripId))) {
        addTrainRider(targetTripId, "waiting", r);
      }
    }
  }

  const outTrains: Array<MapSyncHighlight["trains"][number]> = [];
  for (const [tripId, bucket] of trainBuckets.entries()) {
    if (bucket.occupied.length > 0) {
      const { role, label } = formatSyncGroupLabel(bucket.occupied, myRiderId);
      outTrains.push({
        tripId,
        role,
        label,
        occupiedRiderIds: bucket.occupied.map((r) => r.id),
        waitingRiderIds: bucket.waiting.map((r) => r.id),
      });
    } else if (bucket.waiting.length > 0) {
      const { role } = formatSyncGroupLabel(bucket.waiting, myRiderId);
      outTrains.push({
        tripId,
        role,
        occupiedRiderIds: [],
        waitingRiderIds: bucket.waiting.map((r) => r.id),
      });
    }
  }

  const stations = [...byStation.entries()].map(([stationId, list]) => ({
    stationId,
    ...formatSyncGroupLabel(list, myRiderId),
    riderIds: list.map((r) => r.id),
  }));

  if (outTrains.length === 0 && stations.length === 0) return null;
  return { trains: outTrains, stations };
}

export function deriveMapActiveTripHighlight(
  activeTrip: ActiveTripSession | null,
  trains?: ReadonlyArray<Pick<TrackedTrain, "tripId">>,
): MapSyncHighlight | null {
  if (!activeTrip || activeTrip.planStatus === "COMPLETED") return null;

  const presentTripIds = trains ? new Set(trains.map((t) => t.tripId)) : null;
  const isPresent = (tripId: string | null | undefined): tripId is string =>
    Boolean(tripId && (!presentTripIds || presentTripIds.has(tripId)));

  const legIdx = activeTrip.activeLegIndex;
  const legs = activeTrip.itinerary.legs;
  const activeLeg = legs[legIdx];

  if (activeTrip.progress === "ARRIVED" || activeTrip.progress === "LIKELY_ARRIVED") {
    return {
      trains: [],
      stations: [
        {
          stationId: activeTrip.destinationStationId,
          role: "self",
          label: "You",
          riderIds: ["self"],
        },
      ],
    };
  }

  const seenTripIds = new Set<string>();
  const outTrains: Array<MapSyncHighlight["trains"][number]> = [];
  const addWaitingTrain = (tripId: string | null | undefined) => {
    if (!isPresent(tripId) || seenTripIds.has(tripId)) return;
    seenTripIds.add(tripId);
    outTrains.push({
      tripId,
      role: "self",
      occupiedRiderIds: [],
      waitingRiderIds: ["self"],
    });
  };
  const addDownstreamTransferTrains = () => {
    for (const upcomingLeg of legs.slice(legIdx + 1)) {
      addWaitingTrain(upcomingLeg.tripId);
    }
  };

  if (activeTrip.progress === "MISSED_STOP") {
    const overshotTripId =
      activeTrip.boardedTripId ?? activeTrip.previousBoardedTripId ?? activeLeg?.tripId ?? null;
    if (isPresent(overshotTripId)) {
      seenTripIds.add(overshotTripId);
      outTrains.push({
        tripId: overshotTripId,
        role: "self",
        label: "You",
        occupiedRiderIds: ["self"],
        waitingRiderIds: [],
      });
      addDownstreamTransferTrains();
      return { trains: outTrains, stations: [] };
    }
    const stationId =
      activeTrip.missedStopRecovery?.overshootStationId ??
      activeLeg?.destinationStationId ??
      activeTrip.destinationStationId;
    addDownstreamTransferTrains();
    return {
      trains: outTrains,
      stations: [{ stationId, role: "self", label: "You", riderIds: ["self"] }],
    };
  }

  const activeTripId = activeTrip.boardedTripId ?? activeLeg?.tripId ?? null;
  const isAboardStatus =
    activeTrip.progress === "BOARDED" || activeTrip.progress === "ARRIVAL_PROMPT";
  if (
    isAboardStatus &&
    activeTripId &&
    activeTrip.departedLegTripId === activeTripId &&
    isPresent(activeTripId)
  ) {
    seenTripIds.add(activeTripId);
    outTrains.push({
      tripId: activeTripId,
      role: "self",
      label: "You",
      occupiedRiderIds: ["self"],
      waitingRiderIds: [],
    });
    addDownstreamTransferTrains();
    return { trains: outTrains, stations: [] };
  }

  const waitStation = activeLeg?.originStationId ?? activeTrip.originStationId;
  addWaitingTrain(isAboardStatus ? (activeTrip.boardedTripId ?? activeLeg?.tripId) : activeLeg?.tripId);
  addDownstreamTransferTrains();
  return {
    trains: outTrains,
    stations: [{ stationId: waitStation, role: "self", label: "You", riderIds: ["self"] }],
  };
}

export interface MapOverlayState {
  trains: readonly TrackedTrain[];
  activeLineIds: readonly string[];
  selectedTripId: string | null;
  selectedTrain?: TrackedTrain | null;
  estimated?: boolean;
  selectedStationId?: string | null;
  followedTripId: string | null;
  syncHighlight?: MapSyncHighlight | null;
  disruptions?: readonly Disruption[];
  elevatorStationIds?: readonly string[];
  tileCacheRev?: number;
}

// Crowding (DESIGN.md §11.5): the style draws trains with these numbers and the canvas's tap
// test reads them back, so what a rider sees is exactly what a tap hits.

/** Zoom threshold at which numeric "+N" badges start appearing alongside delay rings. */
export const DELAY_BADGE_MIN_ZOOM = 10.5;

/** Arrow scale by zoom: smaller across the whole network, full size from street level. */
const TRAIN_SIZE_ZOOMS = [9, 13] as const;
const TRAIN_SIZES = [0.65, 1] as const;

/**
 * How far each arrow sits to the right of the way it's heading, in arrow px (so it scales with
 * the arrow). Trains going opposite ways on one track ride in two lanes instead of stacking.
 */
export const TRAIN_LANE_OFFSET = 7;

/** A finger's reach around a tap, in screen px. */
const TAP_REACH_PX = 16;

/** The arrow's own radius at full size: half its 16px length plus the ring. */
const ARROW_RADIUS_PX = 10;

/** The arrow's scale at a zoom, the same curve the style's `icon-size` follows. */
export function trainIconSize(zoom: number): number {
  const [z0, z1] = TRAIN_SIZE_ZOOMS;
  const [s0, s1] = TRAIN_SIZES;
  const t = Math.min(1, Math.max(0, (zoom - z0) / (z1 - z0)));
  return s0 + (s1 - s0) * t;
}

/**
 * Where a train's arrow is drawn, in screen px from the train's own point. MapLibre turns
 * `icon-offset` with `icon-rotate`; this map never rotates or tilts, so screen axes are fixed.
 */
export function trainArrowOffset(bearingDeg: number, zoom: number): { x: number; y: number } {
  const d = TRAIN_LANE_OFFSET * trainIconSize(zoom);
  const rad = (bearingDeg * Math.PI) / 180;
  return { x: d * Math.cos(rad), y: d * Math.sin(rad) };
}

/**
 * Merges single-train detail into the 10s network snapshot for map rendering.
 * On plain clicks (`!liveSocket`), keeps `allTrains`'s synchronized position so selecting
 * or deselecting a train never jumps it forward to a one-shot clock and backward on close.
 */
export function resolveMapTrains(
  allTrains: readonly TrackedTrain[],
  detailedTrain: TrackedTrain | null,
  liveSocket: boolean,
): readonly TrackedTrain[] {
  if (!detailedTrain) return allTrains;
  const exists = allTrains.some((t) => t.tripId === detailedTrain.tripId);
  if (!exists) return [...allTrains, detailedTrain];
  if (!liveSocket) return allTrains;
  return allTrains.map((t) => (t.tripId === detailedTrain.tripId ? detailedTrain : t));
}

/** The trains drawn for a line filter (an empty filter shows every line). */
export function visibleTrains<T extends { lineId: string; tripId?: string }>(
  trains: readonly T[],
  activeLineIds: readonly string[],
  syncTripIds?: ReadonlySet<string> | readonly string[],
): readonly T[] {
  if (activeLineIds.length === 0) return trains;
  const syncSet =
    syncTripIds == null
      ? null
      : syncTripIds instanceof Set
        ? syncTripIds
        : new Set(syncTripIds);
  return trains.filter(
    (t) => activeLineIds.includes(t.lineId) || (t.tripId !== undefined && syncSet?.has(t.tripId)),
  );
}

export type MapTapResult<T> =
  | { kind: "trains"; trains: T[] }
  | { kind: "station"; stationId: string }
  | { kind: "disruption"; disruptionId: string }
  | { kind: "empty" };

/** Splits hit trains into direct arrow hits vs nearby finger-reach hits, nearest first. */
export function classifyTrainHitsAtPoint<T extends { bearingDeg: number }>(
  trains: readonly T[],
  project: (train: T) => { x: number; y: number },
  zoom: number,
  point: { x: number; y: number },
): { direct: T[]; reach: T[] } {
  const hits = trains
    .map((train) => {
      const at = project(train);
      const offset = trainArrowOffset(train.bearingDeg, zoom);
      return { train, d: Math.hypot(at.x + offset.x - point.x, at.y + offset.y - point.y) };
    })
    .filter((hit) => hit.d <= TAP_REACH_PX)
    .sort((a, b) => a.d - b.d);
  const direct = hits
    .filter((hit) => hit.d <= ARROW_RADIUS_PX * trainIconSize(zoom))
    .map((hit) => hit.train);
  return { direct, reach: hits.map((hit) => hit.train) };
}

/**
 * The trains a tap at `point` lands on, nearest first: the ones whose arrow is under it or, if
 * none is, every train within a finger's reach. Two or more means the rider has to pick one.
 */
export function trainsAtPoint<T extends { bearingDeg: number }>(
  trains: readonly T[],
  project: (train: T) => { x: number; y: number },
  zoom: number,
  point: { x: number; y: number },
): T[] {
  const { direct, reach } = classifyTrainHitsAtPoint(trains, project, zoom, point);
  return direct.length > 0 ? direct : reach;
}

/**
 * Resolves tap priority between train markers, station labels/circles, disruption chips/stretches:
 * direct train > station label > disruption chip > near-miss train reach > station circle >
 * marked stretch > empty map.
 */
export function resolveMapTap<T>({
  directTrainHits,
  reachTrainHits,
  labelStationId,
  circleStationId,
  chipDisruptionId = null,
  stretchDisruptionId = null,
}: {
  directTrainHits: readonly T[];
  reachTrainHits: readonly T[];
  labelStationId: string | null;
  circleStationId: string | null;
  chipDisruptionId?: string | null;
  stretchDisruptionId?: string | null;
}): MapTapResult<T> {
  if (directTrainHits.length > 0) {
    return { kind: "trains", trains: [...directTrainHits] };
  }
  if (labelStationId) {
    return { kind: "station", stationId: labelStationId };
  }
  if (chipDisruptionId) {
    return { kind: "disruption", disruptionId: chipDisruptionId };
  }
  if (reachTrainHits.length > 0) {
    return { kind: "trains", trains: [...reachTrainHits] };
  }
  if (circleStationId) {
    return { kind: "station", stationId: circleStationId };
  }
  if (stretchDisruptionId) {
    return { kind: "disruption", disruptionId: stretchDisruptionId };
  }
  return { kind: "empty" };
}

const STACK_OVERLAP_DEG = 0.00025;
const STACK_HEADING_DEG = 45;

function angularDiffDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function computeTrainStackOffsets(
  trains: readonly TrackedTrain[],
): Map<string, { angleDelta: number; iconOffset: [number, number] }> {
  const sorted = [...trains].sort((a, b) => a.tripId.localeCompare(b.tripId));
  const placed: Array<{ train: TrackedTrain; count: number }> = [];
  const result = new Map<string, { angleDelta: number; iconOffset: [number, number] }>();

  for (const train of sorted) {
    const match = placed.find(
      (entry) =>
        Math.abs(entry.train.lat - train.lat) <= STACK_OVERLAP_DEG &&
        Math.abs(entry.train.lng - train.lng) <= STACK_OVERLAP_DEG &&
        angularDiffDeg(entry.train.bearingDeg, train.bearingDeg) <= STACK_HEADING_DEG,
    );

    if (!match) {
      placed.push({ train, count: 1 });
      result.set(train.tripId, { angleDelta: 0, iconOffset: [TRAIN_LANE_OFFSET, 0] });
      continue;
    }

    const rank = match.count;
    match.count += 1;
    const side = rank % 2 === 1 ? 1 : -1;
    const tier = Math.ceil(rank / 2);
    result.set(train.tripId, {
      angleDelta: side * 18 * tier,
      iconOffset: [TRAIN_LANE_OFFSET + side * 7 * tier, -5 * tier],
    });
  }

  return result;
}

export function buildTrainsGeoJson(
  theme: ResolvedTheme,
  { trains, activeLineIds, selectedTripId, followedTripId, syncHighlight }: MapOverlayState,
) {
  const t = getThemeTokens(theme);
  const syncTrainByTrip = new Map(syncHighlight?.trains.map((e) => [e.tripId, e]) ?? []);
  const syncTripSet = syncTrainByTrip.size > 0 ? new Set(syncTrainByTrip.keys()) : undefined;
  const syncPalette = SYNC_HIGHLIGHT_COLORS[theme];
  const shown = visibleTrains(trains, activeLineIds, syncTripSet);
  const stackOffsets = computeTrainStackOffsets(shown);
  const trainFeatures = shown.map((train) => {
    const selected = train.tripId === selectedTripId;
    const followed = train.tripId === followedTripId;
    const syncEntry = syncTrainByTrip.get(train.tripId);
    const syncColor = syncEntry ? syncPalette[syncEntry.role] : null;
    const held = trainHeldText(train);
    const delay = held ?? trainDelayText(train);
    const delayTier = held ? (3 as const) : trainDelayTier(train);
    const stack = stackOffsets.get(train.tripId) ?? {
      angleDelta: 0,
      iconOffset: [TRAIN_LANE_OFFSET, 0] as [number, number],
    };
    return {
      type: "Feature" as const,
      properties: {
        tripId: train.tripId,
        bearing: train.bearingDeg + stack.angleDelta,
        iconOffset: stack.iconOffset,
        // The selected, followed, and active-sync trains draw in a layer above the rest.
        top: selected || followed || Boolean(syncEntry),
        icon: trainIconId(
          syncColor ??
            getLineColor(train.lineId, lineById.get(train.lineId)?.color ?? t.text1, theme),
          t.bg,
          selected || followed ? t.text1 : null,
        ),
        ...(syncEntry
          ? {
              ...(syncEntry.label ? { syncLabel: syncEntry.label } : {}),
              syncColor,
            }
          : {}),
        ...(delay && delayTier
          ? {
              delay,
              held: Boolean(held),
              delaySortKey: held ? -1_000_000 - (train.heldSec ?? 0) : -train.delaySec,
              delayRing: delayRingImageId(held ? t.signalCritical : t.signalAttention, delayTier),
            }
          : {}),
      },
      geometry: { type: "Point" as const, coordinates: [train.lng, train.lat] },
    };
  });

  return { type: "FeatureCollection" as const, features: trainFeatures };
}

function clipCoordsToAlongRange(
  coords: readonly (readonly number[])[],
  alongs: readonly number[],
  minM: number,
  maxM: number,
): [number, number][][] {
  const runs: [number, number][][] = [];
  let current: [number, number][] = [];

  const pushPt = (pt: [number, number]) => {
    const prev = current[current.length - 1];
    if (!prev || prev[0] !== pt[0] || prev[1] !== pt[1]) {
      current.push(pt);
    }
  };
  const lerpPt = (a: readonly number[], b: readonly number[], t: number): [number, number] => [
    a[0]! + (b[0]! - a[0]!) * t,
    a[1]! + (b[1]! - a[1]!) * t,
  ];

  for (let i = 1; i < coords.length; i++) {
    const a0 = alongs[i - 1]!;
    const a1 = alongs[i]!;
    const p0 = coords[i - 1]!;
    const p1 = coords[i]!;
    const c0 = Math.min(Math.max(a0, minM), maxM);
    const c1 = Math.min(Math.max(a1, minM), maxM);

    if (a0 === a1) {
      if (a0 >= minM && a0 <= maxM) {
        pushPt([p0[0]!, p0[1]!]);
        pushPt([p1[0]!, p1[1]!]);
      }
      continue;
    }

    const span = a1 - a0;
    const t0 = (c0 - a0) / span;
    const t1 = (c1 - a0) / span;
    if (Math.abs(t1 - t0) < 1e-6) {
      if (current.length >= 2) runs.push(current);
      current = [];
      continue;
    }

    const startPt = lerpPt(p0, p1, t0);
    const endPt = lerpPt(p0, p1, t1);
    const tail = current[current.length - 1];
    if (
      tail &&
      (Math.abs(tail[0] - startPt[0]) > 1e-5 || Math.abs(tail[1] - startPt[1]) > 1e-5)
    ) {
      if (current.length >= 2) runs.push(current);
      current = [];
    }
    pushPt(startPt);
    pushPt(endPt);
  }
  if (current.length >= 2) runs.push(current);
  return runs;
}

/**
 * Slices `selectedTrain`'s remaining route corridor from its live coordinates through the final
 * non-skipped stop, preserving each underlying feature's shared-track `offset` and closure cuts.
 */
export function buildSelectedCorridorGeoJson(
  selectedTrain: TrackedTrain | null | undefined,
  disruptions: readonly Disruption[] = [],
) {
  const features: Array<{
    type: "Feature";
    properties: { id: string; color: string; offset: number };
    geometry: { type: "LineString"; coordinates: [number, number][] };
  }> = [];

  if (!selectedTrain) {
    return { type: "FeatureCollection" as const, features };
  }

  const track = getStitchedTracks().get(selectedTrain.lineId);
  if (!track) {
    return { type: "FeatureCollection" as const, features };
  }

  let endStationId: string | undefined;
  for (let i = selectedTrain.upcomingStops.length - 1; i >= 0; i--) {
    const st = selectedTrain.upcomingStops[i]!;
    if (!st.skipped && syncStationCoords.has(st.stationId)) {
      endStationId = st.stationId;
      break;
    }
  }
  endStationId ??= selectedTrain.nextStationId;

  const endCoords = syncStationCoords.get(endStationId);
  if (!endCoords) {
    return { type: "FeatureCollection" as const, features };
  }

  const startProj = projectOntoTrack(track, selectedTrain.lat, selectedTrain.lng);
  const endProj = projectOntoTrack(track, endCoords[1], endCoords[0]);
  if (!startProj || !endProj) {
    return { type: "FeatureCollection" as const, features };
  }

  const minM = Math.min(startProj.alongM, endProj.alongM);
  const maxM = Math.max(startProj.alongM, endProj.alongM);
  if (maxM - minM < 5) {
    return { type: "FeatureCollection" as const, features };
  }

  for (const f of splitLinesForClosures(disruptions).features) {
    if (f.properties.id !== selectedTrain.lineId || f.properties.closedBy) continue;
    const coords = f.geometry.coordinates;
    const alongs = coords.map((pt) => projectOntoTrack(track, pt[1]!, pt[0]!)?.alongM ?? -1);
    if (alongs.some((a) => a < 0)) continue;
    for (const run of clipCoordsToAlongRange(coords, alongs, minM, maxM)) {
      features.push({
        type: "Feature",
        properties: {
          id: f.properties.id,
          color: f.properties.color,
          offset: f.properties.offset,
        },
        geometry: { type: "LineString", coordinates: run },
      });
    }
  }

  return { type: "FeatureCollection" as const, features };
}

/** Slices a train's `upcomingStops` starting at `nextStationId` so passed stops never linger. */
export function sliceUpcomingStopsFromNext(
  stops: readonly UpcomingStop[],
  nextStationId: string,
): readonly UpcomingStop[] {
  const nextIdx = stops.findIndex((s) => s.stationId === nextStationId);
  return nextIdx > 0 ? stops.slice(nextIdx) : stops;
}

/**
 * Projects compact clock-time ETA chips onto non-skipped upcoming stops along the selected
 * train's remaining corridor.
 */
export function buildCorridorEtaGeoJson(
  selectedTrain: TrackedTrain | null | undefined,
  options?: { estimated?: boolean },
) {
  const features: Array<{
    type: "Feature";
    properties: { stationId: string; label: string; delayed: boolean; sortKey: number };
    geometry: { type: "Point"; coordinates: [number, number] };
  }> = [];

  if (!selectedTrain || selectedTrain.upcomingStops.length === 0) {
    return { type: "FeatureCollection" as const, features };
  }

  const seen = new Set<string>();
  const prefix = options?.estimated ? "~" : "";
  for (const stop of sliceUpcomingStopsFromNext(
    selectedTrain.upcomingStops,
    selectedTrain.nextStationId,
  )) {
    if (stop.skipped || seen.has(stop.stationId)) continue;
    const coords = syncStationCoords.get(stop.stationId);
    if (!coords) continue;
    seen.add(stop.stationId);
    const delayMin = Math.floor((stop.delaySec ?? 0) / 60);
    const timeStr = `${prefix}${formatClockTime(stop.arrivalSec)}`;
    features.push({
      type: "Feature",
      properties: {
        stationId: stop.stationId,
        label: delayMin >= 1 ? `${timeStr} +${delayMin}m` : timeStr,
        delayed: delayMin >= 1,
        sortKey: features.length,
      },
      geometry: { type: "Point", coordinates: coords },
    });
  }

  return { type: "FeatureCollection" as const, features };
}

/**
 * The whole map style for one theme and overlay state. MapLibre diffs successive styles, so the
 * canvas rebuilds this on every change instead of patching layers by hand.
 */
export function buildMapStyle(
  theme: ResolvedTheme,
  origin: string,
  overlayState: MapOverlayState,
): StyleSpecification {
  const { activeLineIds, disruptions = [], elevatorStationIds = [] } = overlayState;
  const t = getThemeTokens(theme);
  const filtering = activeLineIds.length > 0;
  const activeCorridorTrain =
    overlayState.selectedTrain ??
    (overlayState.selectedTripId
      ? (overlayState.trains.find((tr) => tr.tripId === overlayState.selectedTripId) ?? null)
      : null);
  const showCorridor = Boolean(
    activeCorridorTrain && (!filtering || activeLineIds.includes(activeCorridorTrain.lineId)),
  );
  const syncLineIds = [
    ...new Set(
      (overlayState.syncHighlight?.trains ?? [])
        .map((st) => overlayState.trains.find((tr) => tr.tripId === st.tripId)?.lineId)
        .filter((id): id is string => Boolean(id && id !== activeCorridorTrain?.lineId)),
    ),
  ];

  const lineOpacity: ExpressionSpecification | number = filtering
    ? showCorridor && activeCorridorTrain
      ? [
          "case",
          ["==", ["get", "id"], activeCorridorTrain.lineId],
          0.42,
          ["in", ["get", "id"], ["literal", [...activeLineIds]]],
          1,
          0.18,
        ]
      : ["case", ["in", ["get", "id"], ["literal", [...activeLineIds]]], 1, 0.18]
    : showCorridor && activeCorridorTrain
      ? syncLineIds.length > 0
        ? [
            "case",
            ["==", ["get", "id"], activeCorridorTrain.lineId],
            0.42,
            ["in", ["get", "id"], ["literal", syncLineIds]],
            0.85,
            0.24,
          ]
        : ["case", ["==", ["get", "id"], activeCorridorTrain.lineId], 0.42, 0.24]
      : 1;
  const hiGlow = theme === "light" ? 0.55 : 0.65;
  const loGlow = theme === "light" ? 0.5 : 0.6;
  const glowOpacity: ExpressionSpecification = filtering
    ? [
        "step",
        ["zoom"],
        ["case", ["in", ["get", "id"], ["literal", [...activeLineIds]]], hiGlow, 0.12],
        11,
        ["case", ["in", ["get", "id"], ["literal", [...activeLineIds]]], loGlow, 0.12],
      ]
    : ["step", ["zoom"], hiGlow, 11, loGlow];
  const ghostOpacity: ExpressionSpecification | number = filtering
    ? ["case", ["in", ["get", "id"], ["literal", [...activeLineIds]]], 0.35, 0.1]
    : 0.35;
  // DESIGN.md §7 & §11.5: 2px route strokes below zoom 11, 3px above, with 1px gaps on
  // shared track (3px center-to-center pitch below zoom 11, 4px above).
  const lineWidth: ExpressionSpecification = ["step", ["zoom"], 2, 11, 3];
  const lineOffset: ExpressionSpecification = [
    "step",
    ["zoom"],
    ["*", ["get", "offset"], 3],
    11,
    ["*", ["get", "offset"], 4],
  ];

  const trainsData = buildTrainsGeoJson(theme, overlayState);
  const linesData = splitLinesForClosures(disruptions);
  const corridorData = showCorridor
    ? buildSelectedCorridorGeoJson(activeCorridorTrain, disruptions)
    : { type: "FeatureCollection" as const, features: [] };
  const corridorEtasData = showCorridor
    ? buildCorridorEtaGeoJson(activeCorridorTrain, { estimated: overlayState.estimated })
    : { type: "FeatureCollection" as const, features: [] };
  const disruptionsData = buildDisruptionsGeoJson(disruptions);
  const syncPalette = SYNC_HIGHLIGHT_COLORS[theme];
  const syncStationFeatures = (overlayState.syncHighlight?.stations ?? [])
    .map((entry) => {
      const coords = syncStationCoords.get(entry.stationId);
      if (!coords) return null;
      return {
        type: "Feature" as const,
        properties: {
          stationId: entry.stationId,
          role: entry.role,
          label: entry.label,
          color: syncPalette[entry.role],
        },
        geometry: { type: "Point" as const, coordinates: coords },
      };
    })
    .filter((f): f is NonNullable<typeof f> => f !== null);
  const syncStationsData = {
    type: "FeatureCollection" as const,
    features: syncStationFeatures,
  };
  const hasSyncTrains = (overlayState.syncHighlight?.trains.length ?? 0) > 0;

  const chipFilter: ExpressionSpecification = filtering
    ? [
        "all",
        ["==", ["geometry-type"], "Point"],
        ["in", ["get", "id"], ["literal", [...activeLineIds]]],
      ]
    : ["==", ["geometry-type"], "Point"];

  const trainLayout: SymbolLayerSpecification["layout"] = {
    "icon-image": ["get", "icon"],
    "icon-rotate": ["get", "bearing"],
    "icon-rotation-alignment": "map",
    "icon-size": [
      "interpolate",
      ["linear"],
      ["zoom"],
      TRAIN_SIZE_ZOOMS[0],
      TRAIN_SIZES[0],
      TRAIN_SIZE_ZOOMS[1],
      TRAIN_SIZES[1],
    ],
    "icon-offset": ["get", "iconOffset"],
    // Never hide a train to make room: a missing train is worse than a crowded map.
    "icon-allow-overlap": true,
    "icon-ignore-placement": true,
  };

  const palette = theme === "light" ? LIGHT_LINE_COLORS : DARK_LINE_COLORS;
  const lineColorExpression: ExpressionSpecification = [
    "match",
    ["get", "id"],
    "yellow",
    palette.yellow,
    "orange",
    palette.orange,
    "red",
    palette.red,
    "green",
    palette.green,
    "blue",
    palette.blue,
    "grey",
    palette.grey,
    ["get", "color"],
  ];

  const overlay: LayerSpecification[] = [
    {
      id: "bart-disruption-glow",
      type: "line",
      source: "bart-disruptions",
      filter: ["==", ["geometry-type"], "LineString"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": t.signalAttention,
        "line-width": [
          "step",
          ["zoom"],
          ["+", 11, ["*", ["-", ["coalesce", ["get", "sharedCount"], 1], 1], 3]],
          11,
          ["+", 14, ["*", ["-", ["coalesce", ["get", "sharedCount"], 1], 1], 4]],
        ],
        "line-blur": 6,
        "line-offset": 0,
        "line-opacity": glowOpacity,
      },
    },
    ...(t.lineCasing
      ? [
          {
            id: "bart-lines-casing",
            type: "line",
            source: "bart-lines",
            filter: ["!", ["has", "closedBy"]],
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": t.lineCasing,
              "line-width": ["step", ["zoom"], 4, 11, 5],
              "line-offset": lineOffset,
              "line-opacity": lineOpacity,
            },
          } satisfies LayerSpecification,
        ]
      : []),
    {
      id: "bart-lines",
      type: "line",
      source: "bart-lines",
      filter: ["!", ["has", "closedBy"]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": lineColorExpression,
        "line-width": lineWidth,
        "line-offset": lineOffset,
        "line-opacity": lineOpacity,
      },
    },
    ...(showCorridor
      ? [
          {
            id: "bart-selected-corridor",
            type: "line",
            source: "bart-selected-corridor",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": lineColorExpression,
              "line-width": ["step", ["zoom"], 3, 11, 4.5],
              "line-offset": lineOffset,
              "line-opacity": 1,
            },
          } satisfies LayerSpecification,
        ]
      : []),
    {
      id: "bart-disruption-ghost",
      type: "line",
      source: "bart-lines",
      filter: ["has", "closedBy"],
      layout: { "line-cap": "butt", "line-join": "round" },
      paint: {
        "line-color": lineColorExpression,
        "line-width": lineWidth,
        "line-dasharray": [2, 2],
        "line-offset": lineOffset,
        "line-opacity": ghostOpacity,
      },
    },
    {
      id: "bart-stations",
      type: "circle",
      source: "bart-stations",
      paint: {
        "circle-radius": ["case", ["get", "isTransfer"], 4.8, 3.2],
        "circle-color": t.bg,
        "circle-stroke-color": t.text1,
        "circle-stroke-width": 1.6,
      },
    },
    ...(overlayState.selectedStationId
      ? [
          {
            id: "bart-station-selected",
            type: "circle",
            source: "bart-stations",
            filter: ["==", ["get", "id"], overlayState.selectedStationId],
            paint: {
              "circle-radius": 11,
              "circle-color": "transparent",
              "circle-stroke-color": t.text1,
              "circle-stroke-width": 2,
            },
          } satisfies LayerSpecification,
        ]
      : []),
    ...(syncStationFeatures.length > 0
      ? [
          {
            id: "bart-sync-stations-ring",
            type: "circle",
            source: "bart-sync-stations",
            paint: {
              "circle-radius": 10,
              "circle-color": ["get", "color"],
              "circle-opacity": 0.22,
              "circle-stroke-color": ["get", "color"],
              "circle-stroke-width": 2.5,
            },
          } satisfies LayerSpecification,
        ]
      : []),
    {
      id: "bart-elevator-badges",
      type: "symbol",
      source: "bart-stations",
      filter: ["in", ["get", "id"], ["literal", [...elevatorStationIds]]],
      layout: {
        "icon-image": elevatorBadgeId(t.surface2, t.text1),
        "icon-offset": [8, -8],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
      },
    },
    {
      id: "bart-train-delays",
      type: "symbol",
      source: "bart-trains",
      minzoom: DELAY_BADGE_MIN_ZOOM,
      filter: ["has", "delay"],
      layout: {
        "text-field": ["get", "delay"],
        "text-font": [FONT_BOLD],
        "text-size": 11,
        "text-variable-anchor": ["left", "right", "top", "bottom"],
        "text-radial-offset": 2.2,
        "symbol-sort-key": ["coalesce", ["get", "delaySortKey"], 0],
        "icon-image": [
          "case",
          ["boolean", ["get", "held"], false],
          chipImageId(t.surface2, t.signalCritical),
          chipImageId(t.surface2, t.signalAttention),
        ],
        "icon-text-fit": "both",
        "icon-text-fit-padding": [2, 5, 2, 5],
      },
      paint: {
        "text-color": [
          "case",
          ["boolean", ["get", "held"], false],
          t.signalCritical,
          t.signalAttention,
        ],
      },
    },
    ...(showCorridor
      ? [
          {
            id: "bart-corridor-etas",
            type: "symbol",
            source: "bart-corridor-etas",
            layout: {
              "text-field": ["get", "label"],
              "text-font": [FONT_BOLD],
              "text-size": 10.5,
              "text-variable-anchor": ["bottom", "top", "left", "right"],
              "text-radial-offset": 1.55,
              "symbol-sort-key": ["get", "sortKey"],
              "icon-image": [
                "case",
                ["boolean", ["get", "delayed"], false],
                chipImageId(t.surface2, t.signalAttention),
                chipImageId(t.surface2, t.borderStrong),
              ],
              "icon-text-fit": "both",
              "icon-text-fit-padding": [2, 5, 2, 5],
              "icon-allow-overlap": false,
              "text-allow-overlap": false,
            },
            paint: {
              "text-color": [
                "case",
                ["boolean", ["get", "delayed"], false],
                t.signalAttention,
                t.text1,
              ],
            },
          } satisfies LayerSpecification,
        ]
      : []),
    {
      // Transfer stations are always labeled; the rest from zoom 11 (DESIGN.md §11.5).
      id: "bart-station-labels",
      type: "symbol",
      source: "bart-stations",
      layout: {
        "text-field": [
          "step",
          ["zoom"],
          ["case", ["get", "isTransfer"], ["get", "label"], ""],
          11,
          ["get", "label"],
        ],
        "text-font": [FONT_BOLD],
        "text-size": 13,
        "text-variable-anchor": ["left", "right", "top", "bottom"],
        "text-radial-offset": 0.8,
      },
      paint: { "text-color": t.text1, "text-halo-color": t.bg, "text-halo-width": 2 },
    },
    {
      id: "bart-disruption-chips",
      type: "symbol",
      source: "bart-disruptions",
      filter: chipFilter,
      layout: {
        "text-field": ["get", "label"],
        "text-font": [FONT_BOLD],
        "text-size": 10.5,
        "symbol-sort-key": ["coalesce", ["get", "sortKey"], 0],
        "text-anchor": ["get", "anchor"],
        "text-offset": [
          "match",
          ["get", "anchor"],
          "bottom-left",
          ["literal", [0.95, -1.15]],
          "bottom-right",
          ["literal", [-0.95, -1.15]],
          "top-left",
          ["literal", [0.95, 1.15]],
          "top-right",
          ["literal", [-0.95, 1.15]],
          ["literal", [0.95, -1.15]],
        ],
        "text-max-width": 18,
        "icon-image": [
          "match",
          ["get", "anchor"],
          "bottom-left",
          calloutImageId(t.surface2, t.borderStrong, "bottom-left"),
          "bottom-right",
          calloutImageId(t.surface2, t.borderStrong, "bottom-right"),
          "top-left",
          calloutImageId(t.surface2, t.borderStrong, "top-left"),
          "top-right",
          calloutImageId(t.surface2, t.borderStrong, "top-right"),
          calloutImageId(t.surface2, t.borderStrong, "bottom-left"),
        ],
        "icon-text-fit": "both",
        "icon-text-fit-padding": [0, 0, 0, 0],
      },
      paint: { "text-color": t.text1 },
    },
    {
      id: "bart-train-delay-rings",
      type: "symbol",
      source: "bart-trains",
      filter: ["has", "delayRing"],
      layout: {
        "icon-image": ["get", "delayRing"],
        "icon-rotate": ["get", "bearing"],
        "icon-rotation-alignment": "map",
        "icon-size": [
          "interpolate",
          ["linear"],
          ["zoom"],
          TRAIN_SIZE_ZOOMS[0],
          TRAIN_SIZES[0],
          TRAIN_SIZE_ZOOMS[1],
          TRAIN_SIZES[1],
        ],
        "icon-offset": ["get", "iconOffset"],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
      },
      paint: {
        "icon-opacity": [
          "interpolate",
          ["linear"],
          ["zoom"],
          DELAY_BADGE_MIN_ZOOM - 0.5,
          1,
          DELAY_BADGE_MIN_ZOOM + 1,
          0.72,
        ],
      },
    },
    ...(syncStationFeatures.length > 0
      ? [
          {
            id: "bart-sync-station-labels",
            type: "symbol",
            source: "bart-sync-stations",
            layout: {
              "text-field": ["get", "label"],
              "text-font": [FONT_BOLD],
              "text-size": 11,
              "text-anchor": "bottom",
              "text-offset": [0, -1.25],
              "icon-image": [
                "case",
                ["==", ["get", "role"], "self"],
                chipImageId(t.surface2, syncPalette.self),
                chipImageId(t.surface2, syncPalette.friend),
              ],
              "icon-text-fit": "both",
              "icon-text-fit-padding": [2, 6, 2, 6],
              "icon-allow-overlap": true,
              "text-allow-overlap": true,
            },
            paint: { "text-color": ["get", "color"] },
          } satisfies LayerSpecification,
        ]
      : []),
    ...(hasSyncTrains
      ? [
          {
            id: "bart-sync-train-labels",
            type: "symbol",
            source: "bart-trains",
            filter: ["has", "syncLabel"],
            layout: {
              "text-field": ["get", "syncLabel"],
              "text-font": [FONT_BOLD],
              "text-size": 11,
              "text-variable-anchor": ["top", "bottom", "left", "right"],
              "text-radial-offset": 2.1,
              "icon-image": [
                "case",
                ["==", ["get", "syncColor"], syncPalette.self],
                chipImageId(t.surface2, syncPalette.self),
                chipImageId(t.surface2, syncPalette.friend),
              ],
              "icon-text-fit": "both",
              "icon-text-fit-padding": [2, 6, 2, 6],
              "icon-allow-overlap": true,
              "text-allow-overlap": true,
            },
            paint: { "text-color": ["get", "syncColor"] },
          } satisfies LayerSpecification,
        ]
      : []),
    {
      // An arrow pointing the way the train is heading (DESIGN.md §7), drawn by the canvas.
      // Taps are tested in code (trainsAtPoint), not against these layers.
      id: "bart-trains",
      type: "symbol",
      source: "bart-trains",
      filter: ["!", ["get", "top"]],
      layout: trainLayout,
    },
    {
      id: "bart-trains-top",
      type: "symbol",
      source: "bart-trains",
      filter: ["get", "top"],
      layout: trainLayout,
    },
  ];

  return {
    version: 8,
    "font-faces": {
      [FONT]: `${origin}/map/fonts/Manrope-Medium.ttf`,
      [FONT_BOLD]: `${origin}/map/fonts/Manrope-SemiBold.ttf`,
    },
    sources: {
      protomaps: {
        type: "vector",
        url: `pmtiles://${new URL(MAP_TILES_PATH, origin).href}${overlayState.tileCacheRev ? `#${overlayState.tileCacheRev}` : ""}`,
        attribution: OSM_ATTRIBUTION,
      },
      "bart-lines": { type: "geojson", data: linesData },
      "bart-selected-corridor": { type: "geojson", data: corridorData },
      "bart-corridor-etas": { type: "geojson", data: corridorEtasData },
      "bart-stations": { type: "geojson", data: MAP_STATIONS },
      "bart-sync-stations": { type: "geojson", data: syncStationsData },
      "bart-disruptions": { type: "geojson", data: disruptionsData },
      "bart-trains": {
        type: "geojson",
        data: trainsData,
      },
    },
    layers: [...basemapLayers(theme), ...overlay],
  };
}

const CALLOUT_CORNERS: readonly CalloutCorner[] = [
  "bottom-left",
  "bottom-right",
  "top-left",
  "top-right",
];

/** Image id for a pointed chatbox disruption callout (`callout:<fill>:<stroke>:<corner>`). */
export function calloutImageId(fill: string, stroke: string, corner: CalloutCorner): string {
  return `callout:${fill}:${stroke}:${corner}`;
}

export function parseCalloutImageId(
  id: string,
): { fill: string; stroke: string; corner: CalloutCorner } | null {
  const [kind, fill, stroke, corner] = id.split(":");
  if (
    kind === "callout" &&
    fill &&
    stroke &&
    corner &&
    CALLOUT_CORNERS.includes(corner as CalloutCorner)
  ) {
    return { fill, stroke, corner: corner as CalloutCorner };
  }
  return null;
}

/** Image id for a zoomed-out train delay ring (`delay-ring:<color>:<tier>`). */
export function delayRingImageId(color: string, tier: DelayRingTier): string {
  return `delay-ring:${color}:${tier}`;
}

export function parseDelayRingImageId(id: string): { color: string; tier: DelayRingTier } | null {
  const [kind, color, rawTier] = id.split(":");
  const tier = Number(rawTier);
  if (kind === "delay-ring" && color && (tier === 1 || tier === 2 || tier === 3)) {
    return { color, tier };
  }
  return null;
}

/** Image id for a stretchable pill chip background (`chip:<fill>:<stroke>`). */
export function chipImageId(fill: string, stroke: string): string {
  return `chip:${fill}:${stroke}`;
}

export function parseChipImageId(id: string): { fill: string; stroke: string } | null {
  const [kind, fill, stroke] = id.split(":");
  return kind === "chip" && fill && stroke ? { fill, stroke } : null;
}

/** Image id for an elevator-outage corner badge (`elevator:<fill>:<stroke>`). */
export function elevatorBadgeId(fill: string, stroke: string): string {
  return `elevator:${fill}:${stroke}`;
}

export function parseElevatorBadgeId(id: string): { fill: string; stroke: string } | null {
  const [kind, fill, stroke] = id.split(":");
  return kind === "elevator" && fill && stroke ? { fill, stroke } : null;
}

/**
 * Image id for a train arrow; the canvas draws it on demand from the colors in the id. A
 * selected train's image carries its selection ring, so the ring follows the arrow's lane.
 */
export function trainIconId(fill: string, ring: string, selectRing: string | null): string {
  return selectRing ? `train:${fill}:${ring}:${selectRing}` : `train:${fill}:${ring}`;
}

/** Inverse of `trainIconId`, or null for any other image id. */
export function parseTrainIconId(
  id: string,
): { fill: string; ring: string; selectRing: string | null } | null {
  const [kind, fill, ring, selectRing] = id.split(":");
  return kind === "train" && fill && ring ? { fill, ring, selectRing: selectRing ?? null } : null;
}
