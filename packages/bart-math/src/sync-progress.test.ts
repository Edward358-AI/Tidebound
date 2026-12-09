import { describe, expect, it } from "vitest";

import { getTransitIndex, getTripDestinationName } from "./index-data";
import { planTrip } from "./planner";
import { planSync } from "./sync";
import {
  buildLockedTripsForRiders,
  deriveMissedStopRecovery,
  evaluateRiderProgressTick,
  findOverrideTrainCandidates,
  formatCarPosition,
  hasLegStartedDeparting,
  hasSkippedTripDeparted,
  isGhostUnconfirmedLeg,
  MANUAL_TRAIN_OVERRIDE_LOOKAHEAD_SEC,
  MANUAL_TRAIN_OVERRIDE_LOOKBACK_SEC,
  QUIET_ARRIVAL_AFTER_SEC,
  type SyncRiderProgressState,
} from "./sync-progress";
import { findActiveServiceDate, getRealBartStaticData } from "./test-fixtures";
import { EMPTY_OVERLAY } from "./types";

describe("sync-progress state machine & recovery helpers", () => {
  const staticData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(staticData);
  const morningSec = 8 * 3600 + 30 * 60;

  it("progresses through WAITING -> BOARDING_PROMPT -> BOARDED -> ARRIVAL_PROMPT -> LIKELY_ARRIVED", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
    });
    expect(itin).not.toBeNull();
    const leg = itin!.riders[0]!.legs[0]!;

    let state: SyncRiderProgressState = {
      id: "r1",
      origin: "ROCK",
      activeLegIndex: 0,
      progress: "WAITING",
      boardedTripId: null,
      progressUpdatedAtMs: 1_000,
    };

    // 11 min before departure -> remains WAITING
    const rEarly = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, state, {
      nowMs: 1_500,
      clock: { serviceDate, timeSec: leg.departureSec - 660 },
      feedsFresh: false,
    });
    expect(rEarly.changed).toBe(false);
    expect(rEarly.next.progress).toBe("WAITING");

    // 9 min before departure -> BOARDING_PROMPT + BOARDING_10M push hint
    const rPrompt = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, state, {
      nowMs: 2_000,
      clock: { serviceDate, timeSec: leg.departureSec - 540 },
      feedsFresh: false,
    });
    expect(rPrompt.changed).toBe(true);
    expect(rPrompt.next.progress).toBe("BOARDING_PROMPT");
    expect(rPrompt.pushHint).toBe("BOARDING_10M");
    state = { ...rPrompt.next, progress: "BOARDED", boardedTripId: leg.tripId };

    // Mid-trip -> liveTrainStatus attached
    const midSec = Math.round((leg.departureSec + leg.arrivalSec) / 2);
    const rLive = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, state, {
      nowMs: 3_000,
      clock: { serviceDate, timeSec: midSec },
      feedsFresh: false,
    });
    expect(rLive.changed).toBe(true);
    expect(rLive.next.liveTrainStatus?.tripId).toBe(leg.tripId);
    state = rLive.next;

    // Final leg at T - 3 min before arrival -> ARRIVAL_PROMPT
    const rArr = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, state, {
      nowMs: 4_000,
      clock: { serviceDate, timeSec: leg.arrivalSec - 180 },
      feedsFresh: false,
    });
    expect(rArr.changed).toBe(true);
    expect(rArr.next.progress).toBe("ARRIVAL_PROMPT");
    state = rArr.next;

    // Quiet completion at T + 6 min -> LIKELY_ARRIVED with undo window
    const rQuiet = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, state, {
      nowMs: 5_000,
      clock: { serviceDate, timeSec: leg.arrivalSec + 360 },
      feedsFresh: false,
    });
    expect(rQuiet.changed).toBe(true);
    expect(rQuiet.next.progress).toBe("LIKELY_ARRIVED");
    expect(rQuiet.next.undoDeadlineMs).toBeGreaterThan(5_000);
  });

  it("auto-advances transfer leg when boarded train arrives and handles ASSUMED_MISSED + grace expiry", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "RICH" },
        { id: "r2", origin: "DUBL" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
    });
    expect(itin).not.toBeNull();
    const rider1 = itin!.riders[0]!;
    const leg0 = rider1.legs[0]!;

    // 1. ASSUMED_MISSED + grace expiry
    const assumedRes = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin!,
      {
        id: "r1",
        origin: "RICH",
        activeLegIndex: 0,
        progress: "BOARDING_PROMPT",
        boardedTripId: null,
        progressUpdatedAtMs: 1_000,
      },
      {
        nowMs: 100_000,
        clock: { serviceDate, timeSec: leg0.departureSec + 130 },
        feedsFresh: false,
      },
    );
    expect(assumedRes.next.progress).toBe("ASSUMED_MISSED");
    expect(assumedRes.triggerStandby).toMatchObject({ missedTripId: leg0.tripId });

    const committedRes = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin!,
      assumedRes.next,
      {
        nowMs: 180_000,
        clock: { serviceDate, timeSec: leg0.departureSec + 210 },
        feedsFresh: false,
      },
    );
    expect(committedRes.next.progress).toBe("MISSED");
    expect(committedRes.triggerAutoMissCommit).toMatchObject({ missedTripId: leg0.tripId });

    // 2. Multi-leg transfer auto-advance when boarded on first leg
    if (rider1.legs.length >= 2) {
      const adv = evaluateRiderProgressTick(
        staticData,
        EMPTY_OVERLAY,
        itin!,
        {
          id: "r1",
          origin: "RICH",
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: leg0.tripId,
          progressUpdatedAtMs: 1_000,
        },
        {
          nowMs: 50_000,
          clock: { serviceDate, timeSec: leg0.arrivalSec + 45 },
          feedsFresh: false,
        },
      );
      expect(adv.changed).toBe(true);
      expect(adv.next.activeLegIndex).toBe(1);
    }
  });

  it("detects unconfirmed ghost legs, builds locked trips, and computes overshoot return train", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
    });
    expect(itin).not.toBeNull();
    const leg = itin!.riders[0]!.legs[0]!;

    // Ghost detection when overlay has live updates for OTHER trips, ETD at origin has no matching train
    const ghost = isGhostUnconfirmedLeg(
      staticData,
      { trips: { "SOME-OTHER-TRIP": { tripId: "SOME-OTHER-TRIP", delaySec: 0 } } },
      [{ minutes: 2, isLeaving: false, platformCode: leg.originPlatformCode, lineId: "blue" }],
      leg,
      { serviceDate, timeSec: leg.departureSec - 600 },
      true,
      true,
    );
    expect(ghost).toBe(true);

    // Not ghost if TripUpdate exists for this trip
    expect(
      isGhostUnconfirmedLeg(
        staticData,
        { trips: { [leg.tripId]: { tripId: leg.tripId, delaySec: 0 } } },
        [],
        leg,
        { serviceDate, timeSec: leg.departureSec - 600 },
        true,
        true,
      ),
    ).toBe(false);

    // buildLockedTripsForRiders extracts currentStopIndex for BOARDED riders
    const locked = buildLockedTripsForRiders(
      staticData,
      EMPTY_OVERLAY,
      [
        { id: "r1", origin: "ROCK", progress: "BOARDED", boardedTripId: leg.tripId },
        { id: "r2", origin: "19TH", progress: "WAITING", boardedTripId: null },
      ],
      { serviceDate, timeSec: leg.departureSec + 60 },
    );
    expect(locked[0]?.lockedTrip?.tripId).toBe(leg.tripId);
    expect(locked[1]?.lockedTrip).toBeUndefined();

    // Early BOARDED tap before train reaches rider's origin clamps stopIndex >= originStopIndex
    const earlyLocked = buildLockedTripsForRiders(
      staticData,
      EMPTY_OVERLAY,
      [{ id: "r2", origin: itin!.meetStationId, progress: "BOARDED", boardedTripId: leg.tripId }],
      { serviceDate, timeSec: leg.departureSec - 300 },
    );
    const trip = getTransitIndex(staticData).tripById.get(leg.tripId)!;
    const idx = getTransitIndex(staticData);
    const expectedMinStopIdx = trip.stopTimes.findIndex(
      ([pi]) => idx.platformByIndex[pi]?.stationId === itin!.meetStationId,
    );
    expect(earlyLocked[0]?.lockedTrip?.currentStopIndex).toBeGreaterThanOrEqual(expectedMinStopIdx);

    expect(formatCarPosition({ mode: "zone", value: "front" })).toBe("Front car");
    expect(formatCarPosition({ mode: "zone", value: "middle" })).toBe("Middle car");
    expect(formatCarPosition({ mode: "zone", value: "back" })).toBe("Back car");
    expect(formatCarPosition({ mode: "car", car: 3, totalCars: 8 })).toBe("Car 3 of 8");

    // deriveMissedStopRecovery from EMBR while riding past EMBR toward MONT/POWL
    const index = getTransitIndex(staticData);
    const rawTrip = index.tripById.get(leg.tripId)!;
    const embrStop = rawTrip.stopTimes.find(
      ([pi]) => index.platformByIndex[pi]?.stationId === "EMBR",
    );
    if (embrStop) {
      const recovery = deriveMissedStopRecovery(staticData, EMPTY_OVERLAY, leg.tripId, "EMBR", {
        serviceDate,
        timeSec: embrStop[1] + 40,
      });
      expect(recovery).not.toBeNull();
      expect(recovery!.overshootStationId).not.toBe("EMBR");
      expect(recovery!.targetStationId).toBe("EMBR");
    }
  });

  it("prompts 10 min before transfer departure with TRANSFER_10M and auto-misses +4 min later", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "DUBL" },
        { id: "r2", origin: "RICH" },
      ],
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
    });
    expect(itin).not.toBeNull();
    const multiRider = itin!.riders.find((rp) => rp.legs.length >= 2);
    expect(multiRider).toBeDefined();
    const leg0 = multiRider!.legs[0]!;
    const leg1 = multiRider!.legs[1]!;

    // At T-12m before leg1 (assuming still mid-leg0), should NOT prompt transfer yet
    if (leg1.departureSec - 12 * 60 < leg0.arrivalSec) {
      const earlyCheck = evaluateRiderProgressTick(
        staticData,
        EMPTY_OVERLAY,
        itin!,
        {
          id: multiRider!.riderId,
          origin: multiRider!.origin,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: leg0.tripId,
          progressUpdatedAtMs: 1_000,
        },
        {
          nowMs: 10_000,
          clock: { serviceDate, timeSec: leg1.departureSec - 12 * 60 },
          feedsFresh: false,
        },
      );
      expect(earlyCheck.next.activeLegIndex).toBe(0);
      expect(earlyCheck.next.progress).toBe("BOARDED");
    }

    // At T-9m before leg1 while still mid-Leg 0 -> stays BOARDED on activeLegIndex 0
    if (leg1.departureSec - 9 * 60 < leg0.arrivalSec - 30) {
      const stillOnLeg0 = evaluateRiderProgressTick(
        staticData,
        EMPTY_OVERLAY,
        itin!,
        {
          id: multiRider!.riderId,
          origin: multiRider!.origin,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: leg0.tripId,
          progressUpdatedAtMs: 1_000,
        },
        {
          nowMs: 15_000,
          clock: { serviceDate, timeSec: leg1.departureSec - 9 * 60 },
          feedsFresh: false,
        },
      );
      expect(stillOnLeg0.next.activeLegIndex).toBe(0);
      expect(stillOnLeg0.next.progress).toBe("BOARDED");
      expect(stillOnLeg0.next.boardedTripId).toBe(leg0.tripId);
    }

    // Once Leg 0 reaches transfer station inside T-10m -> advances to activeLegIndex 1 with BOARDING_PROMPT + TRANSFER_10M push
    const promptRes = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin!,
      {
        id: multiRider!.riderId,
        origin: multiRider!.origin,
        activeLegIndex: 0,
        progress: "BOARDED",
        boardedTripId: leg0.tripId,
        progressUpdatedAtMs: 1_000,
      },
      {
        nowMs: 20_000,
        clock: { serviceDate, timeSec: Math.max(leg0.arrivalSec + 35, leg1.departureSec - 9 * 60) },
        feedsFresh: false,
      },
    );
    expect(promptRes.changed).toBe(true);
    expect(promptRes.next.activeLegIndex).toBe(1);
    expect(promptRes.next.progress).toBe("BOARDING_PROMPT");
    expect(promptRes.next.boardedTripId).toBeNull();
    expect(promptRes.pushHint).toBe("TRANSFER_10M");

    // +130s and +230s after transfer departure -> still within 4-minute transfer buffer
    for (const offsetSec of [130, 230]) {
      const withinBuffer = evaluateRiderProgressTick(
        staticData,
        EMPTY_OVERLAY,
        itin!,
        promptRes.next,
        {
          nowMs: 80_000,
          clock: { serviceDate, timeSec: leg1.departureSec + offsetSec },
          feedsFresh: false,
        },
      );
      expect(withinBuffer.changed).toBe(false);
      expect(withinBuffer.next.progress).toBe("BOARDING_PROMPT");
    }

    // +250s (> 4 min) after leg1 departure without Boarding -> ASSUMED_MISSED -> MISSED after grace
    const assumedRes = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, promptRes.next, {
      nowMs: 100_000,
      clock: { serviceDate, timeSec: leg1.departureSec + 250 },
      feedsFresh: false,
    });
    expect(assumedRes.next.progress).toBe("ASSUMED_MISSED");
    expect(assumedRes.triggerStandby).toMatchObject({ missedTripId: leg1.tripId });

    const commitRes = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, assumedRes.next, {
      nowMs: 180_000,
      clock: { serviceDate, timeSec: leg1.departureSec + 330 },
      feedsFresh: false,
    });
    expect(commitRes.next.progress).toBe("MISSED");
    expect(commitRes.triggerAutoMissCommit).toMatchObject({ missedTripId: leg1.tripId });
  });

  it("auto-resets Catch next train after the skipped train's live departure or at T-10m", () => {
    const eveningSec = 21 * 3600 + 30 * 60;
    const firstItin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK" },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: eveningSec,
    });
    expect(firstItin).not.toBeNull();
    const firstLeg = firstItin!.riders[0]!.legs[0]!;

    const nextItin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK", earliestDepartureSec: firstLeg.departureSec + 1 },
        { id: "r2", origin: "19TH" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: eveningSec,
    });
    expect(nextItin).not.toBeNull();
    const nextLeg = nextItin!.riders[0]!.legs[0]!;
    expect(nextLeg.tripId).not.toBe(firstLeg.tripId);

    const skippedState: SyncRiderProgressState = {
      id: "r1",
      origin: "ROCK",
      earliestDepartureSec: firstLeg.departureSec + 1,
      skippedTripId: firstLeg.tripId,
      skippedOriginStationId: firstLeg.originStationId,
      skippedDepartureSec: firstLeg.departureSec,
      activeLegIndex: 0,
      progress: "WAITING",
      boardedTripId: null,
      progressUpdatedAtMs: 1_000,
    };

    // Delayed skipped train (+4 min) has NOT departed at scheduled dep + 3 min -> keep skip lock
    const delayedOverlay = {
      trips: { [firstLeg.tripId]: { tripId: firstLeg.tripId, delaySec: 240 } },
    };
    expect(
      hasSkippedTripDeparted(
        staticData,
        delayedOverlay,
        firstLeg.tripId,
        firstLeg.originStationId,
        firstLeg.departureSec,
        {
          nowMs: 2_000,
          clock: { serviceDate, timeSec: firstLeg.departureSec + 180 },
          feedsFresh: false,
        },
      ),
    ).toBe(false);

    const heldWhileDelayed = evaluateRiderProgressTick(
      staticData,
      delayedOverlay,
      nextItin!,
      skippedState,
      {
        nowMs: 2_000,
        clock: { serviceDate, timeSec: firstLeg.departureSec + 180 },
        feedsFresh: false,
      },
    );
    expect(heldWhileDelayed.changed).toBe(false);
    expect(heldWhileDelayed.next.skippedTripId).toBe(firstLeg.tripId);

    // Once delayed skipped train actually leaves (live dep + 130s) -> silently clear skip state
    const afterLiveDepartureSec = firstLeg.departureSec + 240 + 130;
    expect(afterLiveDepartureSec).toBeLessThan(nextLeg.departureSec - 600);
    const clearedAfterDep = evaluateRiderProgressTick(
      staticData,
      delayedOverlay,
      nextItin!,
      skippedState,
      {
        nowMs: 3_000,
        clock: { serviceDate, timeSec: afterLiveDepartureSec },
        feedsFresh: false,
      },
    );
    expect(clearedAfterDep.changed).toBe(true);
    expect(clearedAfterDep.pushHint).toBeUndefined();
    expect(clearedAfterDep.next.progress).toBe("WAITING");
    expect(clearedAfterDep.next.skippedTripId).toBeNull();
    expect(clearedAfterDep.next.earliestDepartureSec).toBeUndefined();

    // Also clears silently when the new leg enters BOARDING_PROMPT (<= 10 min before nextLeg)
    const promptCleared = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      nextItin!,
      skippedState,
      {
        nowMs: 4_000,
        clock: { serviceDate, timeSec: nextLeg.departureSec - 540 },
        feedsFresh: false,
      },
    );
    expect(promptCleared.changed).toBe(true);
    expect(promptCleared.pushHint).toBe("BOARDING_10M");
    expect(promptCleared.next.progress).toBe("BOARDING_PROMPT");
    expect(promptCleared.next.skippedTripId).toBeNull();
    expect(promptCleared.next.earliestDepartureSec).toBeUndefined();
  });

  it("detects strict tripId Leaving vs shared-platform imposters, latches departedLegTripId, and keeps previousBoardedTripId on transfer", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "DUBL" },
        { id: "r2", origin: "ROCK" },
      ],
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
    });
    expect(itin).not.toBeNull();
    const index = getTransitIndex(staticData);

    // Find a multi-leg rider (e.g., DUBL -> BAYF/MCAR transfer -> SFIA) and inspect shared-station vs terminal departure
    const multiRider = itin!.riders.find((rp) => rp.legs.length >= 2);
    expect(multiRider).toBeDefined();
    const leg0 = multiRider!.legs[0]!;
    const leg1 = multiRider!.legs[1]!;

    const leg0Trip = index.tripById.get(leg0.tripId)!;
    const leg0TermId = index.platformByIndex[leg0Trip.stopTimes.at(-1)![0]]!.stationId;

    // 1. Live ETD at origin says 3 min (isLeaving: false) -> NOT departing
    expect(
      hasLegStartedDeparting(
        staticData,
        EMPTY_OVERLAY,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: leg0.originPlatformCode,
            lineId: leg0.lineId,
            destinationStationId: leg0TermId,
          },
        ],
        leg0,
        {
          nowMs: 1_000,
          clock: { serviceDate, timeSec: leg0.departureSec - 180 },
          hasLiveEtd: true,
          feedsFresh: true,
        },
      ),
    ).toBe(false);

    // 2. Shared-station imposter: a DIFFERENT earlier trip on the same line/platform is Leaving while leg1 is 6 min away
    expect(
      hasLegStartedDeparting(
        staticData,
        EMPTY_OVERLAY,
        [
          {
            minutes: 0,
            isLeaving: true,
            platformCode: leg1.originPlatformCode,
            lineId: leg1.lineId,
          },
          {
            minutes: 6,
            isLeaving: false,
            platformCode: leg1.originPlatformCode,
            lineId: leg1.lineId,
          },
        ],
        leg1,
        {
          nowMs: 2_000,
          clock: { serviceDate, timeSec: leg1.departureSec - 360 },
          hasLiveEtd: true,
          feedsFresh: true,
        },
      ),
    ).toBe(false);

    // 3. Matching tripId is Leaving (minutes: 0) -> returns true
    const leg1Trip = index.tripById.get(leg1.tripId)!;
    const leg1TermId = index.platformByIndex[leg1Trip.stopTimes.at(-1)![0]]!.stationId;
    expect(
      hasLegStartedDeparting(
        staticData,
        EMPTY_OVERLAY,
        [
          {
            minutes: 0,
            isLeaving: true,
            platformCode: leg1.originPlatformCode,
            lineId: leg1.lineId,
            destinationStationId: leg1TermId,
          },
        ],
        leg1,
        {
          nowMs: 3_000,
          clock: { serviceDate, timeSec: leg1.departureSec },
          hasLiveEtd: true,
          feedsFresh: true,
        },
      ),
    ).toBe(true);

    // 4. Stale/offline fallback: false before scheduled dep, true at scheduled dep
    expect(
      hasLegStartedDeparting(staticData, EMPTY_OVERLAY, undefined, leg0, {
        nowMs: 4_000,
        clock: { serviceDate, timeSec: leg0.departureSec - 10 },
        feedsFresh: false,
      }),
    ).toBe(false);
    expect(
      hasLegStartedDeparting(staticData, EMPTY_OVERLAY, undefined, leg0, {
        nowMs: 5_000,
        clock: { serviceDate, timeSec: leg0.departureSec },
        feedsFresh: false,
      }),
    ).toBe(true);

    // 5. Early BOARDED keeps departedLegTripId null before Leaving, latches once Leaving fires, stays latched after ETD clears
    const earlyBoarded: SyncRiderProgressState = {
      id: multiRider!.riderId,
      origin: multiRider!.origin,
      activeLegIndex: 0,
      progress: "BOARDED",
      boardedTripId: leg0.tripId,
      departedLegTripId: null,
      progressUpdatedAtMs: 1_000,
    };
    const beforeLeave = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, earlyBoarded, {
      nowMs: 2_000,
      clock: { serviceDate, timeSec: leg0.departureSec - 180 },
      etdAtOrigin: [
        {
          minutes: 3,
          isLeaving: false,
          platformCode: leg0.originPlatformCode,
          lineId: leg0.lineId,
          destinationStationId: leg0TermId,
        },
      ],
      hasLiveEtd: true,
      feedsFresh: true,
    });
    expect(beforeLeave.next.departedLegTripId ?? null).toBeNull();

    const leavingTick = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin!,
      beforeLeave.next,
      {
        nowMs: 3_000,
        clock: { serviceDate, timeSec: leg0.departureSec },
        etdAtOrigin: [
          {
            minutes: 0,
            isLeaving: true,
            platformCode: leg0.originPlatformCode,
            lineId: leg0.lineId,
            destinationStationId: leg0TermId,
          },
        ],
        hasLiveEtd: true,
        feedsFresh: true,
      },
    );
    expect(leavingTick.changed).toBe(true);
    expect(leavingTick.next.departedLegTripId).toBe(leg0.tripId);

    // Next poll drops isLeaving ETD -> departedLegTripId MUST stay latched
    const midBlockTick = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin!,
      leavingTick.next,
      {
        nowMs: 13_000,
        clock: { serviceDate, timeSec: leg0.departureSec + 20 },
        etdAtOrigin: [],
        hasLiveEtd: true,
        feedsFresh: true,
      },
    );
    expect(midBlockTick.next.departedLegTripId).toBe(leg0.tripId);

    // 6. Transfer handoff preserves previousBoardedTripId = leg0.tripId and clears departedLegTripId
    const handoff = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin!, midBlockTick.next, {
      nowMs: 50_000,
      clock: { serviceDate, timeSec: leg0.arrivalSec + 35 },
      feedsFresh: false,
    });
    expect(handoff.changed).toBe(true);
    expect(handoff.next.activeLegIndex).toBe(1);
    expect(handoff.next.boardedTripId).toBeNull();
    expect(handoff.next.departedLegTripId).toBeNull();
    expect(handoff.next.previousBoardedTripId).toBe(leg0.tripId);
    expect(handoff.next.undoDeadlineMs).toBeGreaterThan(50_000);
  });

  it("findOverrideTrainCandidates lists [-15m, +15m] departures, excludes terminated/skipped/canceled trips, and flags planned leg", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "SFIA" },
        { id: "r2", origin: "DBRK" },
      ],
      destination: "CAST",
      serviceDate,
      timeSec: 14 * 3600 + 50 * 60,
    });
    expect(itin).not.toBeNull();
    const plannedLeg = itin!.riders[0]!.legs[0]!;
    const idx = getTransitIndex(staticData);

    // Find a trip departing SFIA a few minutes BEFORE plannedLeg.departureSec (or near morningSec at ROCK)
    const rockTrips = findOverrideTrainCandidates(staticData, EMPTY_OVERLAY, {
      stationId: "ROCK",
      clock: { serviceDate, timeSec: morningSec },
    });
    expect(rockTrips.length).toBeGreaterThan(0);
    for (let i = 0; i < rockTrips.length; i++) {
      const c = rockTrips[i]!;
      expect(c.deltaSec).toBeGreaterThanOrEqual(-MANUAL_TRAIN_OVERRIDE_LOOKBACK_SEC);
      expect(c.deltaSec).toBeLessThanOrEqual(MANUAL_TRAIN_OVERRIDE_LOOKAHEAD_SEC);
      // Never returns a trip terminating at ROCK
      const raw = idx.tripById.get(c.tripId)!;
      const lastStn = idx.platformByIndex[raw.stopTimes[raw.stopTimes.length - 1]![0]]?.stationId;
      expect(lastStn).not.toBe("ROCK");
      // Uses clean terminal station name instead of raw GTFS corridor string
      expect(c.headsign).toBe(getTripDestinationName(raw, idx));
      expect(c.headsign).not.toContain("OAK Airport / ");
      expect(c.headsign).not.toContain("SF / OAK Airport");
      if (i > 0) {
        expect(Math.abs(c.deltaSec)).toBeGreaterThanOrEqual(Math.abs(rockTrips[i - 1]!.deltaSec));
      }
    }

    // Just after plannedLeg leaves SFIA, it remains selectable (deltaSec < 0) while still en route
    const justLeft = findOverrideTrainCandidates(staticData, EMPTY_OVERLAY, {
      stationId: plannedLeg.originStationId,
      clock: { serviceDate, timeSec: plannedLeg.departureSec + 120 },
      plannedTripId: plannedLeg.tripId,
    });
    const matched = justLeft.find((c) => c.tripId === plannedLeg.tripId);
    expect(matched).toBeDefined();
    expect(matched!.deltaSec).toBe(-120);
    expect(matched!.isPlannedLeg).toBe(true);

    // Canceled or skipped trip is excluded
    const canceled = findOverrideTrainCandidates(
      staticData,
      {
        trips: {
          [plannedLeg.tripId]: { tripId: plannedLeg.tripId, canceled: true },
        },
      },
      {
        stationId: plannedLeg.originStationId,
        clock: { serviceDate, timeSec: plannedLeg.departureSec + 120 },
      },
    );
    expect(canceled.some((c) => c.tripId === plannedLeg.tripId)).toBe(false);

    const skipped = findOverrideTrainCandidates(
      staticData,
      {
        trips: {
          [plannedLeg.tripId]: {
            tripId: plannedLeg.tripId,
            stopTimeUpdates: [{ stopIndex: plannedLeg.originStopIndex, skipped: true }],
          },
        },
      },
      {
        stationId: plannedLeg.originStationId,
        clock: { serviceDate, timeSec: plannedLeg.departureSec + 120 },
      },
    );
    expect(skipped.some((c) => c.tripId === plannedLeg.tripId)).toBe(false);

    // Terminus check: ANTC southbound trains start at ANTC, ANTC northbound terminate at ANTC
    const antcAtMorning = findOverrideTrainCandidates(staticData, EMPTY_OVERLAY, {
      stationId: "ANTC",
      clock: { serviceDate, timeSec: morningSec },
    });
    for (const c of antcAtMorning) {
      const raw = idx.tripById.get(c.tripId)!;
      const lastStn = idx.platformByIndex[raw.stopTimes[raw.stopTimes.length - 1]![0]]?.stationId;
      expect(lastStn).not.toBe("ANTC");
    }
  });

  it("does not latch departure on ETD Leaving while GTFS-RT shows the train still approaching the origin station", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "MCAR" },
        { id: "r2", origin: "12TH" },
      ],
      destination: "ASHB",
      serviceDate,
      timeSec: morningSec,
    })!;
    const leg = itin.riders[0]!.legs[0]!;
    const idx = getTransitIndex(staticData);
    const rawTrip = idx.tripById.get(leg.tripId)!;
    const lastStop = rawTrip.stopTimes[rawTrip.stopTimes.length - 1]!;
    const destTermId = idx.platformByIndex[lastStop[0]]!.stationId;

    // Train is still IN_TRANSIT approaching MCAR (~90s before departure, >45s dwell), even though ETD already flashes Leaving.
    const inboundClock = { serviceDate, timeSec: leg.departureSec - 90 };
    const overlay = {
      trips: {
        [leg.tripId]: {
          tripId: leg.tripId,
          serviceDate,
          stopTimeUpdates: [{ stopIndex: leg.originStopIndex, delaySec: 0 }],
        },
      },
    };
    const leavingEtd = [
      {
        minutes: 0,
        isLeaving: true,
        platformCode: leg.originPlatformCode,
        lineId: leg.lineId,
        destinationStationId: destTermId,
      },
    ];
    expect(
      hasLegStartedDeparting(staticData, overlay, leavingEtd, leg, {
        nowMs: 1_000,
        clock: inboundClock,
        hasLiveEtd: true,
        feedsFresh: true,
      }),
    ).toBe(false);

    // Once at/within 10s of MCAR departure, ETD Leaving latches cleanly
    expect(
      hasLegStartedDeparting(staticData, overlay, leavingEtd, leg, {
        nowMs: 36_000,
        clock: { serviceDate, timeSec: leg.departureSec - 10 },
        hasLiveEtd: true,
        feedsFresh: true,
      }),
    ).toBe(true);
  });

  it("refreshes MISSED_STOP liveTrainStatus, clears it when the train ends, and auto-exits after recovery arrival or quiet timeout", () => {
    const itin = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "DUBL" },
        { id: "r2", origin: "RICH" },
      ],
      destination: "SFIA",
      serviceDate,
      timeSec: morningSec,
    })!;
    const multiRider = itin.riders.find((rp) => rp.legs.length >= 2)!;
    const leg0 = multiRider.legs[0]!;
    const idx = getTransitIndex(staticData);
    const leg0Trip = idx.tripById.get(leg0.tripId)!;
    const leg0LastArr = leg0Trip.stopTimes[leg0Trip.stopTimes.length - 1]![1];

    const recovery = deriveMissedStopRecovery(
      staticData,
      EMPTY_OVERLAY,
      leg0.tripId,
      leg0.destinationStationId,
      { serviceDate, timeSec: leg0.arrivalSec + 30 },
    )!;
    expect(recovery).not.toBeNull();

    // 1. While train is still running downstream of transfer stop, liveTrainStatus stays updated
    const missedState: SyncRiderProgressState = {
      id: multiRider.riderId,
      origin: multiRider.origin,
      activeLegIndex: 0,
      progress: "MISSED_STOP",
      boardedTripId: leg0.tripId,
      departedLegTripId: leg0.tripId,
      progressUpdatedAtMs: 10_000,
      missedStopRecovery: recovery,
      liveTrainStatus: {
        tripId: leg0.tripId,
        lineId: leg0.lineId,
        headsign: leg0.headsign,
        status: "IN_TRANSIT",
        nextStationId: leg0.destinationStationId,
        etaNextSec: 120,
        delaySec: 0,
        trainLength: 8,
      },
    };
    const midTick = evaluateRiderProgressTick(staticData, EMPTY_OVERLAY, itin, missedState, {
      nowMs: 20_000,
      clock: { serviceDate, timeSec: leg0.arrivalSec + 90 },
      feedsFresh: false,
    });
    expect(midTick.changed).toBe(true);
    expect(midTick.next.progress).toBe("MISSED_STOP");
    expect(midTick.next.liveTrainStatus?.trainLength).toBe(8);
    expect(midTick.next.liveTrainStatus?.tripId).toBe(leg0.tripId);
    expect(midTick.next.liveTrainStatus?.etaNextSec).not.toBe(120);

    // 2. Once overshot train ends its run (before recovery arrival), liveTrainStatus clears to null
    const afterTrainEnds = Math.max(leg0LastArr + 120, recovery.arrivalSec - 30);
    if (afterTrainEnds < recovery.arrivalSec + 180) {
      const deadTrainTick = evaluateRiderProgressTick(
        staticData,
        EMPTY_OVERLAY,
        itin,
        midTick.next,
        {
          nowMs: 30_000,
          clock: { serviceDate, timeSec: afterTrainEnds },
          feedsFresh: false,
        },
      );
      expect(deadTrainTick.next.progress).toBe("MISSED_STOP");
      expect(deadTrainTick.next.liveTrainStatus).toBeNull();
    }

    // 3. Past recovery arrival + grace -> transfer-leg MISSED_STOP auto-exits to WAITING on next leg
    const timedOutTransfer = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin,
      midTick.next,
      {
        nowMs: 90_000,
        clock: { serviceDate, timeSec: recovery.arrivalSec + 200 },
        feedsFresh: false,
      },
    );
    expect(timedOutTransfer.changed).toBe(true);
    expect(timedOutTransfer.next.activeLegIndex).toBe(1);
    expect(timedOutTransfer.next.origin).toBe(recovery.targetStationId);
    expect(timedOutTransfer.next.progress).toBe("WAITING");
    expect(timedOutTransfer.next.boardedTripId).toBeNull();
    expect(timedOutTransfer.next.missedStopRecovery).toBeNull();
    expect(timedOutTransfer.next.liveTrainStatus).toBeNull();

    // 4. Final-leg MISSED_STOP past recovery arrival -> auto-exits to LIKELY_ARRIVED
    const singleLegRider = itin.riders.find((rp) => rp.legs.length >= 1)!;
    const singleLastIdx = singleLegRider.legs.length - 1;
    const singleFinalLeg = singleLegRider.legs[singleLastIdx]!;
    const finalTimeout = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin,
      {
        id: singleLegRider.riderId,
        origin: singleLegRider.origin,
        activeLegIndex: singleLastIdx,
        progress: "MISSED_STOP",
        boardedTripId: singleFinalLeg.tripId,
        departedLegTripId: singleFinalLeg.tripId,
        progressUpdatedAtMs: 10_000,
        missedStopRecovery: {
          ...recovery,
          targetStationId: singleFinalLeg.destinationStationId,
          arrivalSec: singleFinalLeg.arrivalSec + 300,
        },
      },
      {
        nowMs: 120_000,
        clock: { serviceDate, timeSec: singleFinalLeg.arrivalSec + 500 },
        feedsFresh: false,
      },
    );
    expect(finalTimeout.changed).toBe(true);
    expect(finalTimeout.next.progress).toBe("LIKELY_ARRIVED");
    expect(finalTimeout.next.boardedTripId).toBeNull();
    expect(finalTimeout.next.missedStopRecovery).toBeNull();

    // 5. Null missedStopRecovery exits once overshot train left feed and quiet window elapsed
    const nullRecExit = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      itin,
      {
        id: multiRider.riderId,
        origin: multiRider.origin,
        activeLegIndex: 0,
        progress: "MISSED_STOP",
        boardedTripId: leg0.tripId,
        progressUpdatedAtMs: 10_000,
        missedStopRecovery: null,
      },
      {
        nowMs: 10_000 + (QUIET_ARRIVAL_AFTER_SEC + 10) * 1000,
        clock: { serviceDate, timeSec: leg0LastArr + 180 },
        feedsFresh: false,
      },
    );
    expect(nullRecExit.changed).toBe(true);
    expect(nullRecExit.next.progress).toBe("WAITING");
    expect(nullRecExit.next.activeLegIndex).toBe(1);
  });

  it("keeps a boarded rider aboard with ARRIVAL_PROMPT instead of auto-unboarding when a same-line wait-for-partner transfer is reached", () => {
    // Plan a Yellow-corridor direct trip (CONC -> EMBR) and split r1's leg0 at MCAR onto a later Yellow leg1
    const base = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "CONC" },
        { id: "r2", origin: "WCRK" },
      ],
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
    })!;
    const r1Plan = base.riders[0]!;
    const directLeg = r1Plan.legs[0]!;
    const idx = getTransitIndex(staticData);
    const directTrip = idx.tripById.get(directLeg.tripId)!;
    const mcarIdx = directTrip.stopTimes.findIndex(
      ([pi]) => idx.platformByIndex[pi]?.stationId === "MCAR",
    );
    const embrIdx = directTrip.stopTimes.findIndex(
      ([pi]) => idx.platformByIndex[pi]?.stationId === "EMBR",
    );
    expect(mcarIdx).toBeGreaterThan(directLeg.originStopIndex);
    expect(embrIdx).toBeGreaterThan(mcarIdx);

    const mcarStop = directTrip.stopTimes[mcarIdx]!;
    const splitLeg0 = {
      ...directLeg,
      destinationStationId: "MCAR" as const,
      destinationPlatformCode: idx.platformByIndex[mcarStop[0]]!.code,
      destinationStopIndex: mcarIdx,
      arrivalSec: mcarStop[1],
      scheduledArrivalSec: mcarStop[1],
    };
    const splitLeg1 = {
      ...directLeg,
      tripId: `${directLeg.tripId}-later`,
      originStationId: "MCAR" as const,
      originPlatformCode: idx.platformByIndex[mcarStop[0]]!.code,
      originStopIndex: mcarIdx,
      departureSec: mcarStop[2] + 900,
      scheduledDepartureSec: mcarStop[2] + 900,
      arrivalSec: directLeg.arrivalSec + 900,
      scheduledArrivalSec: directLeg.arrivalSec + 900,
    };
    const splitItin = {
      ...base,
      kind: "nexus-board" as const,
      meetStationId: "MCAR" as const,
      riders: [
        { ...r1Plan, legs: [splitLeg0, splitLeg1], approachLegs: [splitLeg0] },
        ...base.riders.slice(1),
      ],
    };

    const tick = evaluateRiderProgressTick(
      staticData,
      EMPTY_OVERLAY,
      splitItin,
      {
        id: "r1",
        origin: "CONC",
        activeLegIndex: 0,
        progress: "BOARDED",
        boardedTripId: directLeg.tripId,
        departedLegTripId: directLeg.tripId,
        progressUpdatedAtMs: 1_000,
      },
      {
        nowMs: 50_000,
        clock: { serviceDate, timeSec: mcarStop[1] + 45 },
        feedsFresh: false,
        requireTransferConfirmation: true,
      },
    );
    expect(tick.next.progress).toBe("ARRIVAL_PROMPT");
    expect(tick.next.boardedTripId).toBe(directLeg.tripId);
    expect(tick.next.activeLegIndex).toBe(0);
  });

  it("isGhostUnconfirmedLeg rejects other lines on shared trunk platforms and opposite-direction same-line trains, while confirming legitimate platform swaps (Bug #3)", () => {
    const liveOverlay = { trips: { "SOME-OTHER-TRIP": { tripId: "SOME-OTHER-TRIP", delaySec: 0 } } };

    // 1. Shared-platform trunk (EMBR Plat 2): vanished Yellow northbound trip + green@+3m on Plat 2 -> ghost!
    const embrToAntc = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "EMBR",
      destination: "ROCK",
      serviceDate,
      timeSec: morningSec,
      maxResults: 1,
    });
    expect(embrToAntc.length).toBeGreaterThan(0);
    const yellowTrunkLeg = embrToAntc[0]!.legs[0]!;
    expect(yellowTrunkLeg.lineId).toBe("yellow");

    const nowClockTrunk = { serviceDate, timeSec: yellowTrunkLeg.departureSec - 180 }; // 3 min before departure
    expect(
      isGhostUnconfirmedLeg(
        staticData,
        liveOverlay,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: yellowTrunkLeg.originPlatformCode,
            lineId: "green",
            destinationStationId: "BERY",
            destinationName: "Berryessa",
            direction: "South",
          },
        ],
        yellowTrunkLeg,
        nowClockTrunk,
        true,
        true,
      ),
    ).toBe(true);

    // 2. Opposite-direction same-line train within ±360s on single-line station (ROCK): ghost!
    const rockToEmbr = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ROCK",
      destination: "EMBR",
      serviceDate,
      timeSec: morningSec,
      maxResults: 1,
    });
    expect(rockToEmbr.length).toBeGreaterThan(0);
    const sbYellowLeg = rockToEmbr[0]!.legs[0]!;
    expect(sbYellowLeg.lineId).toBe("yellow");
    const oppositePlatform = sbYellowLeg.originPlatformCode === "1" ? "2" : "1";
    const nowClockRock = { serviceDate, timeSec: sbYellowLeg.departureSec - 180 };

    // 2a. Opposite-direction train on opposite platform with ANTC destination
    expect(
      isGhostUnconfirmedLeg(
        staticData,
        liveOverlay,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: oppositePlatform,
            lineId: "yellow",
            destinationStationId: "ANTC",
            destinationName: "Antioch",
            direction: "North",
          },
        ],
        sbYellowLeg,
        nowClockRock,
        true,
        true,
      ),
    ).toBe(true);

    // 2b. Opposite-direction train even if single-tracking onto the leg's own platform
    expect(
      isGhostUnconfirmedLeg(
        staticData,
        liveOverlay,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: sbYellowLeg.originPlatformCode,
            lineId: "yellow",
            destinationStationId: "ANTC",
            destinationName: "Antioch",
            direction: "North",
          },
        ],
        sbYellowLeg,
        nowClockRock,
        true,
        true,
      ),
    ).toBe(true);

    // 2c. Opposite-direction train with minimal metadata (lineId + wrong platformCode only)
    expect(
      isGhostUnconfirmedLeg(
        staticData,
        liveOverlay,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: oppositePlatform,
            lineId: "yellow",
          },
        ],
        sbYellowLeg,
        nowClockRock,
        true,
        true,
      ),
    ).toBe(true);

    // 3. Legitimate platform swap: same line + compatible direction/destination on swapped platform -> NOT ghost!
    expect(
      isGhostUnconfirmedLeg(
        staticData,
        liveOverlay,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: oppositePlatform,
            lineId: "yellow",
            destinationStationId: "SFIA",
            destinationName: "SF Airport",
            direction: "South",
          },
        ],
        sbYellowLeg,
        nowClockRock,
        true,
        true,
      ),
    ).toBe(false);

    expect(
      isGhostUnconfirmedLeg(
        staticData,
        liveOverlay,
        [
          {
            minutes: 3,
            isLeaving: false,
            platformCode: oppositePlatform,
            lineId: "yellow",
            direction: "South",
          },
        ],
        sbYellowLeg,
        nowClockRock,
        true,
        true,
      ),
    ).toBe(false);
  });
});
