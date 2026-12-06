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
    // R = 120 m curve -> sqrt(1.0 * 120) ~= 10.95 m/s (~24.5 mph)
    const curved = solveAtoMotionCurve(circularArcPoints(120, Math.PI * 0.75), "LAKE", "12TH");
    const peakCurved = Math.max(...curved.speedsMps);
    expect(peakCurved).toBeLessThan(12.5);

    // BAYF->CAST static grade/interlocking cap ~48 mph (21.5 m/s) even on straight geometry
    const bayfCast = solveAtoMotionCurve(straightPoints(4800), "BAYF", "CAST");
    const peakBayfCast = Math.max(...bayfCast.speedsMps);
    expect(peakBayfCast).toBeLessThanOrEqual(21.6);
    expect(peakBayfCast).toBeGreaterThan(19.5);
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
