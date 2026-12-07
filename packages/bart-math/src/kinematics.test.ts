import { describe, expect, it } from "vitest";

import {
  evaluateMotionCurve,
  formatTrainMicroLocation,
  solveAtoMotionCurve,
} from "./kinematics";

function straightPoints(lengthM: number, stepM = 50): Array<[number, number]> {
  const lat0 = 37.75;
  const lng0 = -122.2;
  const dLatPerM = 1 / 111_320;
  const n = Math.max(2, Math.round(lengthM / stepM));
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) {
    pts.push([lat0 + (lengthM * (i / n)) * dLatPerM, lng0]);
  }
  return pts;
}

function circularArcPoints(radiusM: number, arcAngleRad: number, stepM = 20): Array<[number, number]> {
  const lat0 = 37.8;
  const lng0 = -122.28;
  const cosLat = Math.cos((37.75 * Math.PI) / 180);
  const arcLen = radiusM * arcAngleRad;
  const n = Math.max(6, Math.round(arcLen / stepM));
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) {
    const theta = (arcAngleRad * i) / n;
    const x = radiusM * Math.sin(theta);
    const y = radiusM * (1 - Math.cos(theta));
    pts.push([lat0 + y / 111_320, lng0 + x / (111_320 * cosLat)]);
  }
  return pts;
}

describe("solveAtoMotionCurve & evaluateMotionCurve", () => {
  it("produces a monotonic 21-sample d(t) curve with PL2 cruise, approach step-downs, and zero endpoints", () => {
    const curve = solveAtoMotionCurve(straightPoints(5000), "FTVL", "COLS");
    expect(curve.lengthM).toBeCloseTo(5000, -1);
    expect(curve.curve).toHaveLength(21);
    expect(curve.speedsMps).toHaveLength(21);
    expect(curve.curve[0]).toBe(0);
    expect(curve.curve[20]).toBe(1);
    expect(curve.speedsMps[0]).toBe(0);
    expect(curve.speedsMps[20]).toBe(0);

    for (let i = 1; i < curve.curve.length; i++) {
      expect(curve.curve[i]!).toBeGreaterThanOrEqual(curve.curve[i - 1]!);
    }

    // Mid-segment cruise reaches ~68.5 mph (30.6 m/s)
    const peakSpeed = Math.max(...curve.speedsMps);
    expect(peakSpeed).toBeGreaterThan(29.5);
    expect(peakSpeed).toBeLessThanOrEqual(30.7);

    // Asymmetric approach: 50% time fraction covers >50% distance because of step-down braking
    const mid = evaluateMotionCurve(curve, 0.5, curve.totalTimeSec);
    expect(mid.progress).toBeGreaterThan(0.5);
    expect(mid.speedMps).toBeGreaterThan(25);
  });

  it("caps curved segments via 3-point Menger curvature (a_lat = 1.0 m/s^2) and BAYF->CAST grade cap", () => {
    // Uncapped pair with R = 120 m curve -> sqrt(1.0 * 120) ~= 10.95 m/s (~24.5 mph)
    const curved = solveAtoMotionCurve(circularArcPoints(120, Math.PI * 0.75), "FTVL", "COLS");
    const peakCurved = Math.max(...curved.speedsMps);
    expect(peakCurved).toBeGreaterThan(9.5);
    expect(peakCurved).toBeLessThan(12.5);

    // Oakland Wye imposed 18-code (7.2 m/s) cap holds mid-Wye speed below pure geometry
    const wye = solveAtoMotionCurve(straightPoints(2923), "WOAK", "LAKE");
    const midWyeSpeed = evaluateMotionCurve(wye, 0.65, wye.totalTimeSec).speedMps;
    expect(midWyeSpeed).toBeLessThanOrEqual(7.3);
    expect(wye.totalTimeSec).toBeGreaterThan(260);

    // BAYF->CAST static grade/interlocking cap ~48 mph (21.5 m/s) even on straight geometry
    const bayfCast = solveAtoMotionCurve(straightPoints(4800), "BAYF", "CAST");
    const peakBayfCast = Math.max(...bayfCast.speedsMps);
    expect(peakBayfCast).toBeLessThanOrEqual(21.6);
    expect(peakBayfCast).toBeGreaterThan(19.5);
  });

  it("splits WOAK->12TH by line (Yellow CX 15.4 m/s vs Red C1 7.2 m/s)", () => {
    const geom = straightPoints(2559);
    const yellow = solveAtoMotionCurve(geom, "WOAK", "12TH", "yellow");
    const red = solveAtoMotionCurve(geom, "WOAK", "12TH", "red");

    expect(Math.max(...yellow.speedsMps)).toBeLessThanOrEqual(15.5);
    expect(Math.max(...yellow.speedsMps)).toBeGreaterThan(13.5);
    // Red hits C1 18-code (7.2 m/s) curve in the second half and takes materially longer
    expect(red.totalTimeSec - yellow.totalTimeSec).toBeGreaterThan(40);
    const lateRed = evaluateMotionCurve(red, 0.75, red.totalTimeSec);
    expect(lateRed.speedMps).toBeLessThanOrEqual(7.3);
  });

  it("applies partial SFO Wye exit cap on SFIA->SBRN and 7.2 m/s Millbrae stub approach", () => {
    const sfiaSbrn = solveAtoMotionCurve(straightPoints(3540), "SFIA", "SBRN");
    const early = evaluateMotionCurve(sfiaSbrn, 0.2, sfiaSbrn.totalTimeSec);
    expect(early.speedMps).toBeLessThanOrEqual(15.5);
    // North half opens up above the old 16.1 m/s blanket cap toward PL2 30.6 m/s
    expect(Math.max(...sfiaSbrn.speedsMps)).toBeGreaterThan(25);

    const sbrnMlbr = solveAtoMotionCurve(straightPoints(4954), "SBRN", "MLBR");
    const sfiaMlbr = solveAtoMotionCurve(straightPoints(2667), "SFIA", "MLBR");
    // Final 350 m Millbrae stub approach caps at 7.2 m/s (~16 mph)
    expect(evaluateMotionCurve(sbrnMlbr, 0.9, sbrnMlbr.totalTimeSec).speedMps).toBeLessThanOrEqual(7.3);
    expect(evaluateMotionCurve(sfiaMlbr, 0.9, sfiaMlbr.totalTimeSec).speedMps).toBeLessThanOrEqual(7.3);
  });

  it("models OAC constant 13.4 m/s cable speed (no wayside stepdown) and eBART 33.5 m/s ceiling", () => {
    const oac = solveAtoMotionCurve(straightPoints(5000), "COLS", "OAKL");
    expect(Math.max(...oac.speedsMps)).toBeLessThanOrEqual(13.5);
    expect(Math.max(...oac.speedsMps)).toBeGreaterThan(13.0);
    // Symmetric without asymmetric wayside step-downs
    expect(evaluateMotionCurve(oac, 0.5, oac.totalTimeSec).progress).toBeCloseTo(0.5, 2);

    const ebart = solveAtoMotionCurve(straightPoints(9900), "PCTR", "ANTC");
    expect(Math.max(...ebart.speedsMps)).toBeGreaterThan(31.5);
    expect(Math.max(...ebart.speedsMps)).toBeLessThanOrEqual(33.6);
    expect(evaluateMotionCurve(ebart, 0.5, ebart.totalTimeSec).speedMps).toBeGreaterThan(30.6);
  });
});

describe("formatTrainMicroLocation", () => {
  const names = new Map<string, string>([
    ["EMBR", "Embarcadero"],
    ["WOAK", "West Oakland"],
    ["ROCK", "Rockridge"],
    ["MCAR", "MacArthur"],
  ]);

  it("formats AT_STATION with optional platform code", () => {
    expect(
      formatTrainMicroLocation(
        {
          status: "AT_STATION",
          previousStationId: "EMBR",
          nextStationId: "EMBR",
          nextPlatformCode: "2",
          progress: 0,
          etaNextSec: 0,
        },
        names,
      ),
    ).toBe("At Embarcadero Platform 2");

    expect(
      formatTrainMicroLocation(
        {
          status: "AT_STATION",
          previousStationId: "EMBR",
          nextStationId: "EMBR",
          nextPlatformCode: "",
          progress: 0,
          etaNextSec: 0,
        },
        names,
      ),
    ).toBe("At Embarcadero");
  });

  it("formats Transbay Tube mid-crossing, approaching, and mid-segment copy", () => {
    expect(
      formatTrainMicroLocation(
        {
          status: "IN_TRANSIT",
          previousStationId: "EMBR",
          nextStationId: "WOAK",
          nextPlatformCode: "2",
          progress: 0.5,
          etaNextSec: 200,
        },
        names,
      ),
    ).toBe("In Transbay Tube");

    expect(
      formatTrainMicroLocation(
        {
          status: "IN_TRANSIT",
          previousStationId: "WOAK",
          nextStationId: "EMBR",
          nextPlatformCode: "1",
          progress: 0.88,
          etaNextSec: 50,
        },
        names,
      ),
    ).toBe("In Transbay Tube");

    expect(
      formatTrainMicroLocation(
        {
          status: "IN_TRANSIT",
          previousStationId: "EMBR",
          nextStationId: "WOAK",
          nextPlatformCode: "2",
          progress: 0.08,
          etaNextSec: 380,
        },
        names,
      ),
    ).toBe("Between Embarcadero and West Oakland");

    expect(
      formatTrainMicroLocation(
        {
          status: "IN_TRANSIT",
          previousStationId: "ROCK",
          nextStationId: "MCAR",
          nextPlatformCode: "4",
          progress: 0.8,
          etaNextSec: 60,
        },
        names,
      ),
    ).toBe("Approaching MacArthur");

    expect(
      formatTrainMicroLocation(
        {
          status: "IN_TRANSIT",
          previousStationId: "ROCK",
          nextStationId: "MCAR",
          nextPlatformCode: "4",
          progress: 0.55,
          etaNextSec: 40,
        },
        names,
      ),
    ).toBe("Approaching MacArthur");

    expect(
      formatTrainMicroLocation(
        {
          status: "IN_TRANSIT",
          previousStationId: "ROCK",
          nextStationId: "MCAR",
          nextPlatformCode: "4",
          progress: 0.45,
          etaNextSec: 120,
        },
        names,
      ),
    ).toBe("Between Rockridge and MacArthur");
  });
});
