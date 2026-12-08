import type { StationId } from "@tidebound/bart-data";
import { describe, expect, it } from "vitest";

import { createActiveTripSession, markActiveTripArrived, markActiveTripBoarded } from "./active-trip";
import { calculateFare } from "./fares";
import { getTransitIndex } from "./index-data";
import { planTrip, type TripLeg } from "./planner";
import {
  buildRideLogLeg,
  buildSoloRideReceipt,
  buildSyncRideReceipt,
  computeLegDistanceMeters,
  computeLogbookStats,
  extractIntermediateStationIds,
  ON_TIME_TOLERANCE_SEC,
  type RideLogEntry,
} from "./ride-log";
import { planSync } from "./sync";
import { findActiveServiceDate, getRealBartStaticData } from "./test-fixtures";
import { EMPTY_OVERLAY, type BartStaticData } from "./types";

describe("ride-log: shape distance, receipts, and logbook stats", () => {
  const staticData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(staticData);
  const morningSec = 8 * 3600 + 30 * 60;

  it("computes realistic geodesic track mileage for Yellow corridor (PITT->SFO ~50 mi, ANTC->SFO ~60.5 mi, not raw shape_dist_traveled)", () => {
    const antcTrips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ANTC",
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    });
    expect(antcTrips.length).toBeGreaterThan(0);
    const antcLeg = antcTrips[0]!.legs[0]!;
    const antcMiles = computeLegDistanceMeters(staticData, antcLeg) / 1609.344;
    // Antioch -> SFO via Yellow line (incl. 10-mi eBART extension) is ~60.5 track miles; raw shape_dist_traveled (~32000) would look like ~19.9 mi.
    expect(antcMiles).toBeGreaterThanOrEqual(55);
    expect(antcMiles).toBeLessThanOrEqual(65);

    const pittTrips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "PITT",
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    });
    expect(pittTrips.length).toBeGreaterThan(0);
    const pittMiles = computeLegDistanceMeters(staticData, pittTrips[0]!.legs[0]!) / 1609.344;
    expect(pittMiles).toBeGreaterThanOrEqual(45);
    expect(pittMiles).toBeLessThanOrEqual(55);
  });

  it("produces smaller, nearly additive distances on consecutive sub-legs of the same trip", () => {
    const trips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ROCK",
      destination: "DALY",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    });
    expect(trips.length).toBeGreaterThan(0);
    const fullLeg = trips[0]!.legs[0]!;
    const midIdx = Math.floor((fullLeg.originStopIndex + fullLeg.destinationStopIndex) / 2);
    expect(midIdx).toBeGreaterThan(fullLeg.originStopIndex);
    expect(midIdx).toBeLessThan(fullLeg.destinationStopIndex);

    const fullM = computeLegDistanceMeters(staticData, fullLeg);
    const firstHalfM = computeLegDistanceMeters(staticData, {
      ...fullLeg,
      destinationStopIndex: midIdx,
    });
    const secondHalfM = computeLegDistanceMeters(staticData, {
      ...fullLeg,
      originStopIndex: midIdx,
    });

    expect(firstHalfM).toBeGreaterThan(0);
    expect(secondHalfM).toBeGreaterThan(0);
    expect(firstHalfM).toBeLessThan(fullM);
    expect(Math.abs(firstHalfM + secondHalfM - fullM)).toBeLessThan(50);
  });

  it("falls back to consecutive platform-coordinate Haversine when shape is missing or snap error > 500m", () => {
    const trips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "EMBR",
      destination: "POWL",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    });
    const leg = trips[0]!.legs[0]!;

    // Clone with empty shapes map to force platform-coordinate Haversine fallback
    const noShapesData: BartStaticData = {
      ...staticData,
      shapes: {},
    };
    const fallbackM = computeLegDistanceMeters(noShapesData, leg);
    const shapeM = computeLegDistanceMeters(staticData, leg);

    expect(fallbackM).toBeGreaterThan(800);
    expect(fallbackM).toBeLessThan(2500);
    // Straight platform-to-platform distance should be close to track distance on Market St
    expect(Math.abs(fallbackM - shapeM)).toBeLessThan(500);

    // Out-of-shape snap (> 500m error) also triggers fallback cleanly
    const index = getTransitIndex(staticData);
    const trip = index.tripById.get(leg.tripId)!;
    const shiftedShapeId = trip.shapeId ?? "shifted";
    const farAwayData: BartStaticData = {
      ...staticData,
      shapes: {
        ...staticData.shapes,
        [shiftedShapeId]: [
          [0, 0, 0],
          [0.01, 0.01, 1000],
        ],
      },
    };
    const farFallbackM = computeLegDistanceMeters(farAwayData, leg);
    expect(farFallbackM).toBe(fallbackM);
  });

  it("extracts intermediate stations strictly between origin and destination in travel order", () => {
    const trips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ROCK",
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    });
    const leg = trips[0]!.legs[0]!;
    const intermediates = extractIntermediateStationIds(staticData, leg);

    expect(intermediates).toEqual(["MCAR", "19TH", "12TH", "WOAK"]);
    expect(intermediates).not.toContain("ROCK");
    expect(intermediates).not.toContain("EMBR");
  });

  it("builds solo ride receipts with gate-to-gate fare, partial early-exit fare, and skips 0-leg sessions", () => {
    const trips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "RICH",
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
      maxResults: 1,
    });
    expect(trips.length).toBeGreaterThan(0);
    const itin = trips[0]!;

    // Unstarted session -> returns null
    const unstarted = createActiveTripSession({
      id: "trip-unstarted",
      itinerary: itin,
      fareCategory: "clipper",
      startedAtMs: 100_000,
    });
    expect(
      buildSoloRideReceipt(staticData, {
        session: unstarted,
        completionKind: "ended-early",
        completedAtMs: 200_000,
      }),
    ).toBeNull();

    // Full completed session
    let session = createActiveTripSession({
      id: "trip-full",
      itinerary: itin,
      fareCategory: "youth",
      startedAtMs: 100_000,
    });
    session = markActiveTripBoarded(session, 110_000);
    // Simulate multi-leg completion if needed
    const legs = itin.legs;
    if (legs.length > 1) {
      session = {
        ...session,
        activeLegIndex: legs.length - 1,
        completedLegs: legs.slice(0, -1).map((l) => buildRideLogLeg(staticData, l)),
        boardedTripId: legs[legs.length - 1]!.tripId,
      };
    }
    session = markActiveTripArrived(staticData, session, 500_000);

    const receipt = buildSoloRideReceipt(staticData, {
      session,
      completionKind: "arrived",
      completedAtMs: 500_000,
    });
    expect(receipt).not.toBeNull();
    expect(receipt!.mode).toBe("solo");
    expect(receipt!.originStationId).toBe("RICH");
    expect(receipt!.destinationStationId).toBe("EMBR");
    expect(receipt!.fareCategory).toBe("youth");
    expect(receipt!.fareCents).toBe(
      calculateFare(staticData.fares, "RICH", "EMBR", "youth").cents,
    );
    expect(receipt!.totalDistanceM).toBeGreaterThan(15_000);
    expect(receipt!.transferCount).toBe(legs.length - 1);

    // Partial ended-early ride on a multi-leg itinerary: fare should reflect actual alighted station
    const transferTrips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "BERY",
      destination: "DUBL",
      serviceDate,
      timeSec: morningSec,
      maxResults: 1,
    });
    const xferItin = transferTrips.find((t) => t.legs.length >= 2);
    expect(xferItin).toBeDefined();
    const leg0 = xferItin!.legs[0]!;
    const partialSession = {
      ...createActiveTripSession({
        id: "trip-partial",
        itinerary: xferItin!,
        fareCategory: "clipper",
        startedAtMs: 100_000,
      }),
      activeLegIndex: 1,
      completedLegs: [buildRideLogLeg(staticData, leg0)],
    };
    const partialReceipt = buildSoloRideReceipt(staticData, {
      session: partialSession,
      completionKind: "ended-early",
      completedAtMs: 300_000,
    });
    expect(partialReceipt).not.toBeNull();
    expect(partialReceipt!.originStationId).toBe(leg0.originStationId);
    expect(partialReceipt!.destinationStationId).toBe(leg0.destinationStationId);
    expect(partialReceipt!.fareCents).toBe(
      calculateFare(
        staticData.fares,
        leg0.originStationId,
        leg0.destinationStationId,
        "clipper",
      ).cents,
    );
  });

  it("builds deterministic, PII-free sync ride receipts and skips stationary 0-leg riders", () => {
    const syncItin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
    });
    expect(syncItin).not.toBeNull();

    const syncSession = {
      code: "ABCD",
      createdAtMs: 1_000_000,
      itinerary: syncItin!,
      riders: [
        { id: "r1", label: "Alice", joinedAtMs: 1_000_000, progress: "ARRIVED" as const },
        { id: "r2", label: "Bob", joinedAtMs: 1_005_000, progress: "LIKELY_ARRIVED" as const },
      ],
    };

    const r1Receipt = buildSyncRideReceipt(staticData, {
      session: syncSession,
      riderId: "r1",
      fareCategory: "clipper",
      completedAtMs: 2_000_000,
    });
    const r1Repeat = buildSyncRideReceipt(staticData, {
      session: syncSession,
      riderId: "r1",
      fareCategory: "clipper",
      completedAtMs: 2_010_000,
    });
    expect(r1Receipt).not.toBeNull();
    expect(r1Receipt!.id).toBe(`sync:ABCD:${serviceDate}:r1`);
    expect(r1Repeat!.id).toBe(r1Receipt!.id);
    expect(r1Receipt!.mode).toBe("sync");
    expect(r1Receipt!.syncRiderCount).toBe(2);
    expect(r1Receipt!.completionKind).toBe("arrived");
    expect(r1Receipt!.originStationId).toBe("ROCK");
    expect(r1Receipt!.destinationStationId).toBe("EMBR");
    expect(r1Receipt!.fareCents).toBe(
      calculateFare(staticData.fares, "ROCK", "EMBR", "clipper").cents,
    );

    // Zero PII: no friend names or other riders' labels stored anywhere on the entry
    const serialized = JSON.stringify({ ...r1Receipt!, id: "" });
    expect(serialized).not.toContain("Alice");
    expect(serialized).not.toContain("Bob");
    expect(serialized).not.toContain("ABCD");

    const r2Receipt = buildSyncRideReceipt(staticData, {
      session: syncSession,
      riderId: "r2",
      completedAtMs: 2_000_000,
    });
    expect(r2Receipt).not.toBeNull();
    expect(r2Receipt!.completionKind).toBe("likely-arrived");

    // Stationary 0-leg rider already at destination (legs.length === 0) -> null
    const stationaryItin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "host", origin: "SFIA" },
        { id: "guest", origin: "ROCK" },
      ],
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
    });
    expect(stationaryItin).not.toBeNull();
    const hostPlan = stationaryItin!.riders.find((r) => r.riderId === "host");
    expect(hostPlan?.legs.length).toBe(0);
    const stationaryReceipt = buildSyncRideReceipt(staticData, {
      session: {
        code: "STAY",
        createdAtMs: 1_000_000,
        itinerary: stationaryItin!,
        riders: [
          { id: "host", joinedAtMs: 1_000_000, progress: "ARRIVED" as const },
          { id: "guest", joinedAtMs: 1_001_000, progress: "ARRIVED" as const },
        ],
      },
      riderId: "host",
      completedAtMs: 2_000_000,
    });
    expect(stationaryReceipt).toBeNull();

    // Same-train rider boarding at meet station with no destination (0-stop leg) -> also returns null
    const zeroStopItin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "host", origin: "EMBR" },
        { id: "guest", origin: "ROCK" },
      ],
      nexusHint: "EMBR",
      serviceDate,
      timeSec: morningSec,
    });
    expect(zeroStopItin).not.toBeNull();
    const zeroStopReceipt = buildSyncRideReceipt(staticData, {
      session: {
        code: "ZERO",
        createdAtMs: 1_000_000,
        itinerary: zeroStopItin!,
        riders: [
          { id: "host", joinedAtMs: 1_000_000, progress: "ARRIVED" as const },
          { id: "guest", joinedAtMs: 1_001_000, progress: "ARRIVED" as const },
        ],
      },
      riderId: "host",
      completedAtMs: 2_000_000,
    });
    expect(zeroStopReceipt).toBeNull();
  });

  it("computes logbook stats with passing-through station rule, dynamic counts, 180s on-time, longestRide, and topCorridor", () => {
    const emptyStats = computeLogbookStats(staticData, []);
    const expectedRailLines = staticData.lines.filter((l) => l.kind === "rail");
    expect(emptyStats.rideCount).toBe(0);
    expect(emptyStats.onTimeRate).toBe(0);
    expect(emptyStats.longestRide).toBeNull();
    expect(emptyStats.topCorridor).toBeNull();
    expect(emptyStats.totalStations).toBe(staticData.stations.length);
    expect(emptyStats.totalRailLines).toBe(expectedRailLines.length);
    expect(emptyStats.lineStats.length).toBe(expectedRailLines.length);

    const tripRockEmbr = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ROCK",
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!;
    const tripAntcSfia = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ANTC",
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!;

    const makeEntry = (
      id: string,
      leg: TripLeg,
      totalDelaySec: number,
      mode: "solo" | "sync" = "solo",
    ): RideLogEntry => {
      const rl = buildRideLogLeg(staticData, leg);
      return {
        id,
        version: 1,
        mode,
        ...(mode === "sync" ? { syncRiderCount: 2 } : {}),
        serviceDate,
        startedAtMs: 1000,
        completedAtMs: 2000,
        originStationId: rl.originStationId,
        destinationStationId: rl.destinationStationId,
        legs: [rl],
        totalDistanceM: rl.distanceM,
        totalDurationSec: rl.actualArrivalSec - rl.actualDepartureSec,
        totalDelaySec,
        transferCount: 0,
        fareCents: calculateFare(
          staticData.fares,
          rl.originStationId,
          rl.destinationStationId,
          "clipper",
        ).cents,
        fareCategory: "clipper",
        completionKind: "arrived",
        source: "web-manual",
      };
    };

    const e1 = makeEntry("r1", tripRockEmbr.legs[0]!, ON_TIME_TOLERANCE_SEC); // 180s -> on time
    const e2 = makeEntry("r2", tripRockEmbr.legs[0]!, ON_TIME_TOLERANCE_SEC + 1, "sync"); // 181s -> late
    const e3 = makeEntry("r3", tripAntcSfia.legs[0]!, 0); // longest

    const stats = computeLogbookStats(staticData, [e1, e2, e3]);
    expect(stats.rideCount).toBe(3);
    expect(stats.onTimeCount).toBe(2);
    expect(stats.onTimeRate).toBeCloseTo(2 / 3, 5);
    expect(stats.longestRide?.id).toBe("r3");
    expect(stats.topCorridor).toEqual({
      originStationId: "ROCK",
      destinationStationId: "EMBR",
      count: 2,
    });
    expect(stats.totalDistanceM).toBe(e1.totalDistanceM + e2.totalDistanceM + e3.totalDistanceM);
    expect(stats.totalFareCents).toBe(e1.fareCents + e2.fareCents + e3.fareCents);

    // Passing-through rule: intermediate stations of ROCK->EMBR are in visitedStationIds but not stoppedStationIds
    const rockStats = computeLogbookStats(staticData, [e1]);
    expect(rockStats.stoppedStationIds).toEqual(expect.arrayContaining(["ROCK", "EMBR"]));
    expect(rockStats.stoppedCount).toBe(2);
    expect(rockStats.visitedStationIds).toEqual(
      expect.arrayContaining(["ROCK", "MCAR", "19TH", "12TH", "WOAK", "EMBR"] as StationId[]),
    );
    expect(rockStats.visitedCount).toBe(6);

    // Rail line completion
    expect(stats.riddenLineIds).toContain(tripRockEmbr.legs[0]!.lineId);
    const yellowLine = stats.lineStats.find((l) => l.lineId === tripRockEmbr.legs[0]!.lineId);
    expect(yellowLine?.ridden).toBe(true);
    expect(yellowLine?.distanceM).toBe(stats.totalDistanceM);
    expect(yellowLine?.visitedStationCount).toBeGreaterThan(6);
  });
});
