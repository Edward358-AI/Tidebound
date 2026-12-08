import { describe, expect, it } from "vitest";

import { getTransitIndex } from "./index-data";
import { planSync, replanSync } from "./sync";
import {
  createSyntheticData,
  findActiveServiceDate,
  getRealBartStaticData,
  SYNTHETIC_WEEKDAY,
} from "./test-fixtures";
import { type BartStaticData, EMPTY_OVERLAY, type RealtimeOverlay } from "./types";

describe("planSync & replanSync (synthetic fixtures — all required scenarios)", () => {
  it("1. plans same-train sync for riders along a shared corridor", () => {
    const data = createSyntheticData();

    // Rider A at ROCK and Rider B at 19TH heading to EMBR -> same Yellow South train Y-S-04
    const withDest = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "ROCK" },
        { id: "B", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800, // 08:00
    });
    expect(withDest).not.toBeNull();
    expect(withDest!.kind).toBe("same-train");
    expect(withDest!.sharedTripId).toBe("Y-S-04");
    expect(withDest!.arrivalSpreadSec).toBe(0);
    expect(withDest!.withinPadding).toBe(true);
    expect(withDest!.riders[0]!.legs[0]!.tripId).toBe("Y-S-04");
    expect(withDest!.riders[1]!.legs[0]!.tripId).toBe("Y-S-04");

    // Without explicit destination: Rider B still boards Rider A's train at 19TH
    const noDest = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "ROCK" },
        { id: "B", origin: "19TH" },
      ],
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    });
    expect(noDest).not.toBeNull();
    expect(noDest!.kind).toBe("same-train");
    expect(noDest!.meetStationId).toBe("19TH");
    expect(noDest!.sharedTripId).toBe("Y-S-04");
    expect(noDest!.riders[0]!.instructions.length).toBeGreaterThanOrEqual(1);
    expect(noDest!.riders[1]!.instructions[0]).toContain("19TH");
  });

  it("2. plans meeting at a transfer station within the 5–8 minute padding window", () => {
    const data = createSyntheticData();

    // Rider A at RICH (Orange South O-S-04 reaches BAYF at 29760 = 08:16)
    // Rider B at DUBL (Blue West B-W-04 reaches BAYF at 30120 = 08:22)
    // Both board B-W-04 together at BAYF (6 min buffer inside 5–8 min) to EMBR (08:46)
    const sync = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    });
    expect(sync).not.toBeNull();
    expect(sync!.kind).toBe("nexus-board");
    expect(sync!.meetStationId).toBe("BAYF");
    expect(sync!.sharedTripId).toBe("B-W-04");
    expect(sync!.withinPadding).toBe(true);
    expect(sync!.riders[0]!.meetWaitSec).toBe(360); // 6 min
    expect(sync!.riders[0]!.finalArrivalSec).toBe(sync!.riders[1]!.finalArrivalSec);

    // Without destination using nexusHint: "BAYF"
    const hinted = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      nexusHint: "BAYF",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    });
    expect(hinted).not.toBeNull();
    expect(hinted!.meetStationId).toBe("BAYF");
    expect(hinted!.sharedTripId).toBe("B-W-04");
  });

  it("3. reports SYNC_OK for tiny shifts and ADJUSTED (preserving plan) for moderate delays", () => {
    const data = createSyntheticData();
    const initial = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    })!;

    // 10-second shift stays SYNC_OK (under 30s tolerance)
    const tinyDelay = replanSync(
      data,
      { trips: { "O-S-04": { tripId: "O-S-04", delaySec: 10 } } },
      initial,
    );
    expect(tinyDelay.status).toBe("SYNC_OK");

    // 2-minute (120s) delay on Orange South leaves 4 min margin at BAYF (>= 0s transfer rule) -> ADJUSTED
    const moderateDelay = replanSync(
      data,
      { trips: { "O-S-04": { tripId: "O-S-04", delaySec: 120 } } },
      initial,
    );
    expect(moderateDelay.status).toBe("ADJUSTED");
    if (moderateDelay.status === "ADJUSTED") {
      expect(moderateDelay.planChanged).toBe(false);
      expect(moderateDelay.itinerary.sharedTripId).toBe("B-W-04");
      expect(moderateDelay.itinerary.riders[0]!.meetWaitSec).toBe(240);
      expect(moderateDelay.maxTimeShiftSec).toBe(120);
    }
  });

  it("4a. handles the motivating Bay Fair case: Orange train scheduled 1 min ahead falls 5 min behind Blue -> BROKEN + replan", () => {
    const data = createSyntheticData();
    // Adjust O-S-04 in fixture so it arrives BAYF at 30060 (1 min ahead of B-W-04 at 30120)
    const os04 = data.timetable.trips.find((t) => t.id === "O-S-04")!;
    os04.stopTimes[2] = [os04.stopTimes[2]![0], 30060, 30060];
    os04.stopTimes[3] = [os04.stopTimes[3]![0], 30960, 30960];

    const initial = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      nexusHint: "BAYF",
      padding: { minMinutes: 1, maxMinutes: 8 },
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    })!;
    expect(initial.sharedTripId).toBe("B-W-04");
    expect(initial.riders[0]!.meetWaitSec).toBe(60);

    // Orange train gets delayed +360s (6 min), arriving BAYF at 30420 — 5 minutes BEHIND Blue (30120)
    const broken = replanSync(
      data,
      { trips: { "O-S-04": { tripId: "O-S-04", delaySec: 360 } } },
      initial,
    );
    expect(broken.status).toBe("BROKEN");
    if (broken.status === "BROKEN") {
      expect(broken.reasons[0]!.kind).toBe("MISSED_MEET_TRAIN");
      expect(broken.reasons[0]!.stationId).toBe("BAYF");
      expect(broken.reasons[0]!.marginSec).toBe(-300);
      expect(broken.newItinerary).not.toBeNull();
      expect(broken.newItinerary!.sharedTripId).toBe("B-W-05"); // Next Blue train (08:37 = 31020)
      expect(broken.newItinerary!.meetStationId).toBe("BAYF");
      expect(broken.newItinerary!.riders[0]!.transfers[0]!.marginSec).toBeGreaterThanOrEqual(0);
    }
  });

  it("4b. re-checks every internal leg transfer margin (not just meet time) and detects cancellations", () => {
    const data = createSyntheticData();
    // Rider A: RICH -> MCAR (O-S-04, arr 29400) -> WOAK (Y-S-04, dep MCAR 29040 misses, dep Y-S-05 29940 -> WOAK 30540)
    // Rider B: DUBL -> WOAK (B-W-04, dep 31080)
    // Force a 2-leg approach for Rider A via MCAR by meeting at WOAK on B-W-04:
    const atWoak = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      nexusHint: "WOAK",
      padding: { minMinutes: 5, maxMinutes: 12 },
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    })!;
    expect(atWoak.meetStationId).toBe("WOAK");
    expect(atWoak.riders[0]!.approachLegs).toHaveLength(2); // RICH->MCAR, MCAR->WOAK
    const internalXfer = atWoak.riders[0]!.approachTransfers[0]!;
    expect(internalXfer.stationId).toBe("MCAR");

    // Delay Rider A's FIRST leg (O-S-04) so it misses Y-S-05 at MCAR (dep 29940),
    // even though B-W-04's meet time at WOAK (31080) hasn't changed!
    const brokenInternal = replanSync(
      data,
      { trips: { "O-S-04": { tripId: "O-S-04", delaySec: 600 } } },
      atWoak,
    );
    expect(brokenInternal.status).toBe("BROKEN");
    if (brokenInternal.status === "BROKEN") {
      expect(brokenInternal.reasons.some((r) => r.kind === "MISSED_TRANSFER")).toBe(true);
      expect(brokenInternal.newItinerary).not.toBeNull();
    }

    // Canceling the shared train also breaks sync cleanly and finds a replacement
    const canceled = replanSync(
      data,
      { trips: { "B-W-04": { tripId: "B-W-04", canceled: true } } },
      atWoak,
    );
    expect(canceled.status).toBe("BROKEN");
    if (canceled.status === "BROKEN") {
      expect(canceled.reasons.some((r) => r.kind === "TRIP_CANCELED")).toBe(true);
      expect(canceled.newItinerary?.sharedTripId).toBe("B-W-05");
    }
  });

  it("5. suppresses flapping under oscillating delays via hysteresis (only switches on >= 3 min gain)", () => {
    const data = createSyntheticData();
    // Add B-W-ALT alongside B-W-04 before indexing: slightly slower at baseline (+60s at EMBR)
    // so B-W-04 wins cleanly on EMPTY_OVERLAY, while small oscillating delays (< 180s)
    // temporarily make B-W-ALT look marginally better without tripping the 180s hysteresis gate.
    const bw04 = data.timetable.trips.find((t) => t.id === "B-W-04")!;
    data.timetable.trips.push({
      ...bw04,
      id: "B-W-ALT",
      stopTimes: bw04.stopTimes.map(([pi, a, d], idx) =>
        idx === 0 ? [pi, a + 60, d + 60] : idx === 1 ? [pi, a + 80, d + 80] : [pi, a + 60, d + 60],
      ),
    });

    const baseline = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    })!;
    expect(baseline.sharedTripId).toBe("B-W-04");

    const oscillations: RealtimeOverlay[] = [
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 90 } } },
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 120 } } },
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 20 } } },
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 110 } } },
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 0 } } },
    ];

    const noHystChanges = oscillations.filter((ov) => {
      const res = replanSync(data, ov, baseline, { hysteresisSec: 0 });
      return res.status === "ADJUSTED" && res.planChanged;
    });
    // Confirm a rival really IS marginally better during the oscillation without hysteresis
    expect(noHystChanges.length).toBeGreaterThan(0);

    // Default 180s hysteresis suppresses flapping across the full oscillating sequence
    let current = baseline;
    for (const ov of oscillations) {
      const res = replanSync(data, ov, current);
      expect(res.status).not.toBe("BROKEN");
      if (res.status === "ADJUSTED") {
        expect(res.planChanged).toBe(false);
        expect(res.itinerary.sharedTripId).toBe(baseline.sharedTripId);
        current = res.itinerary;
      } else if (res.status === "SYNC_OK") {
        current = res.itinerary;
      }
    }

    // A major 5-minute (300s) delay exceeds the 3-minute hysteresis threshold -> switches cleanly
    const largeDelay = replanSync(
      data,
      { trips: { "B-W-04": { tripId: "B-W-04", delaySec: 300 } } },
      baseline,
    );
    expect(largeDelay.status).toBe("ADJUSTED");
    if (largeDelay.status === "ADJUSTED") {
      expect(largeDelay.planChanged).toBe(true);
      expect(largeDelay.itinerary.sharedTripId).toBe("B-W-ALT");
      expect(largeDelay.scoreImprovementSec).toBeGreaterThanOrEqual(180);
    }
  });
});

describe("planSync & replanSync (real BART dataset invariants)", () => {
  const realData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(realData);

  it("plans valid same-train and cross-branch syncs on real BART timetable", () => {
    // 1. Same-train Yellow line riders (Rockridge + 19th St -> Embarcadero)
    const sameTrain = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "ROCK" },
        { id: "B", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(sameTrain).not.toBeNull();
    expect(sameTrain!.kind).toBe("same-train");
    expect(sameTrain!.sharedTripId).toBeTruthy();
    expect(sameTrain!.riders[0]!.legs[0]!.tripId).toBe(sameTrain!.riders[1]!.legs[0]!.tripId);
    expect(replanSync(realData, EMPTY_OVERLAY, sameTrain!).status).toBe("SYNC_OK");

    // Same corridor ROCK + 12TH -> EMBR under meet-asap must not backtrack 12TH -> 19TH
    const noBacktrack = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "ROCK" },
        { id: "B", origin: "12TH" },
      ],
      destination: "EMBR",
      priority: "meet-asap",
      serviceDate,
      timeSec: 8 * 3600 + 31 * 60,
    });
    expect(noBacktrack).not.toBeNull();
    expect(noBacktrack!.kind).toBe("same-train");
    expect(noBacktrack!.riders[1]!.legs).toHaveLength(1);

    // 2. Cross-branch riders (Richmond + Dublin/Pleasanton -> Embarcadero)
    const crossBranch = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(crossBranch).not.toBeNull();
    expect(crossBranch!.sharedTripId).toBeTruthy();
    for (const r of crossBranch!.riders) {
      expect(r.legs.length).toBeGreaterThanOrEqual(1);
      for (const xfer of r.transfers) {
        expect(xfer.marginSec).toBeGreaterThanOrEqual(0);
      }
    }
    expect(replanSync(realData, EMPTY_OVERLAY, crossBranch!).status).toBe("SYNC_OK");
  });

  it("honors lockedTrip for already-boarded riders and supports 3-to-5 rider convergence", () => {
    // Seed a cross-branch sync first to get real trip IDs and stop indices
    const baseline = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "ROCK" },
        { id: "B", origin: "RICH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(baseline).not.toBeNull();
    const riderALeg = baseline!.riders[0]!.legs[0]!;
    // Advance Rider A past ROCK (stopIndex + 1, e.g., MCAR) and re-plan with another rider joining late
    const withLocked = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "A",
          origin: "ROCK",
          earliestDepartureSec: 8 * 3600 + 30 * 60,
          lockedTrip: {
            tripId: riderALeg.tripId,
            currentStopIndex: riderALeg.originStopIndex + 1,
          },
        },
        {
          id: "B",
          origin: "RICH",
          earliestDepartureSec: 8 * 3600 + 40 * 60,
        },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(withLocked).not.toBeNull();
    expect(withLocked!.riders[0]!.legs[0]!.tripId).toBe(riderALeg.tripId);
    expect(withLocked!.riders[0]!.legs[0]!.destinationStopIndex).toBeGreaterThanOrEqual(
      riderALeg.originStopIndex + 1,
    );

    // Canceled lockedTrip cannot succeed
    const canceledLocked = planSync(
      realData,
      {
        trips: {
          [riderALeg.tripId]: { tripId: riderALeg.tripId, canceled: true },
        },
      },
      {
        riders: [
          {
            id: "A",
            origin: "ROCK",
            lockedTrip: { tripId: riderALeg.tripId, currentStopIndex: riderALeg.originStopIndex },
          },
          { id: "B", origin: "RICH" },
        ],
        destination: "EMBR",
        serviceDate,
        timeSec: 8 * 3600 + 30 * 60,
      },
    );
    expect(canceledLocked).toBeNull();

    // 5-rider convergence across distinct branches toward a shared destination
    const fiveRiders = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
        { id: "r3", origin: "RICH" },
        { id: "r4", origin: "DUBL" },
        { id: "r5", origin: "FRMT" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(fiveRiders).not.toBeNull();
    expect(fiveRiders!.riders).toHaveLength(5);
    for (const r of fiveRiders!.riders) {
      expect(r.legs.length).toBeGreaterThanOrEqual(1);
      expect(r.legs[r.legs.length - 1]!.destinationStationId).toBe("EMBR");
    }

    // lockedTrip with maxTransfersPerRider: 1 transferring at MCAR onto cross-branch rider + replanSync
    const crossBase = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "ROCK" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
    });
    expect(crossBase).not.toBeNull();
    const legA = crossBase!.riders[0]!.legs[0]!;
    const transferLocked = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "A",
          origin: "RICH",
          lockedTrip: { tripId: legA.tripId, currentStopIndex: legA.originStopIndex + 1 },
        },
        { id: "B", origin: "ROCK", earliestDepartureSec: 8 * 3600 + 35 * 60 },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
      maxTransfersPerRider: 1,
    });
    expect(transferLocked).not.toBeNull();
    expect(transferLocked!.riders[0]!.legs[0]!.tripId).toBe(legA.tripId);

    // When a locked rider's train approaches meetStationId before switching onto sharedTripId,
    // keep the boarded train as approachLegs[0] so legs stay [currentTrain, sharedLeg] and
    // replanSync does not confuse the unboarded shared train with their current train.
    const meetIdx = legA.destinationStopIndex;
    const lockedAtMeet = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "A",
          origin: "RICH",
          lockedTrip: { tripId: legA.tripId, currentStopIndex: meetIdx },
        },
        { id: "B", origin: "ROCK", earliestDepartureSec: 8 * 3600 + 35 * 60 },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: 8 * 3600 + 30 * 60,
      maxTransfersPerRider: 1,
    });
    expect(lockedAtMeet).not.toBeNull();
    if (
      lockedAtMeet &&
      lockedAtMeet.kind === "nexus-board" &&
      lockedAtMeet.riders[0]!.legs[0]!.tripId !== lockedAtMeet.sharedTripId
    ) {
      const rA = lockedAtMeet.riders[0]!;
      expect(rA.legs.length).toBe(2);
      expect(rA.approachLegs[0]!.tripId).toBe(legA.tripId);
      expect(rA.approachLegs[0]!.destinationStationId).toBe(lockedAtMeet.meetStationId);
      expect(rA.sharedLeg?.tripId).toBe(lockedAtMeet.sharedTripId);

      // Nominal overlay stays SYNC_OK on replan
      expect(replanSync(realData, EMPTY_OVERLAY, lockedAtMeet).status).toBe("SYNC_OK");

      // Massive delay on legA breaks the transfer onto sharedTripId with MISSED_MEET_TRAIN
      const brokenMeet = replanSync(
        realData,
        { trips: { [legA.tripId]: { tripId: legA.tripId, delaySec: 2400 } } },
        lockedAtMeet,
      );
      expect(brokenMeet.status).toBe("BROKEN");
      if (brokenMeet.status === "BROKEN") {
        expect(brokenMeet.reasons.some((r) => r.kind === "MISSED_MEET_TRAIN")).toBe(true);
      }
    }
  });

  it("supports multi-leg shared journeys when meeting at a transfer hub (e.g. WDUB + WARM meeting at BAYF for NCON)", () => {
    const sync = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        { id: "edward", origin: "WDUB", earliestDepartureSec: 9 * 3600 },
        { id: "leon", origin: "WARM", earliestDepartureSec: 9 * 3600 },
      ],
      destination: "NCON",
      nexusHint: "BAYF",
      serviceDate,
      timeSec: 9 * 3600,
    });
    expect(sync).not.toBeNull();
    if (!sync) return;

    expect(sync.kind).toBe("nexus-board");
    expect(sync.meetStationId).toBe("BAYF");
    expect(sync.destination).toBe("NCON");

    const sharedTails = sync.riders.map((r) => {
      const tail = r.legs.slice(r.approachLegs.length);
      expect(tail.length).toBeGreaterThanOrEqual(2);
      expect(r.sharedLeg?.tripId).toBe(tail[0]!.tripId);
      expect(r.legs[r.legs.length - 1]!.destinationStationId).toBe("NCON");
      expect(r.transfers.length).toBeGreaterThanOrEqual(1);
      return tail.map((l) => l.tripId);
    });
    expect(sharedTails[0]).toEqual(sharedTails[1]);

    // Replan with no delays preserves all shared legs cleanly
    const cleanReplan = replanSync(realData, EMPTY_OVERLAY, sync);
    expect(cleanReplan.status).toBe("SYNC_OK");

    // Heavy delay on the first shared leg breaks the shared-tail transfer onto Yellow
    const firstShared = sync.riders[0]!.legs[sync.riders[0]!.approachLegs.length]!;
    const missedTailReplan = replanSync(
      realData,
      { trips: { [firstShared.tripId]: { tripId: firstShared.tripId, delaySec: 2400 } } },
      sync,
    );
    expect(missedTailReplan.status).toBe("BROKEN");
    if (missedTailReplan.status === "BROKEN") {
      expect(missedTailReplan.reasons.some((r) => r.kind === "MISSED_TRANSFER")).toBe(true);
    }
  });

  it("supports meet-asap vs fastest priority and falls back to meet-asap when fastest does not arrive earlier", () => {
    const base = createSyntheticData();
    const platforms = base.timetable.platforms;
    const pi = (id: string) => {
      const idx = platforms.indexOf(id);
      if (idx === -1) throw new Error(`Missing platform ${id}`);
      return idx;
    };

    // Route A (meet-asap at MCAR 43860, arrive EMBR 44700) vs Route B (meet later at WOAK 44220, arrive EMBR 44340)
    const buildScenario = (woakArriveEmbrSec: number): BartStaticData => ({
      ...base,
      timetable: {
        ...base.timetable,
        trips: [
          {
            id: "O-EARLY",
            routeId: "3",
            serviceId: "WD",
            directionId: 0,
            headsign: "Richmond",
            shapeId: "shp_3",
            stopTimes: [
              [pi("S50-2"), 43200, 43200] as [number, number, number],
              [pi("A50-2"), 43320, 43320] as [number, number, number],
              [pi("K30-3"), 43500, 43500] as [number, number, number],
            ],
          },
          {
            id: "Y-SLOW",
            routeId: "1",
            serviceId: "WD",
            directionId: 1,
            headsign: "Daly City",
            shapeId: "shp_1",
            stopTimes: [
              [pi("C20-1"), 43620, 43620] as [number, number, number],
              [pi("K30-4"), 43860, 43860] as [number, number, number],
              [pi("M16-1"), 44700, 44700] as [number, number, number],
            ],
          },
          {
            id: "O-LATE",
            routeId: "3",
            serviceId: "WD",
            directionId: 0,
            headsign: "Richmond",
            shapeId: "shp_3",
            stopTimes: [
              [pi("S50-2"), 43440, 43440] as [number, number, number],
              [pi("A50-2"), 43620, 43620] as [number, number, number],
            ],
          },
          {
            id: "B-FEED",
            routeId: "11",
            serviceId: "WD",
            directionId: 1,
            headsign: "Daly City",
            shapeId: "shp_11",
            stopTimes: [
              [pi("L30-1"), 43500, 43500] as [number, number, number],
              [pi("A50-1"), 43740, 43740] as [number, number, number],
              [pi("M10-1"), 43920, 43920] as [number, number, number],
            ],
          },
          {
            id: "Y-EXP",
            routeId: "1",
            serviceId: "WD",
            directionId: 1,
            headsign: "Daly City",
            shapeId: "shp_1",
            stopTimes: [
              [pi("C20-1"), 43980, 43980] as [number, number, number],
              [pi("M10-1"), 44220, 44220] as [number, number, number],
              [pi("M16-1"), woakArriveEmbrSec, woakArriveEmbrSec] as [number, number, number],
            ],
          },
        ],
      },
    });

    const fasterData = buildScenario(44340);
    const meetAsapPlan = planSync(fasterData, EMPTY_OVERLAY, {
      riders: [
        { id: "a", origin: "ROCK", earliestDepartureSec: 43200 },
        { id: "b", origin: "BERY", earliestDepartureSec: 43200 },
      ],
      destination: "EMBR",
      priority: "meet-asap",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 43200,
    });
    expect(meetAsapPlan?.meetStationId).toBe("MCAR");

    const fastestPlan = planSync(fasterData, EMPTY_OVERLAY, {
      riders: [
        { id: "a", origin: "ROCK", earliestDepartureSec: 43200 },
        { id: "b", origin: "BERY", earliestDepartureSec: 43200 },
      ],
      destination: "EMBR",
      priority: "fastest",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 43200,
    });
    expect(fastestPlan?.meetStationId).toBe("WOAK");
    expect(fastestPlan?.riders[0]?.finalArrivalSec).toBe(44340);

    // Same final arrival time (44700 === 44700): fastest mode defaults to the meet-asap route
    const tiedData = buildScenario(44700);
    const tiedFastest = planSync(tiedData, EMPTY_OVERLAY, {
      riders: [
        { id: "a", origin: "ROCK", earliestDepartureSec: 43200 },
        { id: "b", origin: "BERY", earliestDepartureSec: 43200 },
      ],
      destination: "EMBR",
      priority: "fastest",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 43200,
    });
    expect(tiedFastest?.meetStationId).toBe("MCAR");
  });

  it("keeps legs[0].tripId locked to lockedTrip when rider is locked at an origin transfer station (e.g. SFIA)", () => {
    // SFIA is a transfer station (`isTransfer: true`). When Rider 1 is locked onto a Yellow-N train at SFIA
    // (`currentStopIndex === 0`), planSync must keep Rider 1 on that Yellow-N train and NEVER bypass it via
    // an anchor transfer at SFIA onto Red-N.
    const idx = getTransitIndex(realData);
    const sfiaTimeSec = 14 * 3600 + 50 * 60;
    const tripsFromSfia = realData.timetable.trips.filter((t) => {
      const stop = t.stopTimes.find(([pi]) => idx.platformByIndex[pi]?.stationId === "SFIA");
      return stop && stop[2] >= sfiaTimeSec && stop[0] !== t.stopTimes[t.stopTimes.length - 1]?.[0];
    });
    // Pick a Yellow line trip starting/serving SFIA near 14:50
    const sfiaYellow = tripsFromSfia.find(
      (t) =>
        (idx.routeById.get(t.routeId)?.lineId === "yellow" || t.headsign.includes("Antioch")) &&
        t.stopTimes.findIndex(([pi]) => idx.platformByIndex[pi]?.stationId === "SFIA") <
          t.stopTimes.length - 1,
    );
    const candidateTrip = sfiaYellow ?? tripsFromSfia[0]!;
    expect(candidateTrip).toBeDefined();

    const sfiaStopIdx = candidateTrip.stopTimes.findIndex(
      ([pi]) => idx.platformByIndex[pi]?.stationId === "SFIA",
    );
    const startIdx = sfiaStopIdx >= 0 ? sfiaStopIdx : 0;
    const lockedDepartureSec = candidateTrip.stopTimes[startIdx]![2];

    const lockedPlan = planSync(realData, EMPTY_OVERLAY, {
      riders: [
        {
          id: "r1",
          origin: "SFIA",
          lockedTrip: { tripId: candidateTrip.id, currentStopIndex: startIdx },
        },
        { id: "r2", origin: "DBRK" },
      ],
      destination: "CAST",
      serviceDate,
      timeSec: lockedDepartureSec + 60,
    });
    expect(lockedPlan).not.toBeNull();
    const r1Plan = lockedPlan!.riders.find((r) => r.riderId === "r1")!;
    expect(r1Plan.legs.length).toBeGreaterThanOrEqual(1);
    expect(r1Plan.legs[0]!.tripId).toBe(candidateTrip.id);
    expect(r1Plan.legs[0]!.originStationId).toBe("SFIA");
  });

  it("populates transferMarginSec/risk, leg isLastTrain, and nextBackupMeetTimeSec on syncs (T-35)", () => {
    const data = createSyntheticData();
    // Mid-morning cross-branch sync: has both transfers and a later backup sync (+15 min)
    const sync = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "RICH" },
        { id: "B", origin: "DUBL" },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28_800,
    });
    expect(sync).not.toBeNull();
    expect(sync!.nextBackupMeetTimeSec).not.toBeNull();
    expect(sync!.nextBackupMeetTimeSec!).toBeGreaterThan(sync!.meetTimeSec);
    const riderA = sync!.riders[0]!;
    expect(riderA.transfers.length).toBeGreaterThanOrEqual(1);
    expect(riderA.transfers[0]!.transferMarginSec).toBe(riderA.transfers[0]!.marginSec);
    expect(["comfortable", "tight", "at-risk"]).toContain(riderA.transfers[0]!.risk);
    expect(riderA.legs.every((l) => l.isLastTrain === false)).toBe(true);

    // Last train of synthetic day (h=16, 39600 at ROCK / 39960 at DUBL) -> isLastTrain true & no backup sync
    const lastSync = planSync(data, EMPTY_OVERLAY, {
      riders: [
        { id: "A", origin: "ROCK" },
        { id: "B", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 39_600,
    });
    expect(lastSync).not.toBeNull();
    expect(lastSync!.riders[0]!.legs[0]!.isLastTrain).toBe(true);
    expect(lastSync!.nextBackupMeetTimeSec).toBeNull();
  });
});
