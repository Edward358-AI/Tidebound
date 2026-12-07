import type { StationId } from "@tidebound/bart-data";

import type { TransitIndex } from "./index-data";
import type { TrainPosition } from "./positions";

export interface SegmentMotionCurve {
  /** Physical along-track segment length in meters. */
  lengthM: number;
  /** Simulated ATO run time in seconds. */
  totalTimeSec: number;
  /** 21 monotonically non-decreasing distance fractions in `[0, 1]` at 5% time steps. */
  curve: readonly number[];
  /** 21 instantaneous along-track speeds (m/s) at 5% time steps. */
  speedsMps: readonly number[];
}

const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEG_LAT = 111_320;
const RESAMPLE_STEP_M = 30;
const CURVE_SAMPLES = 21;

// BART ATO & wayside MUX limits (docs/TRAIN-TRACKING.md §3.1; speed codes run ~2 mph under)
const CRUISE_MAX_MPS = 30.6; // ~68.5 mph (PL2 70/80 mph code)
const APPROACH_OUTER_DIST_M = 1150;
const APPROACH_OUTER_MPS = 21.5; // ~48 mph (50 mph code)
const APPROACH_INNER_DIST_M = 520;
const APPROACH_INNER_MPS = 15.4; // ~34.5 mph (36 mph code)
const CODE_27_MPS = 11.2; // ~25 mph (27 mph code)
const CODE_18_MPS = 7.2; // ~16 mph (18 mph code)
const OAC_CABLE_MPS = 13.4; // 30 mph Doppelmayr cable mover
const EBART_CRUISE_MPS = 33.5; // 75 mph Stadler GTW ceiling
const A_LAT_COMFORT_MPS2 = 1.0;
const MIN_CURVE_SPEED_MPS = 6.0;
const ACCEL_LOW_MPS2 = 1.34; // ~3.0 mph/s
const ACCEL_TAPER_KNEE_MPS = 13.9; // ~31 mph
const ACCEL_FLOOR_MPS2 = 0.35; // ~0.78 mph/s
const BRAKE_SERVICE_MPS2 = 0.9; // ~2.0 mph/s
const MAX_PHYSICAL_SPEED_MPS = 35.8; // 80 mph hardware ceiling

interface ZoneCap {
  segmentCapMps?: number;
  departCapMps?: number;
  departM?: number;
  approachCapMps?: number;
  approachM?: number;
  midZones?: ReadonlyArray<{ startM: number; endM: number; capMps: number }>;
  skipWaysideStepdown?: boolean;
}

const SUBWAY_CAP: ZoneCap = { segmentCapMps: APPROACH_OUTER_MPS };
const OAC_CAP: ZoneCap = { segmentCapMps: OAC_CABLE_MPS, skipWaysideStepdown: true };
const EBART_CAP: ZoneCap = { segmentCapMps: EBART_CRUISE_MPS };

const STATIC_ZONE_CAPS: Readonly<Record<string, ZoneCap>> = {
  // Oakland Wye imposed 18-code (7.2 m/s) curves + line-split WOAK->12TH (CX 36 vs C1 18)
  "WOAK->LAKE": {
    segmentCapMps: APPROACH_OUTER_MPS,
    midZones: [
      { startM: 870, endM: 1180, capMps: CODE_27_MPS },
      { startM: 1180, endM: 2500, capMps: CODE_18_MPS },
    ],
  },
  "LAKE->WOAK": {
    segmentCapMps: APPROACH_OUTER_MPS,
    departCapMps: CODE_27_MPS,
    departM: 530,
    midZones: [
      { startM: 530, endM: 1620, capMps: CODE_18_MPS },
      { startM: 1620, endM: 1830, capMps: CODE_27_MPS },
      { startM: 1830, endM: 2050, capMps: APPROACH_INNER_MPS },
    ],
  },
  "12TH->LAKE": {
    segmentCapMps: APPROACH_INNER_MPS,
    midZones: [{ startM: 160, endM: 870, capMps: CODE_18_MPS }],
  },
  "LAKE->12TH": {
    segmentCapMps: APPROACH_INNER_MPS,
    midZones: [{ startM: 210, endM: 920, capMps: CODE_18_MPS }],
  },
  "12TH->WOAK": {
    segmentCapMps: APPROACH_OUTER_MPS,
    midZones: [
      { startM: 200, endM: 1080, capMps: CODE_18_MPS },
      { startM: 1080, endM: 1680, capMps: APPROACH_INNER_MPS },
    ],
  },
  "yellow:WOAK->12TH": { segmentCapMps: APPROACH_INNER_MPS },
  "red:WOAK->12TH": {
    segmentCapMps: APPROACH_OUTER_MPS,
    midZones: [
      { startM: 870, endM: 1120, capMps: APPROACH_INNER_MPS },
      { startM: 1120, endM: 1480, capMps: CODE_27_MPS },
      { startM: 1480, endM: 2340, capMps: CODE_18_MPS },
    ],
  },
  "WOAK->12TH": { segmentCapMps: APPROACH_INNER_MPS },

  // Market St, Glen Park, Oakland, and Berkeley subways
  "EMBR->MONT": SUBWAY_CAP,
  "MONT->EMBR": { segmentCapMps: APPROACH_OUTER_MPS, departCapMps: CODE_27_MPS, departM: 200 },
  "MONT->POWL": SUBWAY_CAP,
  "POWL->MONT": { segmentCapMps: APPROACH_OUTER_MPS, departCapMps: CODE_27_MPS, departM: 260 },
  "POWL->CIVC": SUBWAY_CAP,
  "CIVC->POWL": { segmentCapMps: APPROACH_OUTER_MPS, departCapMps: CODE_27_MPS, departM: 290 },
  "CIVC->16TH": SUBWAY_CAP,
  "16TH->CIVC": SUBWAY_CAP,
  "16TH->24TH": SUBWAY_CAP,
  "24TH->16TH": SUBWAY_CAP,
  "GLEN->BALB": SUBWAY_CAP,
  "BALB->GLEN": SUBWAY_CAP,
  "ASHB->DBRK": SUBWAY_CAP,
  "DBRK->ASHB": SUBWAY_CAP,
  "DBRK->NBRK": SUBWAY_CAP,
  "NBRK->DBRK": SUBWAY_CAP,
  "MCAR->ASHB": SUBWAY_CAP,
  "ASHB->MCAR": { segmentCapMps: APPROACH_OUTER_MPS, approachCapMps: CODE_27_MPS, approachM: 330 },
  "12TH->19TH": {
    segmentCapMps: APPROACH_INNER_MPS,
    departCapMps: CODE_27_MPS,
    departM: 190,
    approachCapMps: CODE_27_MPS,
    approachM: 190,
  },
  "19TH->12TH": {
    segmentCapMps: APPROACH_INNER_MPS,
    departCapMps: CODE_27_MPS,
    departM: 190,
    approachCapMps: CODE_27_MPS,
    approachM: 190,
  },
  "MCAR->19TH": {
    segmentCapMps: APPROACH_OUTER_MPS,
    departCapMps: APPROACH_INNER_MPS,
    departM: 510,
    approachCapMps: CODE_27_MPS,
    approachM: 425,
    midZones: [{ startM: 1100, endM: 2020, capMps: APPROACH_INNER_MPS }],
  },
  "19TH->MCAR": { segmentCapMps: APPROACH_INNER_MPS },

  // Standing I-580 debris restriction (SCOA p. 23) and BAYF<->CAST
  "CAST->WDUB": { approachCapMps: APPROACH_OUTER_MPS, approachM: 2900 },
  "WDUB->CAST": { departCapMps: APPROACH_OUTER_MPS, departM: 3300 },
  "BAYF->CAST": SUBWAY_CAP,
  "CAST->BAYF": {
    approachCapMps: APPROACH_OUTER_MPS,
    approachM: 3300,
    midZones: [{ startM: 3920, endM: 4870, capMps: APPROACH_INNER_MPS }],
  },

  // SFO Wye legs + Millbrae 18-code stub approach
  "SFIA->SBRN": { departCapMps: APPROACH_INNER_MPS, departM: 1200 },
  "SBRN->SFIA": { approachCapMps: APPROACH_INNER_MPS, approachM: 1200 },
  "SFIA->MLBR": {
    departCapMps: APPROACH_INNER_MPS,
    departM: 1200,
    approachCapMps: CODE_18_MPS,
    approachM: 350,
  },
  "MLBR->SFIA": { segmentCapMps: 16.1 },
  "SBRN->MLBR": { departCapMps: 16.1, departM: 500, approachCapMps: CODE_18_MPS, approachM: 350 },
  "MLBR->SBRN": { departCapMps: 16.1, departM: 500, approachCapMps: 16.1, approachM: 500 },

  // Active temporary slow order on BALB<->DALY (Mar 2025-Nov 2026); revert to 21.5 m/s civil cap once lifted
  "BALB->DALY": {
    segmentCapMps: APPROACH_INNER_MPS,
    midZones: [{ startM: 900, endM: 2100, capMps: CODE_27_MPS }],
  },
  "DALY->BALB": { segmentCapMps: APPROACH_INNER_MPS, departCapMps: CODE_27_MPS, departM: 500 },

  // Daly City<->Colma curve & 27-code interlocking/terminal approaches
  "DALY->COLM": { segmentCapMps: APPROACH_INNER_MPS, departCapMps: CODE_27_MPS, departM: 450 },
  "COLM->DALY": { segmentCapMps: APPROACH_INNER_MPS, approachCapMps: CODE_27_MPS, approachM: 450 },
  "ROCK->MCAR": { approachCapMps: CODE_27_MPS, approachM: 330 },
  "NCON->PITT": { approachCapMps: CODE_27_MPS, approachM: 700 },
  "PITT->NCON": { departCapMps: CODE_27_MPS, departM: 700 },
  "WDUB->DUBL": { segmentCapMps: APPROACH_OUTER_MPS, approachCapMps: CODE_27_MPS, approachM: 330 },
  "DUBL->WDUB": { segmentCapMps: APPROACH_OUTER_MPS, departCapMps: CODE_27_MPS, departM: 330 },
  "FTVL->LAKE": { approachCapMps: CODE_27_MPS, approachM: 470 },

  // Non-mainline fleets: OAC cable mover & eBART DMU
  "COLS->OAKL": OAC_CAP,
  "OAKL->COLS": OAC_CAP,
  "PCTR->ANTC": EBART_CAP,
  "ANTC->PCTR": EBART_CAP,
};

const INTERLOCKING_STATIONS = new Set<StationId>(["MCAR", "DALY"]);

function getZoneCap(
  fromStationId: StationId,
  toStationId: StationId,
  lineId?: string,
): ZoneCap | undefined {
  const pairKey = `${fromStationId}->${toStationId}`;
  if (lineId) {
    const lineExplicit = STATIC_ZONE_CAPS[`${lineId}:${pairKey}`];
    if (lineExplicit) return lineExplicit;
  }
  const explicit = STATIC_ZONE_CAPS[pairKey];
  if (explicit) return explicit;
  const fromHub = INTERLOCKING_STATIONS.has(fromStationId);
  const toHub = INTERLOCKING_STATIONS.has(toStationId);
  if (!fromHub && !toHub) return undefined;
  return {
    ...(fromHub ? { departCapMps: 16.1, departM: 450 } : {}),
    ...(toHub ? { approachCapMps: 16.1, approachM: 450 } : {}),
  };
}

function clamp01(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x;
}

function identityMotionCurve(lengthM: number): SegmentMotionCurve {
  const curve = Array.from({ length: CURVE_SAMPLES }, (_, k) => k / (CURVE_SAMPLES - 1));
  const speedsMps = new Array<number>(CURVE_SAMPLES).fill(0);
  return { lengthM, totalTimeSec: 0, curve, speedsMps };
}

/**
 * Build a deterministic 21-sample normalized `d(t)` curve and velocity profile
 * from a `[lat, lng]` polyline using 3-point Menger curvature, wayside step-downs,
 * and two-pass tapered ATO kinematics.
 */
export function solveAtoMotionCurve(
  points: ReadonlyArray<readonly [number, number]>,
  fromStationId: StationId,
  toStationId: StationId,
  lineId?: string,
): SegmentMotionCurve {
  if (points.length < 2) {
    return identityMotionCurve(0);
  }

  const lat0 = points[0]![0];
  const lng0 = points[0]![1];
  const cosLat = Math.cos(lat0 * DEG_TO_RAD);

  const rawX: number[] = [0];
  const rawY: number[] = [0];
  const rawS: number[] = [0];
  let totalM = 0;

  for (let i = 1; i < points.length; i++) {
    const x = (points[i]![1] - lng0) * METERS_PER_DEG_LAT * cosLat;
    const y = (points[i]![0] - lat0) * METERS_PER_DEG_LAT;
    const step = Math.hypot(x - rawX[i - 1]!, y - rawY[i - 1]!);
    totalM += step;
    rawX.push(x);
    rawY.push(y);
    rawS.push(totalM);
  }

  if (totalM < 1) {
    return identityMotionCurve(totalM);
  }

  const n = Math.max(2, Math.round(totalM / RESAMPLE_STEP_M));
  const ds = totalM / n;
  const rx = new Float64Array(n + 1);
  const ry = new Float64Array(n + 1);
  const rs = new Float64Array(n + 1);

  let rawCursor = 0;
  for (let i = 0; i <= n; i++) {
    const s = i * ds;
    rs[i] = s;
    while (rawCursor + 1 < rawS.length - 1 && rawS[rawCursor + 1]! < s) {
      rawCursor++;
    }
    const sA = rawS[rawCursor]!;
    const sB = rawS[rawCursor + 1]!;
    const span = sB - sA;
    const f = span > 0 ? (s - sA) / span : 0;
    rx[i] = rawX[rawCursor]! + f * (rawX[rawCursor + 1]! - rawX[rawCursor]!);
    ry[i] = rawY[rawCursor]! + f * (rawY[rawCursor + 1]! - rawY[rawCursor]!);
  }

  const zone = getZoneCap(fromStationId, toStationId, lineId);
  const vmax = new Float64Array(n + 1);
  vmax[0] = 0;
  vmax[n] = 0;

  for (let i = 1; i < n; i++) {
    const s = rs[i]!;
    const rem = totalM - s;
    let cap = zone?.segmentCapMps ?? CRUISE_MAX_MPS;
    if (zone?.departCapMps !== undefined && zone.departM !== undefined && s <= zone.departM) {
      cap = Math.min(cap, zone.departCapMps);
    }
    if (zone?.approachCapMps !== undefined && zone.approachM !== undefined && rem <= zone.approachM) {
      cap = Math.min(cap, zone.approachCapMps);
    }
    if (zone?.midZones) {
      for (const mz of zone.midZones) {
        if (s >= mz.startM && s <= mz.endM) {
          cap = Math.min(cap, mz.capMps);
        }
      }
    }
    if (!zone?.skipWaysideStepdown) {
      if (rem <= APPROACH_INNER_DIST_M) {
        cap = Math.min(cap, APPROACH_INNER_MPS);
      } else if (rem <= APPROACH_OUTER_DIST_M) {
        cap = Math.min(cap, APPROACH_OUTER_MPS);
      }
    }

    const dx1 = rx[i]! - rx[i - 1]!;
    const dy1 = ry[i]! - ry[i - 1]!;
    const dx2 = rx[i + 1]! - rx[i]!;
    const dy2 = ry[i + 1]! - ry[i]!;
    const dx3 = rx[i + 1]! - rx[i - 1]!;
    const dy3 = ry[i + 1]! - ry[i - 1]!;
    const twiceArea = Math.abs(dx1 * dy3 - dy1 * dx3);
    if (twiceArea > 1e-6) {
      const a = Math.hypot(dx1, dy1);
      const b = Math.hypot(dx2, dy2);
      const c = Math.hypot(dx3, dy3);
      const radiusM = (a * b * c) / (2 * twiceArea);
      const curveCap = Math.max(MIN_CURVE_SPEED_MPS, Math.sqrt(A_LAT_COMFORT_MPS2 * radiusM));
      cap = Math.min(cap, curveCap);
    }
    vmax[i] = cap;
  }

  const v = Float64Array.from(vmax);
  for (let i = 0; i < n; i++) {
    const vi = v[i]!;
    const acc =
      vi <= ACCEL_TAPER_KNEE_MPS
        ? ACCEL_LOW_MPS2
        : Math.max(ACCEL_FLOOR_MPS2, ACCEL_LOW_MPS2 * (ACCEL_TAPER_KNEE_MPS / vi));
    v[i + 1] = Math.min(v[i + 1]!, Math.sqrt(vi * vi + 2 * acc * ds));
  }
  for (let i = n - 1; i >= 0; i--) {
    v[i] = Math.min(v[i]!, Math.sqrt(v[i + 1]! * v[i + 1]! + 2 * BRAKE_SERVICE_MPS2 * ds));
  }

  const t = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) {
    t[i] = t[i - 1]! + (2 * ds) / Math.max(0.5, v[i - 1]! + v[i]!);
  }
  const totalTimeSec = t[n]!;
  if (totalTimeSec <= 0) {
    return identityMotionCurve(totalM);
  }

  const curve = new Array<number>(CURVE_SAMPLES);
  const speedsMps = new Array<number>(CURVE_SAMPLES);
  curve[0] = 0;
  speedsMps[0] = 0;
  curve[CURVE_SAMPLES - 1] = 1;
  speedsMps[CURVE_SAMPLES - 1] = 0;

  let tCursor = 0;
  for (let k = 1; k < CURVE_SAMPLES - 1; k++) {
    const targetT = (k / (CURVE_SAMPLES - 1)) * totalTimeSec;
    while (tCursor + 1 < n && t[tCursor + 1]! < targetT) {
      tCursor++;
    }
    const tA = t[tCursor]!;
    const tB = t[tCursor + 1]!;
    const spanT = tB - tA;
    const f = spanT > 0 ? (targetT - tA) / spanT : 0;
    const sInterp = rs[tCursor]! + f * ds;
    const vInterp = v[tCursor]! + f * (v[tCursor + 1]! - v[tCursor]!);
    curve[k] = Math.max(curve[k - 1]!, clamp01(sInterp / totalM));
    speedsMps[k] = vInterp;
  }

  return { lengthM: totalM, totalTimeSec, curve, speedsMps };
}

/** Look up and cache the `SegmentMotionCurve` for a directed segment in `TransitIndex`. */
export function getSegmentMotionCurve(
  index: TransitIndex,
  shapeId: string | undefined,
  fromStationId: StationId,
  toStationId: StationId,
  idxA: number,
  idxB: number,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  lineId?: string,
): SegmentMotionCurve {
  const shape = shapeId ? index.data.shapes[shapeId] : undefined;
  const useShape = Boolean(shape && idxA >= 0 && idxB > idxA && idxB < shape.length);
  const key = `${useShape ? shapeId : "chord"}:${lineId ?? "*"}:${fromStationId}->${toStationId}`;
  const cached = index.segmentCurveCache.get(key);
  if (cached) {
    return cached;
  }

  const pts: Array<readonly [number, number]> = useShape
    ? shape!.slice(idxA, idxB + 1).map((p) => [p[0], p[1]] as const)
    : [
        [fromLat, fromLng],
        [toLat, toLng],
      ];

  const solved = solveAtoMotionCurve(pts, fromStationId, toStationId, lineId);
  index.segmentCurveCache.set(key, solved);
  return solved;
}

/** Evaluate normalized along-track `progress` and scaled instantaneous `speedMps` at `timeFraction`. */
export function evaluateMotionCurve(
  motion: SegmentMotionCurve,
  timeFraction: number,
  segmentSpanSec: number,
): { progress: number; speedMps: number } {
  const u = clamp01(timeFraction);
  const scaled = u * (CURVE_SAMPLES - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(CURVE_SAMPLES - 1, lo + 1);
  const f = scaled - lo;

  const progress = clamp01(motion.curve[lo]! + f * (motion.curve[hi]! - motion.curve[lo]!));
  const rawSpeed = motion.speedsMps[lo]! + f * (motion.speedsMps[hi]! - motion.speedsMps[lo]!);
  if (segmentSpanSec <= 0 || motion.totalTimeSec <= 0) {
    return { progress, speedMps: 0 };
  }
  const speedScale = motion.totalTimeSec / segmentSpanSec;
  const speedMps = Math.min(MAX_PHYSICAL_SPEED_MPS, Math.max(0, rawSpeed * speedScale));
  return { progress, speedMps };
}

/** Format rider-friendly micro-location copy for a train (docs/TRAIN-TRACKING.md §3.5). */
export function formatTrainMicroLocation(
  train: Pick<
    TrainPosition,
    | "status"
    | "previousStationId"
    | "nextStationId"
    | "nextPlatformCode"
    | "progress"
    | "etaNextSec"
  >,
  stationNameById: ReadonlyMap<StationId, string> | Readonly<Record<StationId, string>>,
): string {
  const nameOf = (id: StationId): string => {
    const found =
      stationNameById instanceof Map
        ? stationNameById.get(id)
        : (stationNameById as Readonly<Record<string, string | undefined>>)[id];
    return found ?? id;
  };

  if (train.status === "AT_STATION") {
    const stationName = nameOf(train.nextStationId || train.previousStationId);
    const code = train.nextPlatformCode.trim();
    return code ? `At ${stationName} Platform ${code}` : `At ${stationName}`;
  }

  const isTransbay =
    (train.previousStationId === "EMBR" && train.nextStationId === "WOAK") ||
    (train.previousStationId === "WOAK" && train.nextStationId === "EMBR");
  if (isTransbay && train.progress >= 0.12 && train.progress <= 0.88) {
    return "In Transbay Tube";
  }

  if (train.progress >= 0.8 || train.etaNextSec <= 45) {
    return `Approaching ${nameOf(train.nextStationId)}`;
  }

  return `Between ${nameOf(train.previousStationId)} and ${nameOf(train.nextStationId)}`;
}
