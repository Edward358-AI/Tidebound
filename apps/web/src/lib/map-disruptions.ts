import { DISRUPTION_THRESHOLDS, isPlausibleDelay, type Disruption } from "@tidebound/bart-math";

import {
  MAP_BOUNDS,
  MAP_LINE_STATION_ORDERS,
  MAP_LINES,
  MAP_STATIONS,
  type MapLineFeature,
} from "../generated/map-geo";
import { getStationName, lineById } from "./bart-static";
import { formatClockTime } from "./format";
import {
  getStitchedTracks,
  MAX_TRACK_SNAP_M,
  projectOntoTrack,
  sampleTrackAtDistance,
  type StitchedTrack,
} from "./track-snap";

// Map disruptions (docs/DISRUPTIONS.md §3 and §4.8): stretches are cut out of MAP_LINES, so
// they sit exactly on the line, with each piece's shared-track offset and direction kept.

type Coord = [number, number];

const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((37.75 * Math.PI) / 180);
const REF_LNG = -122.2;
const REF_LAT = 37.75;
/** Pieces shorter than this are rounding where two features meet. */
const MIN_PIECE_M = 1;

function distM(a: Coord, b: Coord): number {
  return Math.hypot((a[0] - b[0]) * M_PER_DEG_LNG, (a[1] - b[1]) * M_PER_DEG_LAT);
}

interface BoxM {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function toPlanarM(lng: number, lat: number): [number, number] {
  return [(lng - REF_LNG) * M_PER_DEG_LNG, (lat - REF_LAT) * M_PER_DEG_LAT];
}

function distPointToBoxM(px: number, py: number, box: BoxM): number {
  const dx = Math.max(box.minX - px, 0, px - box.maxX);
  const dy = Math.max(box.minY - py, 0, py - box.maxY);
  return Math.hypot(dx, dy);
}

function boxesClearanceM(a: BoxM, b: BoxM): number {
  const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX, 0);
  const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY, 0);
  return Math.hypot(dx, dy);
}

const stationPoints = new Map(
  MAP_STATIONS.features.map((f) => [f.properties.id, f.geometry.coordinates]),
);
const stationLabels = new Map(
  MAP_STATIONS.features.map((f) => [f.properties.id, f.properties.label]),
);

const segmentKey = (f: MapLineFeature) => {
  const a = f.geometry.coordinates[0]!.join(",");
  const b = f.geometry.coordinates.at(-1)!.join(",");
  return a < b ? `${a}|${b}` : `${b}|${a}`;
};
const sharedCountByKey = new Map<string, number>();
for (const f of MAP_LINES.features) {
  const k = segmentKey(f);
  sharedCountByKey.set(k, (sharedCountByKey.get(k) ?? 0) + 1);
}

/** One MAP_LINES feature placed on its line's stitched track. */
interface Piece {
  feature: MapLineFeature;
  /** Distance from the feature's first vertex at each vertex, in its own direction. */
  cum: number[];
  /** The span of the stitched track it covers. */
  lo: number;
  hi: number;
  /** Its first vertex is at `lo` (it runs the same way as the stitched track). */
  forward: boolean;
}

interface LineGeometry {
  track: StitchedTrack;
  pieces: Map<MapLineFeature, Piece>;
}

const geometryCache = new Map<string, LineGeometry | null>();

function lineGeometry(lineId: string): LineGeometry | null {
  const cached = geometryCache.get(lineId);
  if (cached !== undefined) return cached;
  const track = getStitchedTracks().get(lineId);
  let geo: LineGeometry | null = null;
  if (track) {
    const pieces = new Map<MapLineFeature, Piece>();
    for (const feature of MAP_LINES.features) {
      if (feature.properties.id !== lineId) continue;
      const coords = feature.geometry.coordinates;
      const cum = [0];
      for (let i = 1; i < coords.length; i++)
        cum.push(cum[i - 1]! + distM(coords[i - 1]!, coords[i]!));
      const start = projectOntoTrack(track, coords[0]![1], coords[0]![0]);
      const end = projectOntoTrack(track, coords.at(-1)![1], coords.at(-1)![0]);
      if (!start || !end) continue;
      const forward = end.alongM >= start.alongM;
      pieces.set(feature, {
        feature,
        cum,
        lo: Math.min(start.alongM, end.alongM),
        hi: Math.max(start.alongM, end.alongM),
        forward,
      });
    }
    geo = { track, pieces };
  }
  geometryCache.set(lineId, geo);
  return geo;
}

/** A spot on the stitched track as a distance along the piece's own coordinates. */
function ownDistance(piece: Piece, alongM: number): number {
  const len = piece.cum.at(-1)!;
  const span = piece.hi - piece.lo;
  const t = span > 0 ? (alongM - piece.lo) / span : 0;
  return Math.min(len, Math.max(0, (piece.forward ? t : 1 - t) * len));
}

/** The part of a polyline between two distances along it, `from` < `to`. */
function cut(coords: readonly Coord[], cum: readonly number[], from: number, to: number): Coord[] {
  const at = (d: number): Coord => {
    let i = 1;
    while (i < cum.length - 1 && cum[i]! < d) i++;
    const a = coords[i - 1]!;
    const b = coords[i]!;
    const span = cum[i]! - cum[i - 1]!;
    const t = span > 0 ? Math.min(1, Math.max(0, (d - cum[i - 1]!) / span)) : 0;
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  };
  const out: Coord[] = [at(from)];
  for (let i = 0; i < coords.length; i++) {
    if (cum[i]! > from && cum[i]! < to) out.push(coords[i]!);
  }
  out.push(at(to));
  return out;
}

/** Where a stretch between two stations lies on its line's stitched track. */
function stretchRange(lineId: string, fromStationId: string, toStationId: string) {
  const geo = lineGeometry(lineId);
  if (!geo) return null;
  const along = (stationId: string) => {
    const point = stationPoints.get(stationId);
    const proj = point && projectOntoTrack(geo.track, point[1], point[0]);
    return proj && proj.perpDistM <= MAX_TRACK_SNAP_M ? proj.alongM : null;
  };
  const a = along(fromStationId);
  const b = along(toStationId);
  if (a === null || b === null) return null;
  return { geo, lo: Math.min(a, b), hi: Math.max(a, b) };
}

/**
 * The line drawn between two of its stations: one piece per MAP_LINES feature the stretch
 * crosses, in that feature's direction and with its shared-track offset. Empty when either
 * station isn't on the line.
 */
export function sliceLineBetween(
  lineId: string,
  fromStationId: string,
  toStationId: string,
): Array<{ coordinates: Coord[]; offset: number; sharedCount: number }> {
  const range = stretchRange(lineId, fromStationId, toStationId);
  if (!range) return [];
  const out: Array<{ coordinates: Coord[]; offset: number; sharedCount: number }> = [];
  for (const piece of range.geo.pieces.values()) {
    const a = Math.max(range.lo, piece.lo);
    const b = Math.min(range.hi, piece.hi);
    if (b - a < MIN_PIECE_M) continue;
    const [from, to] = [ownDistance(piece, a), ownDistance(piece, b)].sort((x, y) => x - y);
    out.push({
      coordinates: cut(piece.feature.geometry.coordinates, piece.cum, from!, to!),
      offset: piece.feature.properties.offset,
      sharedCount: sharedCountByKey.get(segmentKey(piece.feature)) ?? 1,
    });
  }
  return out;
}

export type SplitLineFeature = MapLineFeature & {
  properties: MapLineFeature["properties"] & { closedBy?: string };
};

/**
 * MAP_LINES with closed stretches cut out into pieces marked `closedBy` (the disruption's id),
 * so the solid line can skip them and the dashed ghost can draw them. A background-colored mask
 * would show as a stripe over land and water; cutting leaves the basemap as it is.
 */
export function splitLinesForClosures(disruptions: readonly Disruption[]): {
  type: "FeatureCollection";
  features: SplitLineFeature[];
} {
  const byLine = new Map<string, Array<{ id: string; lo: number; hi: number }>>();
  for (const d of disruptions) {
    if (d.kind !== "no-service") continue;
    const range = stretchRange(d.lineId, d.stationIds[0] ?? "", d.stationIds.at(-1) ?? "");
    if (!range) continue;
    const list = byLine.get(d.lineId) ?? [];
    list.push({ id: d.id, lo: range.lo, hi: range.hi });
    byLine.set(d.lineId, list);
  }
  if (byLine.size === 0) return MAP_LINES;

  const features = MAP_LINES.features.flatMap((feature): SplitLineFeature[] => {
    const closures = byLine.get(feature.properties.id);
    const piece = closures && lineGeometry(feature.properties.id)?.pieces.get(feature);
    if (!closures || !piece) return [feature];
    const coords = feature.geometry.coordinates;
    const len = piece.cum.at(-1)!;
    const intervals = closures
      .map((c) => {
        const a = Math.max(c.lo, piece.lo);
        const b = Math.min(c.hi, piece.hi);
        if (b - a < MIN_PIECE_M) return null;
        const [from, to] = [ownDistance(piece, a), ownDistance(piece, b)].sort((x, y) => x - y);
        return { id: c.id, from: from!, to: to! };
      })
      .filter((x) => x !== null)
      .sort((x, y) => x.from - y.from);
    if (intervals.length === 0) return [feature];

    const out: SplitLineFeature[] = [];
    const push = (from: number, to: number, closedBy?: string) => {
      if (to - from < MIN_PIECE_M) return;
      out.push({
        type: "Feature",
        properties: { ...feature.properties, ...(closedBy ? { closedBy } : {}) },
        geometry: { type: "LineString", coordinates: cut(coords, piece.cum, from, to) },
      });
    };
    let cursor = 0;
    for (const { id, from, to } of intervals) {
      const start = Math.max(from, cursor);
      if (to <= start) continue;
      push(cursor, start);
      push(start, to, id);
      cursor = to;
    }
    push(cursor, len);
    return out;
  });
  return { type: "FeatureCollection", features };
}

export type CalloutCorner = "bottom-left" | "bottom-right" | "top-left" | "top-right";
export type DelayRingTier = 1 | 2 | 3;

export interface DisruptionFeatureProperties {
  disruptionId: string;
  kind: Disruption["kind"];
  /** The line's id, named like MAP_LINES so the same color and filter expressions work. */
  id: string;
  offset: number;
  sharedCount?: number;
  label: string;
  anchor?: CalloutCorner;
  sortKey?: number;
}

export function disruptionSeverityRank(d: Disruption): number {
  return d.kind === "no-service" ? -1_000_000 : -(d.delaySec ?? 300);
}

export function sortDisruptionsBySeverity(disruptions: readonly Disruption[]): Disruption[] {
  return [...disruptions].sort((a, b) => {
    const rankDiff = disruptionSeverityRank(a) - disruptionSeverityRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function formatDisruptionSummary(disruptions: readonly Disruption[]): string {
  let closures = 0;
  let delays = 0;
  for (const d of disruptions) {
    if (d.kind === "no-service") closures++;
    else delays++;
  }
  const parts: string[] = [];
  if (closures > 0) parts.push(`${closures} ${closures === 1 ? "closure" : "closures"}`);
  if (delays > 0) parts.push(`${delays} ${delays === 1 ? "delay" : "delays"}`);
  return parts.join(", ");
}

const CHIP_ANCHOR_FRACTIONS = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.15, 0.85] as const;
const ALL_CORNERS: readonly CalloutCorner[] = [
  "bottom-left",
  "bottom-right",
  "top-left",
  "top-right",
];
const SOLO_TRACK_CLEARANCE_M = 120;

interface PlacementObstacles {
  railTracks: Array<[string, StitchedTrack]>;
  stationsPlanar: Array<[number, number]>;
  trackSamplesPlanar: Array<[number, number]>;
  boundsM: BoxM;
}

let obstaclesCache: PlacementObstacles | null = null;
function getObstacles(): PlacementObstacles {
  if (obstaclesCache) return obstaclesCache;
  const railTracks = [...getStitchedTracks().entries()].filter(([id]) => id !== "grey");
  const stationsPlanar = MAP_STATIONS.features.map((f) =>
    toPlanarM(f.geometry.coordinates[0], f.geometry.coordinates[1]),
  );
  const trackSamplesPlanar: Array<[number, number]> = [];
  for (const feature of MAP_LINES.features) {
    const coords = feature.geometry.coordinates;
    for (let i = 0; i < coords.length - 1; i++) {
      const a = toPlanarM(coords[i]![0], coords[i]![1]);
      const b = toPlanarM(coords[i + 1]![0], coords[i + 1]![1]);
      const segM = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.ceil(segM / 400));
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        trackSamplesPlanar.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      }
    }
    const last = coords.at(-1);
    if (last) trackSamplesPlanar.push(toPlanarM(last[0], last[1]));
  }
  const sw = toPlanarM(MAP_BOUNDS[0][0], MAP_BOUNDS[0][1]);
  const ne = toPlanarM(MAP_BOUNDS[1][0], MAP_BOUNDS[1][1]);
  obstaclesCache = {
    railTracks,
    stationsPlanar,
    trackSamplesPlanar,
    boundsM: {
      minX: sw[0] - 3_000,
      maxX: ne[0] + 3_000,
      minY: sw[1] - 3_000,
      maxY: ne[1] + 3_000,
    },
  };
  return obstaclesCache;
}

function calloutBoxM(
  anchorLng: number,
  anchorLat: number,
  corner: CalloutCorner,
  label: string,
  mPerPx: number,
): BoxM {
  const widthPx = Math.min(220, Math.max(96, label.length * 6.5 + 22));
  const heightPx = 28;
  const gapPx = 8;
  const w = widthPx * mPerPx;
  const h = heightPx * mPerPx;
  const gap = gapPx * mPerPx;
  const [ax, ay] = toPlanarM(anchorLng, anchorLat);

  switch (corner) {
    case "bottom-left":
      return { minX: ax + gap, maxX: ax + gap + w, minY: ay + gap, maxY: ay + gap + h };
    case "bottom-right":
      return { minX: ax - gap - w, maxX: ax - gap, minY: ay + gap, maxY: ay + gap + h };
    case "top-left":
      return { minX: ax + gap, maxX: ax + gap + w, minY: ay - gap - h, maxY: ay - gap };
    case "top-right":
      return { minX: ax - gap - w, maxX: ax - gap, minY: ay - gap - h, maxY: ay - gap };
  }
}

interface PlacedCalloutBoxes {
  wideBox: BoxM;
  midBox: BoxM;
  nearBox: BoxM;
}

function pickCalloutPlacement(
  lineId: string,
  range: { geo: LineGeometry; lo: number; hi: number },
  label: string,
  placedBoxes: readonly PlacedCalloutBoxes[],
): { pt: { lat: number; lng: number }; corner: CalloutCorner; boxes: PlacedCalloutBoxes } {
  const span = range.hi - range.lo;
  const { railTracks, stationsPlanar, trackSamplesPlanar, boundsM } = getObstacles();
  let bestPt = sampleTrackAtDistance(range.geo.track, (range.lo + range.hi) / 2);
  let bestCorner: CalloutCorner = "bottom-left";
  let bestBoxes: PlacedCalloutBoxes = {
    wideBox: calloutBoxM(bestPt.lng, bestPt.lat, bestCorner, label, 85),
    midBox: calloutBoxM(bestPt.lng, bestPt.lat, bestCorner, label, 48),
    nearBox: calloutBoxM(bestPt.lng, bestPt.lat, bestCorner, label, 26),
  };
  let bestScore = -Infinity;

  for (const frac of CHIP_ANCHOR_FRACTIONS) {
    const pt = sampleTrackAtDistance(range.geo.track, range.lo + frac * span);
    const isSolo = !railTracks.some(([otherId, otherTrack]) => {
      if (otherId === lineId) return false;
      const proj = projectOntoTrack(otherTrack, pt.lat, pt.lng);
      return proj !== null && proj.perpDistM <= SOLO_TRACK_CLEARANCE_M;
    });
    let nearestStationM = Infinity;
    for (const stCoord of stationPoints.values()) {
      const d = distM([pt.lng, pt.lat], stCoord);
      if (d < nearestStationM) nearestStationM = d;
    }
    const baseScore =
      (isSolo ? 900 : 0) + Math.min(nearestStationM, 1200) * 0.4 - Math.abs(frac - 0.5) * 400;

    for (const corner of ALL_CORNERS) {
      const wideBox = calloutBoxM(pt.lng, pt.lat, corner, label, 85);
      const midBox = calloutBoxM(pt.lng, pt.lat, corner, label, 48);
      const nearBox = calloutBoxM(pt.lng, pt.lat, corner, label, 26);

      let trackPenalty = 0;
      for (const [tx, ty] of trackSamplesPlanar) {
        const dWide = distPointToBoxM(tx, ty, wideBox);
        if (dWide < 550) {
          trackPenalty += (1 - dWide / 550) * 140 + (dWide === 0 ? 220 : 0);
        }
        const dNear = distPointToBoxM(tx, ty, nearBox);
        if (dNear < 170) {
          trackPenalty += (1 - dNear / 170) * 200 + (dNear === 0 ? 280 : 0);
        }
      }

      let stationPenalty = 0;
      for (const [sx, sy] of stationsPlanar) {
        const dWide = distPointToBoxM(sx, sy, wideBox);
        if (dWide < 1000) {
          stationPenalty += (1 - dWide / 1000) * 160 + (dWide === 0 ? 280 : 0);
        }
        const dNear = distPointToBoxM(sx, sy, nearBox);
        if (dNear < 320) {
          stationPenalty += (1 - dNear / 320) * 220 + (dNear === 0 ? 320 : 0);
        }
      }

      let siblingPenalty = 0;
      for (const prev of placedBoxes) {
        const dWide = boxesClearanceM(wideBox, prev.wideBox);
        if (dWide < 1400) {
          siblingPenalty += (1 - dWide / 1400) * 3500 + (dWide === 0 ? 4000 : 0);
        }
        const dMid = boxesClearanceM(midBox, prev.midBox);
        if (dMid < 800) {
          siblingPenalty += (1 - dMid / 800) * 3000 + (dMid === 0 ? 3600 : 0);
        }
        const dNear = boxesClearanceM(nearBox, prev.nearBox);
        if (dNear < 420) {
          siblingPenalty += (1 - dNear / 420) * 2400 + (dNear === 0 ? 3000 : 0);
        }
      }

      const overX =
        Math.max(0, boundsM.minX - wideBox.minX) + Math.max(0, wideBox.maxX - boundsM.maxX);
      const overY =
        Math.max(0, boundsM.minY - wideBox.minY) + Math.max(0, wideBox.maxY - boundsM.maxY);
      const boundsPenalty = (overX + overY) * 0.12;

      const score = baseScore - trackPenalty - stationPenalty - siblingPenalty - boundsPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestPt = pt;
        bestCorner = corner;
        bestBoxes = { wideBox, midBox, nearBox };
      }
    }
  }

  return { pt: bestPt, corner: bestCorner, boxes: bestBoxes };
}

let lastDisruptionsGeoJson: {
  key: string;
  result: {
    type: "FeatureCollection";
    features: Array<{
      type: "Feature";
      properties: DisruptionFeatureProperties;
      geometry: { type: "LineString"; coordinates: Coord[] } | { type: "Point"; coordinates: Coord };
    }>;
  };
} | null = null;

/** Glow lines under delayed stretches, and one chip point placed into empty space beside every stretch. */
export function buildDisruptionsGeoJson(disruptions: readonly Disruption[]) {
  type Feature = {
    type: "Feature";
    properties: DisruptionFeatureProperties;
    geometry: { type: "LineString"; coordinates: Coord[] } | { type: "Point"; coordinates: Coord };
  };
  if (disruptions.length === 0) {
    return { type: "FeatureCollection" as const, features: [] as Feature[] };
  }
  const key = JSON.stringify(disruptions);
  if (lastDisruptionsGeoJson?.key === key) {
    return lastDisruptionsGeoJson.result;
  }
  const features: Feature[] = [];
  const placedBoxes: PlacedCalloutBoxes[] = [];
  const ordered = sortDisruptionsBySeverity(disruptions);

  for (const d of ordered) {
    const first = d.stationIds[0] ?? "";
    const last = d.stationIds.at(-1) ?? "";
    const range = stretchRange(d.lineId, first, last);
    if (!range) continue;
    const label = disruptionLabel(d);
    const base = { disruptionId: d.id, kind: d.kind, id: d.lineId, label };
    if (d.kind === "delayed") {
      for (const piece of sliceLineBetween(d.lineId, first, last)) {
        features.push({
          type: "Feature",
          properties: { ...base, offset: piece.offset, sharedCount: piece.sharedCount },
          geometry: { type: "LineString", coordinates: piece.coordinates },
        });
      }
    }
    const placement = pickCalloutPlacement(d.lineId, range, label, placedBoxes);
    placedBoxes.push(placement.boxes);
    features.push({
      type: "Feature",
      properties: {
        ...base,
        offset: 0,
        anchor: placement.corner,
        sortKey: disruptionSeverityRank(d),
      },
      geometry: { type: "Point", coordinates: [placement.pt.lng, placement.pt.lat] },
    });
  }
  const result = { type: "FeatureCollection" as const, features };
  lastDisruptionsGeoJson = { key, result };
  return result;
}

const stationLabel = (id: string) => stationLabels.get(id) ?? getStationName(id);

/** The chip's words (docs/DISRUPTIONS.md §3), written from the disruption's fields. */
export function disruptionLabel(d: Disruption): string {
  const line = lineById.get(d.lineId)?.name ?? d.lineId;
  const first = stationLabel(d.stationIds[0] ?? "");
  const last = stationLabel(d.stationIds.at(-1) ?? "");

  if (d.kind === "no-service") {
    const order = MAP_LINE_STATION_ORDERS[d.lineId] ?? [];
    const whole = order.length > 0 && order.every((id) => d.stationIds.includes(id));
    // Canceled trains say nothing about how long it lasts; the schedule does.
    const when =
      d.cause !== "schedule"
        ? ""
        : d.untilSec !== undefined
          ? ` until ${formatClockTime(d.untilSec)}`
          : " today";
    const text = whole ? `No ${line} trains${when}` : `No trains ${first}–${last}${when}`;
    return d.busBridge ? `${text}, bus bridge` : text;
  }

  // A held train inside a longer run of late trains reads as the run's delay instead.
  if (d.cause === "held-train" && d.stationIds.length === 2) {
    return `${line} train held near ${first}`;
  }
  const minutes = Math.max(1, Math.round((d.delaySec ?? 0) / 60));
  const order = MAP_LINE_STATION_ORDERS[d.lineId] ?? [];
  const terminal = d.directionId === 0 ? order.at(-1) : d.directionId === 1 ? order[0] : undefined;
  const toward = terminal ? ` to ${stationLabel(terminal)}` : "";
  return `${line}${toward}, ~${minutes} min late`;
}

/** True when a live-tracked train's ETA slipped ≥4 min without advancing (T-32). */
export function isTrainHeld(train: { heldSec?: number; realtime: boolean }): boolean {
  return (
    train.realtime &&
    typeof train.heldSec === "number" &&
    train.heldSec >= DISRUPTION_THRESHOLDS.heldSlipSec &&
    isPlausibleDelay(train.heldSec)
  );
}

/** Held badge label ("Held (+4m)") when a train is held/stalled, or null. */
export function trainHeldText(train: { heldSec?: number; realtime: boolean }): string | null {
  if (!isTrainHeld(train)) return null;
  const min = Math.max(1, Math.round(train.heldSec! / 60));
  return `Held (+${min}m)`;
}

/** The "+12" badge beside a live-tracked train 3 or more minutes late, or null. */
export function trainDelayText(train: { delaySec: number; realtime: boolean }): string | null {
  return train.realtime &&
    train.delaySec >= DISRUPTION_THRESHOLDS.badgeDelaySec &&
    isPlausibleDelay(train.delaySec)
    ? `+${Math.round(train.delaySec / 60)}`
    : null;
}

/** Zoomed-out ring weight tier (1 = 3–5m, 2 = 6–9m, 3 = 10+m) for live late trains, or null. */
export function trainDelayTier(train: {
  delaySec: number;
  realtime: boolean;
}): DelayRingTier | null {
  if (
    !train.realtime ||
    train.delaySec < DISRUPTION_THRESHOLDS.badgeDelaySec ||
    !isPlausibleDelay(train.delaySec)
  ) {
    return null;
  }
  const min = Math.round(train.delaySec / 60);
  return min >= 10 ? 3 : min >= 6 ? 2 : 1;
}
