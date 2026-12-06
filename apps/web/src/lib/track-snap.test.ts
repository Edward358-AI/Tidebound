import { describe, expect, it } from "vitest";

import {
  CORRECTION_BLEND_MS,
  evalTrainDeadReckoning,
  evaluateTrainDeadReckoning,
  extrapolateTrainAlongTrack,
  extrapolationDtSec,
  getStitchedTracks,
  MAX_EXTRAPOLATION_SEC,
  prepareTrainCorrection,
  projectOntoTrack,
  snapTrainToTrack,
  type StitchedTrack,
} from "./track-snap";

describe("track-snap", () => {
  it("stitches every rail line in MAP_LINES into one continuous track chain", () => {
    const tracks = getStitchedTracks();
    for (const lineId of ["red", "yellow", "blue", "green", "orange", "grey"]) {
      const track = tracks.get(lineId);
      expect(track, lineId).toBeDefined();
      expect(track!.coords.length).toBeGreaterThan(10);
      expect(track!.alongM[track!.alongM.length - 1]!).toBeGreaterThan(3_000);
    }
  });

  it("snaps a slightly off-corridor point onto the rendered track and leaves far points alone", () => {
    const tracks = getStitchedTracks();
    const yellowTrack = tracks.get("yellow")!;

    // Raw 001A_shp point on the Oakland Wye curve where MAP_LINES differs by ~29m
    const offTrack = { lineId: "yellow", lat: 37.800839, lng: -122.2733 };
    const beforeProj = projectOntoTrack(yellowTrack, offTrack.lat, offTrack.lng)!;
    expect(beforeProj.perpDistM).toBeGreaterThan(10);
    expect(beforeProj.perpDistM).toBeLessThan(60);

    const snapped = snapTrainToTrack(offTrack);
    const afterProj = projectOntoTrack(yellowTrack, snapped.lat, snapped.lng)!;
    expect(afterProj.perpDistM).toBeLessThan(0.5);

    // Points > 150m away or for unknown lines stay untouched
    const farPoint = { lineId: "yellow", lat: 37.805, lng: -122.273 };
    expect(snapTrainToTrack(farPoint)).toEqual(farPoint);

    const unknownLine = { lineId: "purple", lat: offTrack.lat, lng: offTrack.lng };
    expect(snapTrainToTrack(unknownLine)).toEqual(unknownLine);
  });

  it("blends along the Oakland Wye curve rather than cutting across the chord", () => {
    const tracks = getStitchedTracks();
    const yellowTrack = tracks.get("yellow")!;
    const baseMs = 500_000;

    // 12TH entrance (~37.8031, -122.2719) -> curved 7th St leg (~37.7990, -122.2791)
    const prev = snapTrainToTrack({
      lineId: "yellow",
      lat: 37.8031,
      lng: -122.2719,
      bearingDeg: 210,
    });
    const next = snapTrainToTrack({
      lineId: "yellow",
      lat: 37.799,
      lng: -122.2791,
      bearingDeg: 295,
      status: "IN_TRANSIT" as const,
      speedMps: 0,
      computedAtMs: baseMs,
    });

    const prepared = prepareTrainCorrection(prev, next, baseMs, 2_000, undefined, tracks);
    expect(prepared.snapped).toBe(false);
    // At ~30% remaining blend (t ~ 0.45 -> remainingFrac ~ 0.30) or mid-blend, position stays on curve
    const mid = evalTrainDeadReckoning(
      prepared,
      baseMs,
      CORRECTION_BLEND_MS * 0.3,
      CORRECTION_BLEND_MS,
      tracks,
    ).train;
    const midProj = projectOntoTrack(yellowTrack, mid.lat, mid.lng)!;
    expect(midProj.perpDistM).toBeLessThan(0.5);

    // A straight-line chord midpoint sits around lat ~37.80105; the curve bows south below 37.7992.
    const straightMidLat = (prev.lat + next.lat) / 2;
    expect(mid.lat).toBeLessThan(straightMidLat - 0.001);
  });

  it("falls back to linear blending when track distance vastly exceeds straight distance", () => {
    // Synthetic U-turn loop where two nearby points on opposite arms are far apart along the chain.
    const uTurnTrack: StitchedTrack = {
      coords: [
        [-122.4, 37.7],
        [-122.4, 37.71],
        [-122.3999, 37.71],
        [-122.3999, 37.7],
      ],
      alongM: [0, 1113.2, 1122.0, 2235.2],
      segBearings: [0, 90, 180],
    };
    const tracks = new Map<string, StitchedTrack>([["yellow", uTurnTrack]]);
    const baseMs = 500_000;

    const prev = { lineId: "yellow", lat: 37.7005, lng: -122.4, bearingDeg: 0 };
    const next = {
      lineId: "yellow",
      lat: 37.7005,
      lng: -122.3999,
      bearingDeg: 180,
      status: "IN_TRANSIT" as const,
      speedMps: 0,
      computedAtMs: baseMs,
    };
    const prepared = prepareTrainCorrection(prev, next, baseMs, 2_000, undefined, tracks);
    const mid = evalTrainDeadReckoning(
      prepared,
      baseMs,
      CORRECTION_BLEND_MS * 0.5,
      CORRECTION_BLEND_MS,
      tracks,
    ).train;

    // Should stay near lat 37.7005 instead of jumping to the apex at 37.71
    expect(mid.lat).toBeCloseTo(37.7005, 4);
  });

  it("never flips bearing 180 deg backwards when a train's target position regresses along the track", () => {
    const tracks = getStitchedTracks();
    const orangeTrack = tracks.get("orange")!;
    const baseMs = 500_000;
    // Between Hayward (37.6697, -122.087) and Bay Fair (37.697, -122.1265), Richmond-bound travels ~317 deg NW.
    const fwdBearing = 317;
    const prev = snapTrainToTrack(
      { lineId: "orange", lat: 37.686, lng: -122.11, bearingDeg: fwdBearing },
      tracks,
    );
    const prevProj = projectOntoTrack(orangeTrack, prev.lat, prev.lng)!;

    // Tiny 10m backward slip (e.g. GTFS-RT ETA revision)
    const tinyBack = snapTrainToTrack(
      {
        lineId: "orange",
        lat: prev.lat - 0.00007,
        lng: prev.lng + 0.00007,
        bearingDeg: fwdBearing,
        status: "IN_TRANSIT" as const,
        speedMps: 0,
        computedAtMs: baseMs,
      },
      tracks,
    );
    const tinyPrepared = prepareTrainCorrection(prev, tinyBack, baseMs, 2_000, undefined, tracks);
    for (const frac of [0, 0.5, 1]) {
      const frame = evalTrainDeadReckoning(
        tinyPrepared,
        baseMs,
        CORRECTION_BLEND_MS * frac,
        CORRECTION_BLEND_MS,
        tracks,
      ).train;
      const diff = Math.abs((((frame.bearingDeg - fwdBearing) % 360) + 540) % 360 - 180);
      expect(diff, `frac=${frac}`).toBeLessThan(30);
    }
    expect(
      evalTrainDeadReckoning(tinyPrepared, baseMs, CORRECTION_BLEND_MS, CORRECTION_BLEND_MS, tracks)
        .train.bearingDeg,
    ).toBe(fwdBearing);

    // Larger 300m backward jump (e.g. falling back from socket/detail to an older poll snapshot)
    const staleNext = snapTrainToTrack(
      {
        lineId: "orange",
        lat: 37.6838,
        lng: -122.1072,
        bearingDeg: fwdBearing,
        status: "IN_TRANSIT" as const,
        speedMps: 0,
        computedAtMs: baseMs,
      },
      tracks,
    );
    const nextProj = projectOntoTrack(orangeTrack, staleNext.lat, staleNext.lng)!;
    expect(nextProj.alongM).not.toBe(prevProj.alongM);

    const regressed = prepareTrainCorrection(prev, staleNext, baseMs, 2_000, undefined, tracks);
    expect(regressed.snapped).toBe(true);
    const mid = evalTrainDeadReckoning(
      regressed,
      baseMs,
      CORRECTION_BLEND_MS * 0.5,
      CORRECTION_BLEND_MS,
      tracks,
    ).train;
    const midDiff = Math.abs((((mid.bearingDeg - fwdBearing) % 360) + 540) % 360 - 180);
    expect(midDiff).toBeLessThan(30);
    // Should snap cleanly to staleNext rather than sliding backwards in reverse for 1.5s
    expect(mid.lat).toBeCloseTo(staleNext.lat, 5);
    expect(mid.lng).toBeCloseTo(staleNext.lng, 5);
  });

  it("keeps southbound bearing when moving normally in the negative alongM track direction", () => {
    const northTrack: StitchedTrack = {
      coords: [
        [-122.1, 37.65],
        [-122.1, 37.75],
      ],
      alongM: [0, 11_132],
      segBearings: [0],
    };
    const tracks = new Map<string, StitchedTrack>([["orange", northTrack]]);
    const baseMs = 500_000;

    const prev = { lineId: "orange", lat: 37.7, lng: -122.1, bearingDeg: 180 };
    const next = {
      lineId: "orange",
      lat: 37.698,
      lng: -122.1,
      bearingDeg: 180,
      status: "IN_TRANSIT" as const,
      speedMps: 0,
      computedAtMs: baseMs,
    };
    const prepared = prepareTrainCorrection(prev, next, baseMs, 2_000, undefined, tracks);
    const mid = evalTrainDeadReckoning(
      prepared,
      baseMs,
      CORRECTION_BLEND_MS * 0.5,
      CORRECTION_BLEND_MS,
      tracks,
    ).train;

    expect(mid.lat).toBeCloseTo(37.6985, 4);
    expect(mid.bearingDeg).toBe(180);
  });

  describe("forward dead-reckoning and 1.5 s correction blend", () => {
    const northTrack: StitchedTrack = {
      coords: [
        [-122.1, 37.65],
        [-122.1, 37.75],
      ],
      alongM: [0, 11_132],
      segBearings: [0],
    };
    const tracks = new Map<string, StitchedTrack>([["orange", northTrack]]);
    const stationCoords = new Map<string, readonly [number, number]>([
      ["STN_A", [-122.1, 37.67]],
      ["STN_B", [-122.1, 37.7]],
    ]);

    it("computes clamped extrapolation dt and zeroes AT_STATION or held >= 240s trains", () => {
      expect(extrapolationDtSec(10_000, undefined, "IN_TRANSIT")).toBe(0);
      expect(extrapolationDtSec(9_000, 10_000, "IN_TRANSIT")).toBe(0);
      expect(extrapolationDtSec(15_000, 10_000, "IN_TRANSIT")).toBe(5);
      expect(extrapolationDtSec(30_000, 10_000, "IN_TRANSIT")).toBe(MAX_EXTRAPOLATION_SEC);
      expect(extrapolationDtSec(15_000, 10_000, "AT_STATION")).toBe(0);
      expect(extrapolationDtSec(15_000, 10_000, "IN_TRANSIT", 240)).toBe(0);
    });

    it("keeps isMoving true when computedAtMs >= nowMs unless already at nextStationId or end of track", () => {
      const baseMs = 1_000_000;
      const movingSkewed = {
        lineId: "orange",
        lat: 37.68,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 25,
        computedAtMs: baseMs + 100,
      };
      const res = evaluateTrainDeadReckoning(movingSkewed, baseMs, tracks, stationCoords);
      expect(res.isMoving).toBe(true);
      expect(res.train.lat).toBeCloseTo(37.68, 6);

      const atNext = { ...movingSkewed, lat: 37.7, computedAtMs: baseMs };
      expect(evaluateTrainDeadReckoning(atNext, baseMs, tracks, stationCoords).isMoving).toBe(
        false,
      );
    });

    it("extrapolates forward along StitchedTrack signed by direction and clamps at nextStationId", () => {
      const baseMs = 1_000_000;
      // Moving northbound (+alongM) at 25 m/s toward STN_B (lat 37.7)
      const nb = {
        lineId: "orange",
        lat: 37.68,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 25,
        computedAtMs: baseMs,
      };
      const after4s = extrapolateTrainAlongTrack(nb, baseMs + 4_000, tracks, stationCoords);
      const proj0 = projectOntoTrack(northTrack, nb.lat, nb.lng)!;
      const proj4 = projectOntoTrack(northTrack, after4s.lat, after4s.lng)!;
      expect(proj4.alongM - proj0.alongM).toBeCloseTo(100, 1);
      expect(after4s.bearingDeg).toBe(0);

      // Moving southbound (-alongM) at 25 m/s toward STN_A (lat 37.67)
      const sb = {
        lineId: "orange",
        lat: 37.672,
        lng: -122.1,
        bearingDeg: 180,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_A",
        speedMps: 30,
        computedAtMs: baseMs,
      };
      // 10s * 30 m/s = 300 m south, which exceeds distance to STN_A (~222.6 m) -> clamped at STN_A!
      const sbClamped = extrapolateTrainAlongTrack(sb, baseMs + 10_000, tracks, stationCoords);
      expect(sbClamped.lat).toBeCloseTo(37.67, 5);
      expect(sbClamped.bearingDeg).toBe(180);

      // AT_STATION or held >= 240s stays stationary
      const atStn = extrapolateTrainAlongTrack(
        { ...nb, status: "AT_STATION" },
        baseMs + 5_000,
        tracks,
        stationCoords,
      );
      expect(atStn.lat).toBeCloseTo(nb.lat, 6);

      const held = extrapolateTrainAlongTrack(
        { ...nb, heldSec: 240 },
        baseMs + 5_000,
        tracks,
        stationCoords,
      );
      expect(held.lat).toBeCloseTo(nb.lat, 6);
    });

    it("blends correction residual smoothly over 1500ms while advancing forward", () => {
      const baseMs = 2_000_000;
      const prev = {
        lineId: "orange",
        lat: 37.68,
        lng: -122.1,
        bearingDeg: 0,
      };
      const next = {
        lineId: "orange",
        lat: 37.681,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 20,
        computedAtMs: baseMs,
      };
      const prepared = prepareTrainCorrection(prev, next, baseMs, 2_000, undefined, tracks, stationCoords);
      expect(prepared.snapped).toBe(false);
      expect(prepared.residualAlongM).toBeLessThan(0);

      // At blend t=0 (frame 0), position starts at prev
      const at0 = evalTrainDeadReckoning(prepared, baseMs, 0, CORRECTION_BLEND_MS, tracks, stationCoords);
      expect(at0.train.lat).toBeCloseTo(prev.lat, 5);

      // At t=CORRECTION_BLEND_MS (1500ms), residual is fully decayed and train is at extrapolated next (+30m)
      const atEnd = evalTrainDeadReckoning(
        prepared,
        baseMs + CORRECTION_BLEND_MS,
        CORRECTION_BLEND_MS,
        CORRECTION_BLEND_MS,
        tracks,
        stationCoords,
      );
      const expectedTarget = extrapolateTrainAlongTrack(
        next,
        baseMs + CORRECTION_BLEND_MS,
        tracks,
        stationCoords,
      );
      expect(atEnd.train.lat).toBeCloseTo(expectedTarget.lat, 5);
    });

    it("snaps immediately on >2000m residual, terminus reversal, or forceSnap", () => {
      const baseMs = 3_000_000;
      const prev = { lineId: "orange", lat: 37.66, lng: -122.1, bearingDeg: 0 };
      const farNext = {
        lineId: "orange",
        lat: 37.7,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 20,
        computedAtMs: baseMs,
      };
      expect(
        prepareTrainCorrection(prev, farNext, baseMs, 2_000, undefined, tracks, stationCoords).snapped,
      ).toBe(true);

      const reversedNext = {
        lineId: "orange",
        lat: 37.661,
        lng: -122.1,
        bearingDeg: 180,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_A",
        speedMps: 20,
        computedAtMs: baseMs,
      };
      expect(
        prepareTrainCorrection(prev, reversedNext, baseMs, 2_000, undefined, tracks, stationCoords)
          .snapped,
      ).toBe(true);

      const closeNext = {
        lineId: "orange",
        lat: 37.661,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 20,
        computedAtMs: baseMs,
      };
      expect(
        prepareTrainCorrection(
          prev,
          closeNext,
          baseMs,
          2_000,
          { forceSnap: true },
          tracks,
          stationCoords,
        ).snapped,
      ).toBe(true);
    });

    it("caps correction blend catch-up speed by extending duration and snapping jumps above 350m", async () => {
      const mod = await import("./track-snap");
      const baseMs = 4_000_000;
      // 111 m jump: adaptive blendDurationMs > 1500 ms (up to MAX_CORRECTION_BLEND_MS) so it doesn't rocket
      const prev111 = { lineId: "orange", lat: 37.68, lng: -122.1, bearingDeg: 0 };
      const next111 = {
        lineId: "orange",
        lat: 37.681,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 20,
        computedAtMs: baseMs,
      };
      const prep = prepareTrainCorrection(
        prev111,
        next111,
        baseMs,
        mod.MAX_BLEND_DISTANCE_METERS,
        undefined,
        tracks,
        stationCoords,
      );
      expect(prep.snapped).toBe(false);
      expect(prep.blendDurationMs).toBeGreaterThan(CORRECTION_BLEND_MS);
      expect(prep.blendDurationMs).toBeLessThanOrEqual(mod.MAX_CORRECTION_BLEND_MS);

      // Omitting blendDurationMs uses adaptive duration (still blending at 1500ms, done at blendDurationMs)
      const at1500 = evalTrainDeadReckoning(prep, baseMs + 1_500, 1_500, undefined, tracks, stationCoords);
      const targetAt1500 = extrapolateTrainAlongTrack(next111, baseMs + 1_500, tracks, stationCoords);
      expect(at1500.train.lat).toBeLessThan(targetAt1500.lat - 0.0001);

      // > 350m jump (e.g. 445m late station clear) snaps immediately under MAX_BLEND_DISTANCE_METERS
      const next445 = { ...next111, lat: 37.684 };
      expect(
        prepareTrainCorrection(
          prev111,
          next445,
          baseMs,
          mod.MAX_BLEND_DISTANCE_METERS,
          undefined,
          tracks,
          stationCoords,
        ).snapped,
      ).toBe(true);
    });

    it("absorbs dead-reckoning overshoots monotonically without backtracking and still snaps large/stationary reversals", async () => {
      const mod = await import("./track-snap");
      const baseMs = 5_000_000;
      const M_PER_DEG = 111_320;

      // 1. 26m overshoot at 14.9 m/s: holds monotonically until target catches up, then converges
      const next26 = {
        lineId: "orange",
        lat: 37.68,
        lng: -122.1,
        bearingDeg: 0,
        status: "IN_TRANSIT" as const,
        nextStationId: "STN_B",
        speedMps: 14.9,
        computedAtMs: baseMs,
      };
      const prev26 = {
        lineId: "orange",
        lat: next26.lat + 26 / M_PER_DEG,
        lng: -122.1,
        bearingDeg: 0,
      };
      const prev26Proj = projectOntoTrack(northTrack, prev26.lat, prev26.lng)!;
      const prep26 = prepareTrainCorrection(
        prev26,
        next26,
        baseMs,
        mod.MAX_BLEND_DISTANCE_METERS,
        undefined,
        tracks,
        stationCoords,
      );
      expect(prep26.snapped).toBe(false);

      let lastAlong = prev26Proj.alongM;
      for (const ms of [0, 250, 500, 1_000, 2_000, 3_500, 5_000]) {
        const res = evalTrainDeadReckoning(prep26, baseMs + ms, ms, undefined, tracks, stationCoords);
        const curAlong = projectOntoTrack(northTrack, res.train.lat, res.train.lng)!.alongM;
        expect(curAlong, `ms=${ms}`).toBeGreaterThanOrEqual(lastAlong - 1e-6);
        lastAlong = curAlong;
      }
      const targetAt5s = evaluateTrainDeadReckoning(next26, baseMs + 5_000, tracks, stationCoords);
      expect(lastAlong).toBeCloseTo(targetAt5s.alongM, 1);

      // 2. 37m overshoot on slow approach (3.2 m/s): holds without backward step until overtaken
      const next37 = {
        ...next26,
        lat: 37.699,
        speedMps: 3.2,
      };
      const prev37 = {
        lineId: "orange",
        lat: next37.lat + 37 / M_PER_DEG,
        lng: -122.1,
        bearingDeg: 0,
      };
      const prev37Proj = projectOntoTrack(northTrack, prev37.lat, prev37.lng)!;
      const prep37 = prepareTrainCorrection(
        prev37,
        next37,
        baseMs,
        mod.MAX_BLEND_DISTANCE_METERS,
        undefined,
        tracks,
        stationCoords,
      );
      expect(prep37.snapped).toBe(false);

      let lastSlowAlong = prev37Proj.alongM;
      for (const ms of [0, 2_000, 6_000, 12_000, 13_000]) {
        const res = evalTrainDeadReckoning(prep37, baseMs + ms, ms, undefined, tracks, stationCoords);
        const curAlong = projectOntoTrack(northTrack, res.train.lat, res.train.lng)!.alongM;
        expect(curAlong, `slow ms=${ms}`).toBeGreaterThanOrEqual(lastSlowAlong - 1e-6);
        lastSlowAlong = curAlong;
      }

      // 3. Large backward anomaly (> MAX_OVERSHOOT_HOLD_M) or AT_STATION (!isMoving) >= 20m still snaps
      const prev200 = {
        lineId: "orange",
        lat: next26.lat + 200 / M_PER_DEG,
        lng: -122.1,
        bearingDeg: 0,
      };
      expect(
        prepareTrainCorrection(
          prev200,
          next26,
          baseMs,
          mod.MAX_BLEND_DISTANCE_METERS,
          undefined,
          tracks,
          stationCoords,
        ).snapped,
      ).toBe(true);

      const prev30 = {
        lineId: "orange",
        lat: next26.lat + 30 / M_PER_DEG,
        lng: -122.1,
        bearingDeg: 0,
      };
      expect(
        prepareTrainCorrection(
          prev30,
          { ...next26, status: "AT_STATION" },
          baseMs,
          mod.MAX_BLEND_DISTANCE_METERS,
          undefined,
          tracks,
          stationCoords,
        ).snapped,
      ).toBe(true);
    });
  });
});
