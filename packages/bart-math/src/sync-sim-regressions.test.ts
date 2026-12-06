import { describe, expect, it } from "vitest";

import { getActiveResolvedTrips, getTransitIndex, resolveTripSchedule } from "./index-data";
import { planTrip } from "./planner";
import { planSync, replanSync } from "./sync";
import {
  ARRIVAL_LEAD_SEC,
  BOARDING_LEAD_SEC,
  buildLockedTripsForRiders,
  deriveMissedStopRecovery,
  deriveRiderLiveTrainStatus,
  evaluateRiderProgressTick,
  URGENT_AUTO_MISS_GRACE_MS,
} from "./sync-progress";
import { reResolveLeg } from "./sync-replan";
import { buildLockedAnchorLeg, hasBacktrackLoop } from "./sync-scoring";
import { type SyncBreakReason } from "./sync-types";
import { findActiveServiceDate, getRealBartStaticData } from "./test-fixtures";
import { EMPTY_OVERLAY, type RealtimeOverlay } from "./types";

describe("Train Sync simulation regressions — Batch 1 (bart-math)", () => {
  const staticData = getRealBartStaticData();
  const index = getTransitIndex(staticData);
  const serviceDate = findActiveServiceDate(staticData);
  const morningSec = 8 * 3600 + 30 * 60;

  // E-6: Destination boomerang loop on final approach
  it("E-6: keeps locked riders on destination arrival without planning an overshoot boomerang loop", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: morningSec,
    });
    expect(itin).not.toBeNull();
    const leg = itin!.riders[0]!.legs[0]!;
    const trip = index.tripById.get(leg.tripId)!;
    const rt = resolveTripSchedule(trip, index, EMPTY_OVERLAY, serviceDate);
    const destStop = rt.stops.find((s) => !s.skipped && s.stationId === "ASHB")!;
    // Ensure ASHB is not the final terminal of this trip so an overshoot train exists
    expect(destStop.stopIndex).toBeLessThan(rt.stops.length - 1);

    // Locked stop index has already advanced to ASHB (next stop = destination)
    const atApproach = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "r1",
          origin: "MCAR",
          lockedTrip: { tripId: leg.tripId, currentStopIndex: destStop.stopIndex },
        },
        {
          id: "r2",
          origin: "12TH",
          lockedTrip: { tripId: leg.tripId, currentStopIndex: destStop.stopIndex },
        },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: destStop.arrivalSec - 60,
    });
    expect(atApproach).not.toBeNull();
    for (const rp of atApproach!.riders) {
      for (const l of rp.legs) {
        expect(l.tripId).toBe(leg.tripId);
      }
      if (rp.legs.length > 0) {
        expect(rp.legs[rp.legs.length - 1]!.destinationStationId).toBe("ASHB");
      }
    }

    // replanSync with checkRival: true while final legs are locked to destination must not flip to a boomerang
    const lockedItin = {
      ...itin!,
      request: {
        ...itin!.request,
        riders: itin!.request.riders.map((r) => ({
          ...r,
          lockedTrip: { tripId: leg.tripId, currentStopIndex: destStop.stopIndex },
        })),
      },
    };
    const replanned = replanSync(staticData, EMPTY_OVERLAY, lockedItin, {
      nowSec: destStop.arrivalSec - 60,
      checkRival: true,
    });
    expect(replanned.status).toBe("SYNC_OK");
  });

  // F-7: Catch next (skippedTripId / excludedTripIds) must survive delays on the skipped train
  it("F-7: excludes skippedTripId even when delayed past earliestDepartureSec, and does not clear on BOARDING_PROMPT", () => {
    const initial = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "DBRK",
      serviceDate,
      timeSec: morningSec,
    });
    expect(initial).not.toBeNull();
    const skippedLeg = initial!.riders[0]!.legs[0]!;
    const floorSec = skippedLeg.departureSec + 1;

    // Delay the skipped trip by +180s so it now departs AFTER floorSec
    const delayedOverlay: RealtimeOverlay = {
      updatedAtMs: 1_000,
      trips: {
        [skippedLeg.tripId]: {
          tripId: skippedLeg.tripId,
          serviceDate,
          delaySec: 180,
        },
      },
    };

    const lockedInputs = buildLockedTripsForRiders(
      staticData,
      delayedOverlay,
      [
        {
          id: "r1",
          origin: "MCAR",
          earliestDepartureSec: floorSec,
          skippedTripId: skippedLeg.tripId,
          progress: "WAITING",
          boardedTripId: null,
        },
        {
          id: "r2",
          origin: "12TH",
          progress: "WAITING",
          boardedTripId: null,
        },
      ],
      { serviceDate, timeSec: morningSec },
    );

    const nextPlan = planSync(staticData, delayedOverlay, {
      riders: lockedInputs,
      destination: "DBRK",
      serviceDate,
      timeSec: morningSec,
    });
    expect(nextPlan).not.toBeNull();
    const nextLeg = nextPlan!.riders[0]!.legs[0]!;
    expect(nextLeg.tripId).not.toBe(skippedLeg.tripId);

    // Entering BOARDING_PROMPT for nextLeg while delayed skippedLeg hasn't departed yet must preserve skippedTripId
    const tickRes = evaluateRiderProgressTick(
      staticData,
      delayedOverlay,
      nextPlan!,
      {
        id: "r1",
        origin: "MCAR",
        earliestDepartureSec: floorSec,
        skippedTripId: skippedLeg.tripId,
        skippedOriginStationId: "MCAR",
        skippedDepartureSec: skippedLeg.departureSec,
        activeLegIndex: 0,
        progress: "WAITING",
        boardedTripId: null,
        progressUpdatedAtMs: 1_000,
      },
      {
        nowMs: 2_000,
        clock: { serviceDate, timeSec: nextLeg.departureSec - 300 },
        feedsFresh: true,
      },
    );
    expect(tickRes.next.progress).toBe("BOARDING_PROMPT");
    expect(tickRes.next.skippedTripId).toBe(skippedLeg.tripId);
  });

  // Bug 3a: Dropped passed stop in GTFS-RT must not snap origin stop backwards to scheduled time
  it("Bug 3a: resolveTripSchedule propagates delay backwards when GTFS-RT drops earlier stopTimeUpdates", () => {
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate).find(
      (rt) => rt.stops.length >= 4 && rt.route.realtime,
    )!;
    const stop0 = active.stops[0]!;
    const stop1 = active.stops[1]!;
    const partialOverlay: RealtimeOverlay = {
      updatedAtMs: 1_000,
      trips: {
        [active.trip.id]: {
          tripId: active.trip.id,
          serviceDate,
          stopTimeUpdates: [{ stopIndex: stop1.stopIndex, departureDelaySec: 130 }],
        },
      },
    };
    const resolved = resolveTripSchedule(active.trip, index, partialOverlay, serviceDate);
    expect(resolved.stops[0]!.departureSec).toBe(stop0.departureSec + 130);
    expect(resolved.stops[1]!.departureSec).toBe(stop1.departureSec + 130);
  });

  // Bug 3b: urgentCommit must still preserve a minimum grace window before auto-committing miss
  it("Bug 3b: urgentCommit keeps ASSUMED_MISSED until URGENT_AUTO_MISS_GRACE_MS elapses", () => {
    expect(URGENT_AUTO_MISS_GRACE_MS).toBeGreaterThanOrEqual(20_000);
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
    })!;
    const leg = itin.riders[0]!.legs[0]!;
    const assumedAtMs = 100_000;

    const tooSoon = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin,
      {
        id: "r1",
        origin: "ROCK",
        activeLegIndex: 0,
        progress: "ASSUMED_MISSED",
        boardedTripId: null,
        assumedMissedAtMs: assumedAtMs,
        assumedMissedTripId: leg.tripId,
        undoDeadlineMs: assumedAtMs + 300_000,
        progressUpdatedAtMs: assumedAtMs,
      },
      {
        nowMs: assumedAtMs + 5_000,
        clock: { serviceDate, timeSec: leg.departureSec + 150 },
        feedsFresh: false,
        urgentCommit: true,
      },
    );
    expect(tooSoon.next.progress).toBe("ASSUMED_MISSED");
    expect(tooSoon.triggerAutoMissCommit).toBeUndefined();

    const afterGrace = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin,
      {
        id: "r1",
        origin: "ROCK",
        activeLegIndex: 0,
        progress: "ASSUMED_MISSED",
        boardedTripId: null,
        assumedMissedAtMs: assumedAtMs,
        assumedMissedTripId: leg.tripId,
        undoDeadlineMs: assumedAtMs + 300_000,
        progressUpdatedAtMs: assumedAtMs,
      },
      {
        nowMs: assumedAtMs + URGENT_AUTO_MISS_GRACE_MS + 1_000,
        clock: { serviceDate, timeSec: leg.departureSec + 180 },
        feedsFresh: false,
        urgentCommit: true,
      },
    );
    expect(afterGrace.triggerAutoMissCommit).toBeDefined();
    expect(afterGrace.next.progress).toBe("MISSED");
  });

  // Bug 5: MADE_IT / locked-trip replan preserves rider.origin as Leg 0 origin even when currentStopIndex advanced
  it("Bug 5: preserves original boarding station on same-train and locked-feeder legs after currentStopIndex advances", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "12TH" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "MCAR",
      serviceDate,
      timeSec: morningSec,
    })!;
    const leg = itin.riders[0]!.legs[0]!;
    const trip = index.tripById.get(leg.tripId)!;
    const rt = resolveTripSchedule(trip, index, EMPTY_OVERLAY, serviceDate);
    const stop19 = rt.stops.find((s) => !s.skipped && s.stationId === "19TH")!;

    const restoredSameTrain = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "r1",
          origin: "12TH",
          lockedTrip: { tripId: leg.tripId, currentStopIndex: stop19.stopIndex },
        },
        { id: "r2", origin: "19TH" },
      ],
      destination: "MCAR",
      serviceDate,
      timeSec: stop19.departureSec - 60,
    });
    expect(restoredSameTrain).not.toBeNull();
    expect(restoredSameTrain!.riders[0]!.legs[0]!.originStationId).toBe("12TH");
  });
});

describe("Train Sync simulation regressions — Batch 2 (bart-math routing quality)", () => {
  const staticData = getRealBartStaticData();
  const index = getTransitIndex(staticData);
  const serviceDate = findActiveServiceDate(staticData);
  const eveningSec = 20 * 3600 + 25 * 60;
  const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate);

  it("Bug 2a: hasBacktrackLoop flags self-canceling pass-through detours and allows direct multi-leg paths", () => {
    const legMcarTo19 = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "MCAR",
      destination: "19TH",
      serviceDate,
      timeSec: eveningSec,
      maxResults: 1,
    })[0]!.legs[0]!;
    const leg19ToWcrk = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "19TH",
      destination: "WCRK",
      serviceDate,
      timeSec: legMcarTo19.arrivalSec + 120,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    expect(hasBacktrackLoop(index, [legMcarTo19, leg19ToWcrk])).toBe(true);

    const legDbrkToMcar = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "DBRK",
      destination: "MCAR",
      serviceDate,
      timeSec: eveningSec,
      maxResults: 1,
    })[0]!.legs[0]!;
    const legMcarToWoak = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "MCAR",
      destination: "WOAK",
      serviceDate,
      timeSec: legDbrkToMcar.arrivalSec + 60,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    const legWoakToWcrk = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "WOAK",
      destination: "WCRK",
      serviceDate,
      timeSec: legMcarToWoak.arrivalSec + 180,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    expect(hasBacktrackLoop(index, [legDbrkToMcar, legMcarToWoak, legWoakToWcrk])).toBe(true);

    const validNorth = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "DUBL",
      destination: "NCON",
      serviceDate,
      timeSec: eveningSec,
      maxTransfers: 2,
      maxResults: 1,
    })[0]!;
    expect(hasBacktrackLoop(index, validNorth.legs)).toBe(false);
  });

  it("Bug 2b: planSync avoids backtracking loops across padding windows when nexusHint is unset", () => {
    const cases: Array<{
      riders: Array<{ id: string; origin: string }>;
      destination: string;
      timeSec: number;
      padding: { minMinutes: number; maxMinutes: number };
    }> = [
      {
        riders: [
          { id: "r1", origin: "MCAR" },
          { id: "r2", origin: "DBRK" },
        ],
        destination: "WCRK",
        timeSec: 18 * 3600 + 26 * 60,
        padding: { minMinutes: 5, maxMinutes: 8 },
      },
      {
        riders: [
          { id: "r1", origin: "MCAR" },
          { id: "r2", origin: "DBRK" },
        ],
        destination: "WCRK",
        timeSec: eveningSec,
        padding: { minMinutes: 2, maxMinutes: 5 },
      },
      {
        riders: [
          { id: "r1", origin: "LAKE" },
          { id: "r2", origin: "EMBR" },
          { id: "r3", origin: "DBRK" },
        ],
        destination: "WCRK",
        timeSec: 20 * 3600 + 27 * 60,
        padding: { minMinutes: 5, maxMinutes: 8 },
      },
      {
        riders: [
          { id: "r1", origin: "EMBR" },
          { id: "r2", origin: "ROCK" },
        ],
        destination: "DBRK",
        timeSec: 19 * 3600 + 55 * 60,
        padding: { minMinutes: 5, maxMinutes: 8 },
      },
    ];

    for (const c of cases) {
      const itin = planSync(staticData, EMPTY_OVERLAY, {
        riders: c.riders,
        destination: c.destination,
        priority: "meet-asap",
        serviceDate,
        timeSec: c.timeSec,
        padding: c.padding,
      });
      expect(itin).not.toBeNull();
      for (const rp of itin!.riders) {
        expect(hasBacktrackLoop(index, rp.legs)).toBe(false);
      }
    }
  });

  it("B-3: lets a locked westbound rider at WOAK transfer directly onto the shared Yellow train instead of taking an extra Red leg to 12TH", () => {
    const blueTrip = active.find((rt) => {
      if (rt.route.lineId !== "blue") return false;
      const lake = rt.stops.find((s) => s.stationId === "LAKE");
      const woak = rt.stops.find((s) => s.stationId === "WOAK");
      return (
        lake &&
        woak &&
        lake.stopIndex < woak.stopIndex &&
        lake.departureSec >= 20 * 3600 + 10 * 60 &&
        lake.departureSec <= 20 * 3600 + 35 * 60
      );
    })!;
    const lakeStop = blueTrip.stops.find((s) => s.stationId === "LAKE")!;
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "r1",
          origin: "LAKE",
          lockedTrip: { tripId: blueTrip.trip.id, currentStopIndex: lakeStop.stopIndex },
        },
        { id: "r2", origin: "EMBR", earliestDepartureSec: lakeStop.departureSec + 900 },
        { id: "r3", origin: "DBRK", earliestDepartureSec: lakeStop.departureSec + 600 },
      ],
      destination: "WCRK",
      serviceDate,
      timeSec: lakeStop.departureSec,
    });
    expect(itin).not.toBeNull();
    const r1Plan = itin!.riders.find((rp) => rp.riderId === "r1")!;
    const sharedTripId = itin!.sharedTripId!;
    const sharedRt = active.find((t) => t.trip.id === sharedTripId)!;
    // If the shared train stops at WOAK after r1's Blue arrives at WOAK, r1 should board it at WOAK directly (2 legs)
    const sharedWoak = sharedRt.stops.find((s) => s.stationId === "WOAK");
    const blueWoak = blueTrip.stops.find((s) => s.stationId === "WOAK")!;
    if (sharedWoak && sharedWoak.departureSec - blueWoak.arrivalSec >= 120) {
      expect(r1Plan.legs).toHaveLength(2);
      expect(r1Plan.legs[1]!.originStationId).toBe("WOAK");
    }
  });
});

describe("Train Sync simulation regressions — Batch 3 (bart-math progress & prompts)", () => {
  const staticData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(staticData);
  const morningSec = 8 * 3600 + 30 * 60;

  it("E-9: does not show ARRIVAL_PROMPT before the boarded train has started departing", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: morningSec,
    })!;
    const r1Leg = itin.riders[0]!.legs[0]!;
    // Rider boarded early; live +10m delay means train has not departed MCAR yet even inside old ARRIVAL_LEAD_SEC
    const delayedTimeSec = r1Leg.arrivalSec - ARRIVAL_LEAD_SEC + 30;
    const delayedOverlay: RealtimeOverlay = {
      updatedAtMs: 1_000_000,
      trips: {
        [r1Leg.tripId]: { tripId: r1Leg.tripId, serviceDate, delaySec: 600 },
      },
    };
    const res = evaluateRiderProgressTick(
      staticData,
      delayedOverlay,
      itin,
      {
        id: "r1",
        origin: "MCAR",
        activeLegIndex: 0,
        progress: "BOARDED",
        boardedTripId: r1Leg.tripId,
        departedLegTripId: null,
        progressUpdatedAtMs: 500_000,
      },
      {
        clock: { serviceDate, timeSec: delayedTimeSec },
        nowMs: 1_000_000,
        feedsFresh: true,
      },
    );
    expect(res.next.progress).toBe("BOARDED");
  });

  it("Bug 6: reverts sticky BOARDING_PROMPT back to WAITING when delay pushes departure beyond lead window + 60s", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: morningSec,
    })!;
    const r1Leg = itin.riders[0]!.legs[0]!;
    // Live delay shifts departure 15 min later so we are now well before T-10m again
    const delayedLegDep = r1Leg.departureSec + 900;
    const delayedItin = {
      ...itin,
      riders: itin.riders.map((rp) =>
        rp.riderId === "r1"
          ? {
              ...rp,
              legs: [{ ...r1Leg, departureSec: delayedLegDep, arrivalSec: r1Leg.arrivalSec + 900 }],
            }
          : rp,
      ),
    };
    const nowSec = delayedLegDep - BOARDING_LEAD_SEC - 180;
    const res = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      delayedItin,
      {
        id: "r1",
        origin: "MCAR",
        activeLegIndex: 0,
        progress: "BOARDING_PROMPT",
        boardedTripId: null,
        assumedMissedAtMs: null,
        progressUpdatedAtMs: 500_000,
      },
      {
        clock: { serviceDate, timeSec: nowSec },
        nowMs: 600_000,
        feedsFresh: true,
      },
    );
    expect(res.changed).toBe(true);
    expect(res.next.progress).toBe("WAITING");
  });
});

describe("Spec S-2 & S-6 regressions (bart-math)", () => {
  const staticData = getRealBartStaticData();
  const index = getTransitIndex(staticData);
  const serviceDate = findActiveServiceDate(staticData);
  const eveningSec = 20 * 3600 + 20 * 60;

  it("S-2: does not tell a locked rider whose train already serves destination to alight and wait on the same platform for a later same-line train", () => {
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate);
    const trip1 = active.find((rt) => {
      if (rt.route.lineId !== "yellow") return false;
      const s12 = rt.stops.find((s) => s.stationId === "12TH");
      const s19 = rt.stops.find((s) => s.stationId === "19TH");
      const wcrk = rt.stops.find((s) => s.stationId === "WCRK");
      return (
        s12 &&
        s19 &&
        wcrk &&
        s12.stopIndex < s19.stopIndex &&
        s19.stopIndex < wcrk.stopIndex &&
        s12.departureSec >= eveningSec &&
        s12.departureSec <= eveningSec + 2400
      );
    })!;
    const stop12 = trip1.stops.find((s) => s.stationId === "12TH")!;
    const stop19 = trip1.stops.find((s) => s.stationId === "19TH")!;

    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "r1",
          origin: "12TH",
          lockedTrip: { tripId: trip1.trip.id, currentStopIndex: stop12.stopIndex },
        },
        {
          id: "r2",
          origin: "19TH",
          // Missed trip1 at 19TH by 2 min so r2 must catch the next Yellow train
          earliestDepartureSec: stop19.departureSec + 120,
        },
      ],
      destination: "WCRK",
      serviceDate,
      timeSec: stop12.departureSec,
    });
    expect(itin).not.toBeNull();
    expect(itin!.kind).toBe("nexus-meet");
    expect(itin!.meetStationId).toBe("WCRK");
    const r1Plan = itin!.riders.find((rp) => rp.riderId === "r1")!;
    expect(r1Plan.legs).toHaveLength(1);
    expect(r1Plan.legs[0]!.tripId).toBe(trip1.trip.id);
    expect(r1Plan.legs[0]!.destinationStationId).toBe("WCRK");
  });

  it("S-6: evaluateRiderProgressTick ignores 30s etaNextSec drift above 90s while signaling <=90s threshold crossing", () => {
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate);
    let targetTripId = "";
    let evalClockSec = 0;
    let derivedHigh: ReturnType<typeof deriveRiderLiveTrainStatus> = null;
    for (const rt of active) {
      if (rt.stops.length < 6) continue;
      const midClockSec = rt.stops[1]!.departureSec + 60;
      const status = deriveRiderLiveTrainStatus(staticData, EMPTY_OVERLAY, rt.trip.id, {
        serviceDate,
        timeSec: midClockSec,
      });
      if (status && status.status === "IN_TRANSIT" && status.etaNextSec >= 120) {
        targetTripId = rt.trip.id;
        evalClockSec = midClockSec;
        derivedHigh = status;
        break;
      }
    }
    expect(derivedHigh).not.toBeNull();

    const rt = active.find((t) => t.trip.id === targetTripId)!;
    const dummyItin = {
      kind: "same-train" as const,
      serviceDate,
      meetStationId: rt.stops[4]!.stationId,
      sharedTripId: rt.trip.id,
      sharedLineId: rt.route.lineId,
      meetTimeSec: rt.stops[4]!.arrivalSec,
      destination: rt.stops[4]!.stationId,
      arrivalSpreadSec: 0,
      totalWaitSec: 0,
      withinPadding: true,
      scoreSec: 100,
      request: {
        serviceDate,
        timeSec: evalClockSec,
        destination: rt.stops[4]!.stationId,
        padding: { minMinutes: 5, maxMinutes: 8 },
        maxTransfersPerRider: 2,
        searchWindowSec: 3600,
        fareCategory: "clipper" as const,
        allowRelaxedPadding: true,
        includeBus: true,
        riders: [
          { id: "r1", origin: rt.stops[0]!.stationId, earliestDepartureSec: rt.stops[0]!.departureSec },
          { id: "r2", origin: rt.stops[1]!.stationId, earliestDepartureSec: rt.stops[1]!.departureSec },
        ],
      },
      riders: [
        {
          riderId: "r1",
          origin: rt.stops[0]!.stationId,
          departureSec: rt.stops[0]!.departureSec,
          arrivalAtMeetSec: rt.stops[4]!.arrivalSec,
          finalArrivalSec: rt.stops[4]!.arrivalSec,
          meetWaitSec: 0,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: null,
          instructions: [],
          transfers: [],
          legs: [
            {
              tripId: rt.trip.id,
              routeId: rt.route.routeId,
              lineId: rt.route.lineId,
              directionId: rt.route.directionId,
              headsign: rt.destinationName,
              originStationId: rt.stops[0]!.stationId,
              originPlatformCode: rt.stops[0]!.platformCode,
              originPlatformStopId: rt.stops[0]!.platformStopId,
              originStopIndex: rt.stops[0]!.stopIndex,
              destinationStationId: rt.stops[4]!.stationId,
              destinationPlatformCode: rt.stops[4]!.platformCode,
              destinationPlatformStopId: rt.stops[4]!.platformStopId,
              destinationStopIndex: rt.stops[4]!.stopIndex,
              departureSec: rt.stops[0]!.departureSec,
              scheduledDepartureSec: rt.stops[0]!.scheduledDepartureSec,
              departureDelaySec: 0,
              arrivalSec: rt.stops[4]!.arrivalSec,
              scheduledArrivalSec: rt.stops[4]!.scheduledArrivalSec,
              arrivalDelaySec: 0,
              stopCount: 4,
              realtime: true,
            },
          ],
        },
        {
          riderId: "r2",
          origin: rt.stops[1]!.stationId,
          departureSec: rt.stops[1]!.departureSec,
          arrivalAtMeetSec: rt.stops[4]!.arrivalSec,
          finalArrivalSec: rt.stops[4]!.arrivalSec,
          meetWaitSec: 0,
          approachLegs: [],
          approachTransfers: [],
          sharedLeg: null,
          instructions: [],
          transfers: [],
          legs: [],
        },
      ],
    };

    const resNoDrift = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      dummyItin,
      {
        id: "r1",
        origin: rt.stops[0]!.stationId,
        activeLegIndex: 0,
        progress: "BOARDED",
        boardedTripId: rt.trip.id,
        departedLegTripId: rt.trip.id,
        progressUpdatedAtMs: 500_000,
        liveTrainStatus: { ...derivedHigh!, etaNextSec: derivedHigh!.etaNextSec + 30 },
      },
      {
        clock: { serviceDate, timeSec: evalClockSec },
        nowMs: 530_000,
        feedsFresh: true,
      },
    );
    expect(resNoDrift.changed).toBe(false);

    // Crossing the <=90s boundary must still signal changed: true
    const nearClockSec = evalClockSec + (derivedHigh!.etaNextSec - 60);
    const derivedNear = deriveRiderLiveTrainStatus(staticData, EMPTY_OVERLAY, rt.trip.id, {
      serviceDate,
      timeSec: nearClockSec,
    })!;
    expect(derivedNear.etaNextSec).toBeLessThanOrEqual(90);
    const resCrossing = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      dummyItin,
      {
        id: "r1",
        origin: rt.stops[0]!.stationId,
        activeLegIndex: 0,
        progress: "BOARDED",
        boardedTripId: rt.trip.id,
        departedLegTripId: rt.trip.id,
        progressUpdatedAtMs: 500_000,
        liveTrainStatus: { ...derivedNear, etaNextSec: 100 },
      },
      {
        clock: { serviceDate, timeSec: nearClockSec },
        nowMs: 600_000,
        feedsFresh: true,
      },
    );
    expect(resCrossing.changed).toBe(true);
  });
});

describe("Ad-hoc E-1..E-3 regressions (bart-math)", () => {
  const staticData = getRealBartStaticData();
  const index = getTransitIndex(staticData);
  const serviceDate = findActiveServiceDate(staticData);

  it("N-1: replanSync uses apples-to-apples nowSec baseline and blocks imminent platform switches", () => {
    // Late evening around 00:05 service time (24*3600 + 300) when Yellow and Orange leave 12TH together -> MCAR
    const lateSec = 24 * 3600 + 360;
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "12TH" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "MCAR",
      serviceDate,
      timeSec: lateSec - 300,
    })!;
    expect(itin).not.toBeNull();
    const r1Dep = itin.riders[0]!.legs[0]!.departureSec;
    const sharedTrip = itin.sharedTripId!;

    // Small +15s live delay + wall clock advanced >= 240s since request.timeSec (and < 120s before dep)
    const overlay: RealtimeOverlay = {
      updatedAtMs: 1_000,
      trips: {
        [sharedTrip]: { tripId: sharedTrip, serviceDate, delaySec: 15 },
      },
    };
    const res = replanSync(staticData, overlay, itin, {
      nowSec: r1Dep - 90,
      checkRival: true,
    });
    expect(res.status === "ADJUSTED" && res.planChanged).toBe(false);
  });

  it("N-3a: resolveTripSchedule seeds backward delay even when GTFS-RT header delaySec is 0", () => {
    const active = getActiveResolvedTrips(index, EMPTY_OVERLAY, serviceDate);
    const rt = active.find((t) => t.stops.length >= 4)!;
    const stop0 = rt.stops[0]!;
    const stop1 = rt.stops[1]!;
    const overlay: RealtimeOverlay = {
      updatedAtMs: 1_000,
      trips: {
        [rt.trip.id]: {
          tripId: rt.trip.id,
          serviceDate,
          delaySec: 0,
          stopTimeUpdates: [{ stopIndex: stop1.stopIndex, departureDelaySec: 195 }],
        },
      },
    };
    const resolved = resolveTripSchedule(rt.trip, index, overlay, serviceDate);
    expect(resolved.stops[0]!.departureSec).toBe(stop0.departureSec + 195);
    expect(resolved.stops[1]!.departureSec).toBe(stop1.departureSec + 195);
  });

  it("N-3b: reResolveLeg preserves observed live leg times after passed stops or trip drop from overlay", () => {
    const morningSec = 8 * 3600 + 30 * 60;
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "12TH" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "MCAR",
      serviceDate,
      timeSec: morningSec,
    })!;
    const tripId = itin.sharedTripId!;
    const liveOverlay: RealtimeOverlay = {
      updatedAtMs: 1_000,
      trips: {
        [tripId]: {
          tripId,
          serviceDate,
          stopTimeUpdates: [
            { stopIndex: itin.riders[0]!.legs[0]!.originStopIndex, departureDelaySec: 180 },
            { stopIndex: itin.riders[0]!.legs[0]!.destinationStopIndex, arrivalDelaySec: 240 },
          ],
        },
      },
    };
    const liveReplan = replanSync(staticData, liveOverlay, itin, { checkRival: false });
    expect(liveReplan.status).not.toBe("BROKEN");
    const liveItin = liveReplan.status === "BROKEN" ? liveReplan.brokenItinerary : liveReplan.itinerary;
    const liveLeg = liveItin.riders[0]!.legs[0]!;
    expect(liveLeg.departureSec).toBe(liveLeg.scheduledDepartureSec + 180);
    expect(liveLeg.arrivalSec).toBe(liveLeg.scheduledArrivalSec + 240);

    // Trip finishes / drops out of GTFS-RT -> times must NOT snap back to static schedule
    const droppedReplan = replanSync(staticData, EMPTY_OVERLAY, liveItin, { checkRival: false });
    expect(droppedReplan.status).not.toBe("BROKEN");
    const droppedItin =
      droppedReplan.status === "BROKEN" ? droppedReplan.brokenItinerary : droppedReplan.itinerary;
    const droppedLeg = droppedItin.riders[0]!.legs[0]!;
    expect(droppedLeg.departureSec).toBe(liveLeg.scheduledDepartureSec + 180);
    expect(droppedLeg.arrivalSec).toBe(liveLeg.scheduledArrivalSec + 240);
  });

  it("N-5: flags Oakland Wye hairpin U-turns while allowing legitimate HAYW->BAYF->CAST transfers", () => {
    const lateSec = 24 * 3600 + 7 * 60;
    const legFtvlToWoak = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "FTVL",
      destination: "WOAK",
      serviceDate,
      timeSec: lateSec,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    const legWoakToLafy = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "WOAK",
      destination: "LAFY",
      serviceDate,
      timeSec: legFtvlToWoak.arrivalSec + 120,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    expect(hasBacktrackLoop(index, [legFtvlToWoak, legWoakToLafy])).toBe(true);

    const morningSec = 8 * 3600 + 30 * 60;
    const legHaywToBayf = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "HAYW",
      destination: "BAYF",
      serviceDate,
      timeSec: morningSec,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    const legBayfToCast = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "BAYF",
      destination: "CAST",
      serviceDate,
      timeSec: legHaywToBayf.arrivalSec + 60,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!.legs[0]!;
    expect(hasBacktrackLoop(index, [legHaywToBayf, legBayfToCast])).toBe(false);

    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "q1", origin: "FTVL" },
        { id: "q2", origin: "EMBR" },
      ],
      destination: "LAFY",
      serviceDate,
      timeSec: lateSec,
    });
    expect(itin).not.toBeNull();
    expect(itin!.meetStationId).not.toBe("WOAK");
    expect(itin!.meetStationId).not.toBe("LAKE");
  });

  it("N-6d: does not promote short rides to ARRIVAL_PROMPT while train is still AT_STATION at origin", () => {
    const morningSec = 8 * 3600 + 30 * 60;
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: morningSec,
    })!;
    const r1Leg = itin.riders[0]!.legs[0]!;
    expect(r1Leg.arrivalSec - r1Leg.departureSec).toBeLessThanOrEqual(ARRIVAL_LEAD_SEC);

    // Train is still AT_STATION at MCAR (just checked in right before departure)
    const atOriginSec = r1Leg.departureSec - 5;
    const res = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin,
      {
        id: "r1",
        origin: "MCAR",
        activeLegIndex: 0,
        progress: "BOARDED",
        boardedTripId: r1Leg.tripId,
        departedLegTripId: r1Leg.tripId,
        progressUpdatedAtMs: 500_000,
        liveTrainStatus: {
          tripId: r1Leg.tripId,
          lineId: r1Leg.lineId,
          headsign: r1Leg.headsign,
          status: "AT_STATION",
          nextStationId: r1Leg.originStationId,
          etaNextSec: 0,
          delaySec: 0,
          stopIndex: r1Leg.originStopIndex,
        },
      },
      {
        clock: { serviceDate, timeSec: atOriginSec },
        nowMs: 510_000,
        feedsFresh: false,
      },
    );
    expect(res.next.progress).toBe("BOARDED");
  });

  it("preserves a boarded rider's active train leg and boarding station during nexus-meet recovery", () => {
    const initial = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "FTVL" },
        { id: "r2", origin: "EMBR" },
      ],
      destination: "ORIN",
      serviceDate,
      timeSec: 11 * 3600 + 30 * 60,
    })!;
    const r1Leg0 = initial.riders[0]!.legs[0]!;
    const r1Leg1 = initial.riders[0]!.legs[1]!;
    const r2Leg0 = initial.riders[1]!.legs[0]!;
    expect(r1Leg0).toBeDefined();
    expect(r1Leg1).toBeDefined();

    // Orange leg0 is delayed enough to miss r1Leg1 at 19TH while r1 is riding between FTVL and 12TH,
    // forcing recovery into nexus-meet at ORIN.
    const delaySec = Math.max(240, r1Leg1.departureSec - r1Leg0.arrivalSec + 240);
    const delayOverlay: RealtimeOverlay = {
      trips: {
        [r1Leg0.tripId]: { tripId: r1Leg0.tripId, serviceDate, delaySec },
      },
    };
    const rawR1Trip = index.tripById.get(r1Leg0.tripId)!;
    const stop12Idx = rawR1Trip.stopTimes.findIndex(
      ([pi]) => index.platformByIndex[pi]?.stationId === "12TH",
    );
    const stop12Arr = rawR1Trip.stopTimes[stop12Idx]![1] + delaySec;
    const midClock = {
      serviceDate,
      timeSec: stop12Arr - 60,
    };
    const lockedInputs = buildLockedTripsForRiders(
      staticData,
      delayOverlay,
      [
        {
          id: "r1",
          origin: "FTVL",
          boardingStationId: "FTVL",
          progress: "BOARDED",
          boardedTripId: r1Leg0.tripId,
        },
        {
          id: "r2",
          origin: "EMBR",
          boardingStationId: "EMBR",
          progress: "BOARDED",
          boardedTripId: r2Leg0.tripId,
        },
      ],
      midClock,
    );
    const recovered = planSync(staticData, delayOverlay, {
      riders: lockedInputs,
      destination: "ORIN",
      serviceDate,
      timeSec: midClock.timeSec,
    });
    expect(recovered).not.toBeNull();
    const recR1 = recovered!.riders[0]!;
    const recR2 = recovered!.riders[1]!;
    expect(recR1.legs.some((l) => l.tripId === r1Leg0.tripId)).toBe(true);
    expect(recR1.legs[0]!.originStationId).toBe("FTVL");
    expect(recR2.legs[0]!.originStationId).toBe("EMBR");
  });

  it("does not fabricate a prior-stop anchor leg when a boarded rider's train is approaching their boarding station", () => {
    const baseSec = 11 * 3600 + 45 * 60;
    const initial = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "19TH" },
        { id: "r2", origin: "ROCK" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: baseSec,
    })!;
    const r1Leg = initial.riders[0]!.legs[0]!;
    const rawTrip = index.tripById.get(r1Leg.tripId)!;
    const rt = resolveTripSchedule(rawTrip, index, EMPTY_OVERLAY, serviceDate);
    const stopsFrom19 = rt.stops.filter((s) => !s.skipped && s.stopIndex >= r1Leg.originStopIndex);
    const anchorAt19 = { rt, stops: stopsFrom19, anchorStop: stopsFrom19[0]! };
    expect(buildLockedAnchorLeg(anchorAt19, "19TH")).toBeNull();

    const replanned = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "r1",
          origin: "19TH",
          lockedTrip: { tripId: r1Leg.tripId, currentStopIndex: r1Leg.originStopIndex },
        },
        {
          id: "r2",
          origin: "ANTC",
          earliestDepartureSec: r1Leg.departureSec + 5400,
        },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: r1Leg.departureSec - 30,
    });
    if (replanned) {
      for (const leg of replanned.riders[0]!.legs) {
        expect(leg.destinationStationId === "19TH" && leg.originStationId !== "19TH").toBe(false);
      }
    }
  });

  it("picks the first stop after targetStationId rather than an earlier stop in deriveMissedStopRecovery", () => {
    const tripItin = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "FTVL",
      destination: "19TH",
      serviceDate,
      timeSec: 11 * 3600 + 45 * 60,
      maxTransfers: 0,
      maxResults: 1,
    })[0]!;
    const leg = tripItin.legs[0]!;
    // While between FTVL and LAKE (target 19TH still ahead), must pick MCAR (after 19TH), never LAKE or 12TH
    const recovery = deriveMissedStopRecovery(staticData, EMPTY_OVERLAY, leg.tripId, "19TH", {
      serviceDate,
      timeSec: leg.departureSec + 30,
    });
    expect(recovery).not.toBeNull();
    expect(recovery!.overshootStationId).toBe("MCAR");
    expect(recovery!.targetStationId).toBe("19TH");
    expect(recovery!.departureSec).toBeGreaterThan(leg.arrivalSec);

    // Returns null when targetStationId is the trip's terminal station
    const trip = index.tripById.get(leg.tripId)!;
    const terminalId = index.platformByIndex[trip.stopTimes[trip.stopTimes.length - 1]![0]]!.stationId;
    expect(
      deriveMissedStopRecovery(staticData, EMPTY_OVERLAY, leg.tripId, terminalId, {
        serviceDate,
        timeSec: leg.departureSec + 30,
      }),
    ).toBeNull();
  });

  it("freezes passed leg departure and arrival times when GTFS-RT only reports downstream stops", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: 11 * 3600 + 20 * 60,
    })!;
    const leg = itin.riders[0]!.legs[0]!;
    const fullOverlay: RealtimeOverlay = {
      trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, delaySec: 165 } },
    };
    const reasons: SyncBreakReason[] = [];
    const observed = reResolveLeg(leg, "r1", serviceDate, index, fullOverlay, reasons);

    // Next poll only sends downstream DBRK stop update with +120s delay (MCAR/ASHB aged out)
    const trip = index.tripById.get(leg.tripId)!;
    const dbrkIdx = trip.stopTimes.findIndex(
      ([pi]) => index.platformByIndex[pi]?.stationId === "DBRK",
    );
    expect(dbrkIdx).toBeGreaterThan(leg.destinationStopIndex);
    const downstreamOverlay: RealtimeOverlay = {
      trips: {
        [leg.tripId]: {
          tripId: leg.tripId,
          serviceDate,
          stopTimeUpdates: [
            { stopIndex: dbrkIdx, arrivalDelaySec: 120, departureDelaySec: 120 },
          ],
        },
      },
    };
    const nextLeg = reResolveLeg(observed, "r1", serviceDate, index, downstreamOverlay, reasons);
    expect(nextLeg.departureSec).toBe(observed.departureSec);
    expect(nextLeg.arrivalSec).toBe(observed.arrivalSec);
  });
});
