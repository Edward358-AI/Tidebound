import { MAP_LINES, MAP_STATIONS } from "../generated/map-geo";

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos(37.75 * DEG_TO_RAD);
const STITCH_TOLERANCE_M = 10;

export const MAX_TRACK_SNAP_M = 150;
export const MAX_EXTRAPOLATION_SEC = 12;
export const CORRECTION_BLEND_MS = 1_500;
export const MAX_CORRECTION_BLEND_MS = 6_000;
export const MAX_BLEND_EXTRA_SPEED_MPS = 25;
export const MAX_BLEND_DISTANCE_METERS = 350;
export const MAX_OVERSHOOT_HOLD_M = 150;
export const MAX_OVERSHOOT_BLEND_MS = 12_000;
export const HELD_STOP_SEC = 240;
const REVERSAL_DELTA_DEG = 135;

export interface StitchedTrack {
  /** `[lng, lat]` coordinates matching GeoJSON `LineString` vertex order. */
  coords: readonly [number, number][];
  /** Cumulative distance (meters) from `coords[0]` at each vertex. */
  alongM: readonly number[];
  /** Forward geographic bearing (`0..360`) for each segment `i -> i + 1`. */
  segBearings: readonly number[];
}

export interface TrackProjection {
  lat: number;
  lng: number;
  alongM: number;
  perpDistM: number;
  segBearingFwd: number;
}

export function approxDistM(lngA: number, latA: number, lngB: number, latB: number): number {
  const dx = (lngB - lngA) * M_PER_DEG_LNG;
  const dy = (latB - latA) * M_PER_DEG_LAT;
  return Math.hypot(dx, dy);
}

function bearingDegrees(lat1: number, lng1: number, lat2: number, lng2: number): number {
  if (lat1 === lat2 && lng1 === lng2) return 0;
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dLambda = (lng2 - lng1) * DEG_TO_RAD;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = (Math.atan2(y, x) * RAD_TO_DEG + 360) % 360;
  return Number.isFinite(deg) ? deg : 0;
}

function bearingDeltaDegrees(fromDeg: number, toDeg: number): number {
  return ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
}

/** Shortest-arc angular interpolation between two bearings in degrees (`0..360`). */
export function interpolateBearing(prevDeg: number, nextDeg: number, alpha: number): number {
  const delta = bearingDeltaDegrees(prevDeg, nextDeg);
  return (prevDeg + delta * alpha + 360) % 360;
}

function alignBearingToReference(trackBearingFwd: number, refBearingDeg: number): number {
  return Math.abs(bearingDeltaDegrees(refBearingDeg, trackBearingFwd)) <= 90
    ? trackBearingFwd
    : (trackBearingFwd + 180) % 360;
}

/**
 * Assemble one continuous `[lng, lat]` polyline from a line's `MAP_LINES` features.
 * Junction ordering splits lines into multiple segments; matching endpoints within 10 m
 * stitches them (including segments like Orange across the Oakland Wye) into one chain.
 */
function stitchSegments(segments: readonly (readonly [number, number][])[]): StitchedTrack | null {
  if (segments.length === 0) return null;
  let chain: [number, number][] = segments[0]!.map((pt) => [pt[0], pt[1]]);
  const rest = segments.slice(1).map((seg) => seg.map((pt) => [pt[0], pt[1]] as [number, number]));

  while (rest.length > 0) {
    let stitched = false;
    const head = chain[0]!;
    const tail = chain[chain.length - 1]!;
    for (let i = 0; i < rest.length; i++) {
      const seg = rest[i]!;
      const segStart = seg[0]!;
      const segEnd = seg[seg.length - 1]!;
      if (approxDistM(tail[0], tail[1], segStart[0], segStart[1]) <= STITCH_TOLERANCE_M) {
        chain.push(...seg.slice(1));
        rest.splice(i, 1);
        stitched = true;
        break;
      }
      if (approxDistM(tail[0], tail[1], segEnd[0], segEnd[1]) <= STITCH_TOLERANCE_M) {
        chain.push(...seg.slice(0, -1).reverse());
        rest.splice(i, 1);
        stitched = true;
        break;
      }
      if (approxDistM(head[0], head[1], segEnd[0], segEnd[1]) <= STITCH_TOLERANCE_M) {
        chain = [...seg.slice(0, -1), ...chain];
        rest.splice(i, 1);
        stitched = true;
        break;
      }
      if (approxDistM(head[0], head[1], segStart[0], segStart[1]) <= STITCH_TOLERANCE_M) {
        chain = [...seg.slice(1).reverse(), ...chain];
        rest.splice(i, 1);
        stitched = true;
        break;
      }
    }
    if (!stitched) {
      return null;
    }
  }

  // Drop duplicate zero-length vertices so every segment has a well-defined tangent.
  const deduped: [number, number][] = [];
  for (const pt of chain) {
    const prev = deduped[deduped.length - 1];
    if (!prev || approxDistM(prev[0], prev[1], pt[0], pt[1]) > 0.05) {
      deduped.push(pt);
    }
  }
  if (deduped.length < 2) return null;

  const alongM = new Array<number>(deduped.length);
  const segBearings = new Array<number>(deduped.length - 1);
  alongM[0] = 0;
  for (let i = 0; i < deduped.length - 1; i++) {
    const a = deduped[i]!;
    const b = deduped[i + 1]!;
    alongM[i + 1] = alongM[i]! + approxDistM(a[0], a[1], b[0], b[1]);
    segBearings[i] = bearingDegrees(a[1], a[0], b[1], b[0]);
  }

  return { coords: deduped, alongM, segBearings };
}

let cachedTracks: Map<string, StitchedTrack> | null = null;

/** Build/return the lazily cached stitched polylines for each line in `MAP_LINES`. */
export function getStitchedTracks(): ReadonlyMap<string, StitchedTrack> {
  if (cachedTracks) return cachedTracks;

  const grouped = new Map<string, (readonly [number, number][])[]>();
  for (const feature of MAP_LINES.features) {
    const lineId = feature.properties.id;
    const list = grouped.get(lineId);
    if (list) {
      list.push(feature.geometry.coordinates);
    } else {
      grouped.set(lineId, [feature.geometry.coordinates]);
    }
  }

  const out = new Map<string, StitchedTrack>();
  for (const [lineId, segs] of grouped) {
    const stitched = stitchSegments(segs);
    if (stitched) {
      out.set(lineId, stitched);
    }
  }
  cachedTracks = out;
  return out;
}

/** Closest point on `track` to `(lat, lng)` in local planar meters. */
export function projectOntoTrack(
  track: StitchedTrack,
  lat: number,
  lng: number,
): TrackProjection | null {
  const { coords, alongM, segBearings } = track;
  if (coords.length < 2) return null;

  let bestDistSq = Infinity;
  let bestLat = lat;
  let bestLng = lng;
  let bestAlongM = 0;
  let bestBearing = 0;

  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i]!;
    const b = coords[i + 1]!;
    const dxSeg = (b[0] - a[0]) * M_PER_DEG_LNG;
    const dySeg = (b[1] - a[1]) * M_PER_DEG_LAT;
    const lenSq = dxSeg * dxSeg + dySeg * dySeg;
    if (lenSq <= 0) continue;

    const dxPt = (lng - a[0]) * M_PER_DEG_LNG;
    const dyPt = (lat - a[1]) * M_PER_DEG_LAT;
    const t = Math.min(1, Math.max(0, (dxPt * dxSeg + dyPt * dySeg) / lenSq));
    const projX = t * dxSeg;
    const projY = t * dySeg;
    const dSq = (dxPt - projX) * (dxPt - projX) + (dyPt - projY) * (dyPt - projY);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestLng = a[0] + t * (b[0] - a[0]);
      bestLat = a[1] + t * (b[1] - a[1]);
      bestAlongM = alongM[i]! + t * (alongM[i + 1]! - alongM[i]!);
      bestBearing = segBearings[i]!;
    }
  }

  if (!Number.isFinite(bestDistSq)) return null;
  return {
    lat: bestLat,
    lng: bestLng,
    alongM: bestAlongM,
    perpDistM: Math.sqrt(bestDistSq),
    segBearingFwd: bestBearing,
  };
}

/** Evaluate `(lat, lng)` and forward track tangent at cumulative distance `targetAlongM`. */
export function sampleTrackAtDistance(
  track: StitchedTrack,
  targetAlongM: number,
): { lat: number; lng: number; segBearingFwd: number } {
  const { coords, alongM, segBearings } = track;
  const lastIdx = coords.length - 1;
  if (targetAlongM <= alongM[0]!) {
    return { lat: coords[0]![1], lng: coords[0]![0], segBearingFwd: segBearings[0] ?? 0 };
  }
  if (targetAlongM >= alongM[lastIdx]!) {
    return {
      lat: coords[lastIdx]![1],
      lng: coords[lastIdx]![0],
      segBearingFwd: segBearings[segBearings.length - 1] ?? 0,
    };
  }

  let lo = 0;
  let hi = lastIdx - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const aDist = alongM[mid]!;
    const bDist = alongM[mid + 1]!;
    if (targetAlongM < aDist) {
      hi = mid - 1;
    } else if (targetAlongM > bDist) {
      lo = mid + 1;
    } else {
      const span = bDist - aDist;
      const frac = span > 0 ? (targetAlongM - aDist) / span : 0;
      const a = coords[mid]!;
      const b = coords[mid + 1]!;
      return {
        lat: a[1] + frac * (b[1] - a[1]),
        lng: a[0] + frac * (b[0] - a[0]),
        segBearingFwd: segBearings[mid] ?? 0,
      };
    }
  }

  return { lat: coords[0]![1], lng: coords[0]![0], segBearingFwd: segBearings[0] ?? 0 };
}

/** Snap a train's coordinates onto its line's rendered `MAP_LINES` track when within 150 m. */
export function snapTrainToTrack<T extends { lineId: string; lat: number; lng: number }>(
  train: T,
  tracks: ReadonlyMap<string, StitchedTrack> = getStitchedTracks(),
): T {
  const track = tracks.get(train.lineId);
  if (!track) return train;
  const proj = projectOntoTrack(track, train.lat, train.lng);
  if (!proj || proj.perpDistM > MAX_TRACK_SNAP_M) return train;
  return { ...train, lat: proj.lat, lng: proj.lng };
}

let cachedStationCoords: ReadonlyMap<string, readonly [number, number]> | null = null;

/** Lazily cached `[lng, lat]` coordinates by station ID from `MAP_STATIONS`. */
export function getStationCoords(): ReadonlyMap<string, readonly [number, number]> {
  if (cachedStationCoords) return cachedStationCoords;
  cachedStationCoords = new Map(
    MAP_STATIONS.features.map((f) => [f.properties.id, f.geometry.coordinates] as const),
  );
  return cachedStationCoords;
}

export type DeadReckonTrain = {
  lineId: string;
  lat: number;
  lng: number;
  bearingDeg: number;
  status?: string;
  nextStationId?: string;
  speedMps?: number;
  computedAtMs?: number;
  heldSec?: number;
};

/** Clamped seconds elapsed since `computedAtMs`, zeroed when berthed or held >= 240 s. */
export function extrapolationDtSec(
  nowMs: number,
  computedAtMs?: number,
  status?: string,
  heldSec?: number,
): number {
  if (status === "AT_STATION" || (heldSec ?? 0) >= HELD_STOP_SEC) return 0;
  if (computedAtMs === undefined || !Number.isFinite(computedAtMs)) return 0;
  const raw = (nowMs - computedAtMs) / 1000;
  return Math.min(MAX_EXTRAPOLATION_SEC, Math.max(0, raw));
}

export interface ExtrapolatedTrainState<T> {
  train: T;
  track?: StitchedTrack;
  alongM: number;
  dirSign?: 1 | -1;
  clampedAtNextStation: boolean;
  isMoving: boolean;
}

/**
 * Evaluate a train's forward dead-reckoned position along `StitchedTrack` at `nowMs`,
 * clamping so it never overshoots `nextStationId`.
 */
export function evaluateTrainDeadReckoning<T extends DeadReckonTrain>(
  train: T,
  nowMs: number,
  tracks: ReadonlyMap<string, StitchedTrack> = getStitchedTracks(),
  stationCoords: ReadonlyMap<string, readonly [number, number]> = getStationCoords(),
): ExtrapolatedTrainState<T> {
  const track = tracks.get(train.lineId);
  if (!track) {
    return { train, alongM: 0, clampedAtNextStation: false, isMoving: false };
  }
  const proj = projectOntoTrack(track, train.lat, train.lng);
  if (!proj || proj.perpDistM > MAX_TRACK_SNAP_M) {
    return { train, alongM: 0, clampedAtNextStation: false, isMoving: false };
  }

  const rawElapsedSec =
    train.computedAtMs !== undefined && Number.isFinite(train.computedAtMs)
      ? (nowMs - train.computedAtMs) / 1000
      : null;
  const dt = extrapolationDtSec(nowMs, train.computedAtMs, train.status, train.heldSec);
  const speedMps =
    train.status === "AT_STATION" || (train.heldSec ?? 0) >= HELD_STOP_SEC
      ? 0
      : Math.max(0, train.speedMps ?? 0);

  if (speedMps <= 0 || rawElapsedSec === null) {
    return {
      train: { ...train, lat: proj.lat, lng: proj.lng },
      track,
      alongM: proj.alongM,
      clampedAtNextStation: false,
      isMoving: false,
    };
  }

  const dirSign = Math.abs(bearingDeltaDegrees(train.bearingDeg, proj.segBearingFwd)) <= 90 ? 1 : -1;
  const minTrackM = track.alongM[0]!;
  const maxTrackM = track.alongM[track.alongM.length - 1]!;
  const rawAlongM = proj.alongM + dirSign * speedMps * dt;
  let targetAlongM = Math.min(maxTrackM, Math.max(minTrackM, rawAlongM));
  let clampedAtNextStation =
    targetAlongM !== rawAlongM ||
    (dt === 0 &&
      ((dirSign > 0 && proj.alongM >= maxTrackM) || (dirSign < 0 && proj.alongM <= minTrackM)));

  const nextCoord = train.nextStationId ? stationCoords.get(train.nextStationId) : undefined;
  if (nextCoord) {
    if (approxDistM(train.lng, train.lat, nextCoord[0], nextCoord[1]) <= 15) {
      targetAlongM = proj.alongM;
      clampedAtNextStation = true;
    } else {
      const nextProj = projectOntoTrack(track, nextCoord[1], nextCoord[0]);
      if (
        nextProj &&
        nextProj.perpDistM <= MAX_TRACK_SNAP_M &&
        (nextProj.alongM - proj.alongM) * dirSign >= 0
      ) {
        if (dirSign > 0 && targetAlongM >= nextProj.alongM) {
          targetAlongM = nextProj.alongM;
          clampedAtNextStation = true;
        } else if (dirSign < 0 && targetAlongM <= nextProj.alongM) {
          targetAlongM = nextProj.alongM;
          clampedAtNextStation = true;
        }
      }
    }
  }

  if (dt <= 0) {
    return {
      train: { ...train, lat: proj.lat, lng: proj.lng },
      track,
      alongM: proj.alongM,
      dirSign,
      clampedAtNextStation,
      isMoving: !clampedAtNextStation && rawElapsedSec < MAX_EXTRAPOLATION_SEC,
    };
  }

  const sampled = sampleTrackAtDistance(track, targetAlongM);
  const bearingDeg = alignBearingToReference(sampled.segBearingFwd, train.bearingDeg);
  return {
    train: { ...train, lat: sampled.lat, lng: sampled.lng, bearingDeg },
    track,
    alongM: targetAlongM,
    dirSign,
    clampedAtNextStation,
    isMoving: !clampedAtNextStation && rawElapsedSec < MAX_EXTRAPOLATION_SEC,
  };
}

/** Pure forward track-extrapolation helper returning the updated train coordinates. */
export function extrapolateTrainAlongTrack<T extends DeadReckonTrain>(
  train: T,
  nowMs: number,
  tracks: ReadonlyMap<string, StitchedTrack> = getStitchedTracks(),
  stationCoords: ReadonlyMap<string, readonly [number, number]> = getStationCoords(),
): T {
  return evaluateTrainDeadReckoning(train, nowMs, tracks, stationCoords).train;
}

export interface PreparedTrainCorrection<T extends DeadReckonTrain> {
  next: T;
  track?: StitchedTrack;
  /** Signed residual along `track` (`renderedAlongM - targetAlongM` at arrival), 0 when snapped. */
  residualAlongM: number;
  residualLat: number;
  residualLng: number;
  prevBearingDeg: number;
  blendDurationMs?: number;
  minForwardAlongM?: number;
  dirSign?: 1 | -1;
  snapped: boolean;
}

/**
 * Compute the initial poll-correction residual between a train's previously rendered position
 * and its current forward-extrapolated target. Snaps immediately on large jumps, reversals,
 * line changes, or when `forceSnap` is set.
 */
export function prepareTrainCorrection<
  T extends DeadReckonTrain,
  P extends { lineId: string; lat: number; lng: number; bearingDeg: number } = T,
>(
  prev: P | undefined,
  next: T,
  nowMs: number,
  maxSnapDistanceM: number,
  options?: { forceSnap?: boolean },
  tracks: ReadonlyMap<string, StitchedTrack> = getStitchedTracks(),
  stationCoords: ReadonlyMap<string, readonly [number, number]> = getStationCoords(),
): PreparedTrainCorrection<T> {
  const target = evaluateTrainDeadReckoning(next, nowMs, tracks, stationCoords);
  const snap = (): PreparedTrainCorrection<T> => ({
    next,
    track: target.track,
    residualAlongM: 0,
    residualLat: 0,
    residualLng: 0,
    prevBearingDeg: target.train.bearingDeg,
    snapped: true,
  });

  if (!prev || options?.forceSnap || prev.lineId !== next.lineId) {
    return snap();
  }

  const straightDistM = approxDistM(prev.lng, prev.lat, target.train.lng, target.train.lat);
  if (straightDistM > maxSnapDistanceM) {
    return snap();
  }

  if (Math.abs(bearingDeltaDegrees(prev.bearingDeg, target.train.bearingDeg)) >= REVERSAL_DELTA_DEG) {
    return snap();
  }

  const blendDurationForDist = (distM: number): number =>
    Math.min(
      MAX_CORRECTION_BLEND_MS,
      Math.max(CORRECTION_BLEND_MS, Math.round(((2 * distM) / MAX_BLEND_EXTRA_SPEED_MPS) * 1000)),
    );

  if (target.track) {
    const projPrev = projectOntoTrack(target.track, prev.lat, prev.lng);
    if (projPrev && projPrev.perpDistM <= MAX_TRACK_SNAP_M) {
      const deltaAlongM = projPrev.alongM - target.alongM;
      const trackDistM = Math.abs(deltaAlongM);
      if (trackDistM > maxSnapDistanceM || trackDistM > 2.5 * Math.max(straightDistM, 40)) {
        return snap();
      }
      const dirSign: 1 | -1 =
        target.dirSign ??
        (Math.abs(bearingDeltaDegrees(target.train.bearingDeg, projPrev.segBearingFwd)) <= 90
          ? 1
          : -1);
      const aheadM = deltaAlongM * dirSign;
      if (aheadM > 0) {
        if (!target.isMoving || aheadM > MAX_OVERSHOOT_HOLD_M) {
          if (straightDistM >= 20 || aheadM > MAX_OVERSHOOT_HOLD_M) {
            return snap();
          }
        } else {
          return {
            next,
            track: target.track,
            residualAlongM: deltaAlongM,
            residualLat: 0,
            residualLng: 0,
            prevBearingDeg: prev.bearingDeg,
            blendDurationMs: Math.min(
              MAX_OVERSHOOT_BLEND_MS,
              Math.max(
                CORRECTION_BLEND_MS,
                Math.ceil(((2 * aheadM) / Math.max(next.speedMps ?? 0, 0.5)) * 1000),
              ),
            ),
            minForwardAlongM: projPrev.alongM,
            dirSign,
            snapped: false,
          };
        }
      }
      return {
        next,
        track: target.track,
        residualAlongM: deltaAlongM,
        residualLat: 0,
        residualLng: 0,
        prevBearingDeg: prev.bearingDeg,
        blendDurationMs: blendDurationForDist(trackDistM),
        snapped: deltaAlongM === 0,
      };
    }
  }

  if (
    straightDistM >= 20 &&
    Math.abs(bearingDeltaDegrees(prev.bearingDeg, target.train.bearingDeg)) <= 60
  ) {
    const moveBearing = bearingDegrees(prev.lat, prev.lng, target.train.lat, target.train.lng);
    if (Math.abs(bearingDeltaDegrees(moveBearing, target.train.bearingDeg)) >= REVERSAL_DELTA_DEG) {
      return snap();
    }
  }

  const residualLat = prev.lat - target.train.lat;
  const residualLng = prev.lng - target.train.lng;
  return {
    next,
    residualAlongM: 0,
    residualLat,
    residualLng,
    prevBearingDeg: prev.bearingDeg,
    blendDurationMs: blendDurationForDist(straightDistM),
    snapped: residualLat === 0 && residualLng === 0,
  };
}

/**
 * Evaluate a train's live dead-reckoned position at `nowMs` combined with ease-out decay
 * of any poll-correction residual over `blendDurationMs` (defaults to prepared adaptive duration).
 */
export function evalTrainDeadReckoning<T extends DeadReckonTrain>(
  prepared: PreparedTrainCorrection<T>,
  nowMs: number,
  blendElapsedMs: number,
  blendDurationMs?: number,
  tracks: ReadonlyMap<string, StitchedTrack> = getStitchedTracks(),
  stationCoords: ReadonlyMap<string, readonly [number, number]> = getStationCoords(),
): { train: T; active: boolean } {
  const target = evaluateTrainDeadReckoning(prepared.next, nowMs, tracks, stationCoords);
  const effectiveDurationMs = blendDurationMs ?? prepared.blendDurationMs ?? CORRECTION_BLEND_MS;
  const t =
    effectiveDurationMs > 0 ? Math.min(1, Math.max(0, blendElapsedMs / effectiveDurationMs)) : 1;
  const remainingFrac = (1 - t) * (1 - t);

  if (prepared.track && prepared.minForwardAlongM !== undefined && prepared.dirSign !== undefined) {
    const minTrackM = prepared.track.alongM[0]!;
    const maxTrackM = prepared.track.alongM[prepared.track.alongM.length - 1]!;
    const rawAlongM =
      prepared.snapped || remainingFrac <= 0
        ? target.alongM
        : target.alongM + prepared.residualAlongM * remainingFrac;
    const clampedForward =
      prepared.dirSign > 0
        ? Math.max(prepared.minForwardAlongM, rawAlongM)
        : Math.min(prepared.minForwardAlongM, rawAlongM);
    const boundedAlongM = Math.min(maxTrackM, Math.max(minTrackM, clampedForward));
    const sampled = sampleTrackAtDistance(prepared.track, boundedAlongM);
    const bearingDeg = alignBearingToReference(sampled.segBearingFwd, target.train.bearingDeg);
    return {
      train: { ...prepared.next, lat: sampled.lat, lng: sampled.lng, bearingDeg },
      active: target.isMoving || remainingFrac > 0,
    };
  }

  if (prepared.snapped || remainingFrac <= 0) {
    return { train: target.train, active: target.isMoving };
  }

  if (prepared.track && prepared.residualAlongM !== 0) {
    const minTrackM = prepared.track.alongM[0]!;
    const maxTrackM = prepared.track.alongM[prepared.track.alongM.length - 1]!;
    const blendedAlongM = Math.min(
      maxTrackM,
      Math.max(minTrackM, target.alongM + prepared.residualAlongM * remainingFrac),
    );
    const sampled = sampleTrackAtDistance(prepared.track, blendedAlongM);
    const bearingDeg = alignBearingToReference(sampled.segBearingFwd, target.train.bearingDeg);
    return {
      train: { ...prepared.next, lat: sampled.lat, lng: sampled.lng, bearingDeg },
      active: true,
    };
  }

  if (prepared.residualLat !== 0 || prepared.residualLng !== 0) {
    return {
      train: {
        ...prepared.next,
        lat: target.train.lat + prepared.residualLat * remainingFrac,
        lng: target.train.lng + prepared.residualLng * remainingFrac,
        bearingDeg: interpolateBearing(
          prepared.prevBearingDeg,
          target.train.bearingDeg,
          1 - remainingFrac,
        ),
      },
      active: true,
    };
  }

  return { train: target.train, active: target.isMoving };
}
