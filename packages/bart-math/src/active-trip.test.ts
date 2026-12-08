import { describe, expect, it } from "vitest";

import {
  ACTIVE_TRIP_STALE_AFTER_SEC,
  changeActiveTripDestination,
  createActiveTripSession,
  evaluateStaleActiveTrip,
  markActiveTripArrived,
  markActiveTripBoarded,
  markActiveTripMissed,
  markActiveTripMissedStop,
  replanActiveTrip,
  skipActiveTripTrain,
  toggleActiveTripAutoAlarm,
  undoActiveTripBoarded,
  undoActiveTripMissed,
  undoActiveTripTransfer,
} from "./active-trip";
import { getTransitIndex } from "./index-data";
import { planTrip, type TripItinerary } from "./planner";
import {
  AUTO_MISS_AFTER_SEC,
  AUTO_MISS_GRACE_MS,
  BOARDING_LEAD_SEC,
  QUIET_ARRIVAL_AFTER_SEC,
  UNDO_WINDOW_MS,
} from "./sync-progress";
import { MIN_BUS_TRANSFER_BUFFER_SEC } from "./sync-types";
import { findActiveServiceDate, getRealBartStaticData } from "./test-fixtures";
import { shiftGtfsDate } from "./time";
import { EMPTY_OVERLAY, type RealtimeOverlay } from "./types";

describe("active-trip state machine, continuous replanning & reducers", () => {
  const staticData = getRealBartStaticData();
  const serviceDate = findActiveServiceDate(staticData);
  const morningSec = 8 * 3600 + 30 * 60;

  function planDirect(origin: string, destination: string, timeSec = morningSec): TripItinerary {
    const trips = planTrip(staticData, EMPTY_OVERLAY, {
      origin,
      destination,
      serviceDate,
      timeSec,
      maxTransfers: 0,
      maxResults: 1,
    });
    expect(trips.length).toBeGreaterThan(0);
    return trips[0]!;
  }

  function planTransfer(origin: string, destination: string, timeSec = morningSec): TripItinerary {
    const trips = planTrip(staticData, EMPTY_OVERLAY, {
      origin,
      destination,
      serviceDate,
      timeSec,
      maxResults: 3,
    });
    const xfer = trips.find((t) => t.legs.length >= 2);
    expect(xfer).toBeDefined();
    return xfer!;
  }

  it("initializes with autoAlarmEnabled=true and applies silent (<60s) vs ADJUSTED (>=60s) time shifts", () => {
    const itin = planDirect("ROCK", "EMBR");
    const leg = itin.legs[0]!;
    const session = createActiveTripSession({
      id: "solo-1",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    expect(session.autoAlarmEnabled).toBe(true);
    expect(session.planStatus).toBe("ON_TRACK");
    expect(session.progress).toBe("WAITING");
    expect(toggleActiveTripAutoAlarm(session).autoAlarmEnabled).toBe(false);

    // +45s shift (< 60s) -> updates times silently, remains ON_TRACK
    const smallOverlay: RealtimeOverlay = {
      trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, delaySec: 45 } },
    };
    const rSmall = replanActiveTrip(
      staticData,
      smallOverlay,
      session,
      { serviceDate, timeSec: leg.departureSec - 900 },
      { nowMs: 2_000, feedsFresh: true },
    );
    expect(rSmall.session.planStatus).toBe("ON_TRACK");
    expect(rSmall.session.itinerary.legs[0]!.departureSec).toBe(leg.departureSec + 45);
    expect(rSmall.planChanged).toBe(false);

    // +120s shift (>= 60s) -> ADJUSTED with summary and changedFields
    const bigOverlay: RealtimeOverlay = {
      trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, delaySec: 120 } },
    };
    const rBig = replanActiveTrip(
      staticData,
      bigOverlay,
      session,
      { serviceDate, timeSec: leg.departureSec - 900 },
      { nowMs: 3_000, feedsFresh: true },
    );
    expect(rBig.session.planStatus).toBe("ADJUSTED");
    expect(rBig.session.lastChangeSummary).toBeTruthy();
    expect(rBig.changedFields.departureTime).toBe(true);
    expect(rBig.changedFields.arrivalTime).toBe(true);
  });

  it("preserves T-35 transfer metadata when re-resolving multi-leg itineraries", () => {
    const itin = planTransfer("BERY", "DUBL");
    const leg0 = itin.legs[0]!;
    const session = createActiveTripSession({
      id: "solo-xfer-meta",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    // Small delay on leg 0 that keeps transfer feasible
    const overlay: RealtimeOverlay = {
      trips: { [leg0.tripId]: { tripId: leg0.tripId, serviceDate, delaySec: 60 } },
    };
    const res = replanActiveTrip(
      staticData,
      overlay,
      session,
      { serviceDate, timeSec: leg0.departureSec - 900 },
      { nowMs: 2_000, feedsFresh: true },
    );

    const xfer = res.session.itinerary.transfers[0]!;
    expect(xfer).toBeDefined();
    expect(xfer.transferMarginSec).toBe(xfer.marginSec);
    expect(typeof xfer.isCrossPlatform).toBe("boolean");
    expect(typeof xfer.isTimedTransfer).toBe("boolean");
    expect(xfer.incomingDelaySec).toBeGreaterThanOrEqual(0);
    expect(["comfortable", "tight", "at-risk"]).toContain(xfer.risk);
  });

  it("enforces >=180s replacement hysteresis so small delays do not flap but severe delays switch to faster trains", () => {
    const itin = planDirect("EMBR", "DALY"); // high-frequency trunk with multiple lines
    const leg = itin.legs[0]!;
    const session = createActiveTripSession({
      id: "solo-hyst",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    // Delay leg by 90s: even if another train arrives slightly earlier, < 180s gain should not flap
    const mildOverlay: RealtimeOverlay = {
      trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, delaySec: 90 } },
    };
    const rMild = replanActiveTrip(
      staticData,
      mildOverlay,
      session,
      { serviceDate, timeSec: leg.departureSec - 600 },
      { nowMs: 2_000, feedsFresh: true },
    );
    expect(rMild.planChanged).toBe(false);
    expect(rMild.session.itinerary.legs[0]!.tripId).toBe(leg.tripId);

    // Delay leg by 25 minutes: another train on the corridor arrives much earlier (>= 180s faster)
    const severeOverlay: RealtimeOverlay = {
      trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, delaySec: 25 * 60 } },
    };
    const rSevere = replanActiveTrip(
      staticData,
      severeOverlay,
      session,
      { serviceDate, timeSec: leg.departureSec - 600 },
      { nowMs: 3_000, feedsFresh: true },
    );
    expect(rSevere.planChanged).toBe(true);
    expect(rSevere.session.planStatus).toBe("ADJUSTED");
    expect(rSevere.session.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);
    expect(rSevere.session.itinerary.arrivalSec).toBeLessThanOrEqual(leg.arrivalSec + 25 * 60 - 180);
  });

  it("detects canceled, skipped-stop, ghost-unconfirmed, and broken-transfer legs and replans", () => {
    const itin = planDirect("ROCK", "EMBR");
    const leg = itin.legs[0]!;
    const base = createActiveTripSession({
      id: "solo-broken",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    // 1. Canceled
    const cancelRes = replanActiveTrip(
      staticData,
      { trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, canceled: true } } },
      base,
      { serviceDate, timeSec: leg.departureSec - 600 },
      { nowMs: 2_000, feedsFresh: true },
    );
    expect(cancelRes.reasons.some((r) => r.kind === "TRIP_CANCELED")).toBe(true);
    expect(cancelRes.planChanged).toBe(true);
    expect(cancelRes.session.planStatus).toBe("ADJUSTED");
    expect(cancelRes.session.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);

    // 2. Skipped destination stop
    const skipStopRes = replanActiveTrip(
      staticData,
      {
        trips: {
          [leg.tripId]: {
            tripId: leg.tripId,
            serviceDate,
            stopTimeUpdates: [{ stopIndex: leg.destinationStopIndex, skipped: true }],
          },
        },
      },
      base,
      { serviceDate, timeSec: leg.departureSec - 600 },
      { nowMs: 3_000, feedsFresh: true },
    );
    expect(skipStopRes.reasons.some((r) => r.kind === "STOP_SKIPPED")).toBe(true);
    expect(skipStopRes.planChanged).toBe(true);
    expect(skipStopRes.session.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);

    // 3. Ghost unconfirmed leg (live overlay flowing for other trips, ETD present at origin with no matching prediction)
    const ghostOverlay: RealtimeOverlay = {
      trips: { "unrelated-live-trip": { tripId: "unrelated-live-trip", serviceDate, delaySec: 0 } },
    };
    const ghostRes = replanActiveTrip(
      staticData,
      ghostOverlay,
      base,
      { serviceDate, timeSec: leg.departureSec - 600 },
      {
        nowMs: 4_000,
        feedsFresh: true,
        hasLiveEtd: true,
        etdAtOrigin: [
          {
            minutes: 25,
            isLeaving: false,
            platformCode: "9",
            lineId: "orange",
          },
        ],
      },
    );
    expect(ghostRes.reasons.some((r) => r.kind === "TRIP_UNCONFIRMED_LIVE")).toBe(true);
    expect(ghostRes.planChanged).toBe(true);
    expect(ghostRes.session.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);

    // 4. Missed transfer due to heavy leg 0 delay
    const xferItin = planTransfer("BERY", "DUBL");
    const xferSession = createActiveTripSession({
      id: "solo-xfer-break",
      itinerary: xferItin,
      startedAtMs: 1_000,
    });
    const xferDelaySec = xferItin.transfers[0]!.waitSec + 300;
    const xferRes = replanActiveTrip(
      staticData,
      {
        trips: {
          [xferItin.legs[0]!.tripId]: {
            tripId: xferItin.legs[0]!.tripId,
            serviceDate,
            delaySec: xferDelaySec,
          },
        },
      },
      xferSession,
      { serviceDate, timeSec: xferItin.legs[0]!.departureSec - 600 },
      { nowMs: 5_000, feedsFresh: true },
    );
    expect(xferRes.reasons.some((r) => r.kind === "MISSED_TRANSFER")).toBe(true);
    expect(xferRes.planChanged).toBe(true);
    expect(xferRes.session.itinerary.transfers.every((t) => t.marginSec >= 0)).toBe(true);
  });

  it("enforces MIN_BUS_TRANSFER_BUFFER_SEC (600s) when transferring off a kind==='bus' leg", () => {
    const xferItin = planTransfer("BERY", "DUBL");
    const leg0 = xferItin.legs[0]!;
    const leg1 = xferItin.legs[1]!;

    // Clone staticData marking leg0's line as kind: "bus" so transfer requires +600s buffer
    const busStaticData = {
      ...staticData,
      lines: staticData.lines.map((l) =>
        l.id === leg0.lineId ? { ...l, kind: "bus" as const } : l,
      ),
    };
    // Ensure waitSec is < 600s (delay leg0 if needed so wait is ~240s, valid for rail but invalid for bus!)
    const targetWaitSec = 240;
    const neededDelay = Math.max(0, leg1.departureSec - leg0.arrivalSec - targetWaitSec);
    const busOverlay: RealtimeOverlay = {
      trips: { [leg0.tripId]: { tripId: leg0.tripId, serviceDate, delaySec: neededDelay } },
    };

    const session = createActiveTripSession({
      id: "solo-bus-buf",
      itinerary: xferItin,
      startedAtMs: 1_000,
    });
    const res = replanActiveTrip(
      busStaticData,
      busOverlay,
      session,
      { serviceDate, timeSec: leg0.departureSec - 600 },
      { nowMs: 2_000, feedsFresh: true },
    );
    expect(MIN_BUS_TRANSFER_BUFFER_SEC).toBe(600);
    expect(res.reasons.some((r) => r.kind === "MISSED_TRANSFER")).toBe(true);
    if (res.session.planStatus !== "NO_SERVICE_REMAINING") {
      for (let i = 0; i < res.session.itinerary.transfers.length; i++) {
        const prevLeg = res.session.itinerary.legs[i]!;
        const xfer = res.session.itinerary.transfers[i]!;
        if (prevLeg.lineId === leg0.lineId) {
          expect(xfer.minTransferSec).toBeGreaterThanOrEqual(MIN_BUS_TRANSFER_BUFFER_SEC);
          expect(xfer.marginSec).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it("handles canceled train while BOARDED by clearing boardedTripId, resetting to WAITING, and replanning from reachable station", () => {
    const itin = planDirect("ANTC", "EMBR");
    const leg = itin.legs[0]!;
    let session = createActiveTripSession({
      id: "solo-boarded-cancel",
      itinerary: itin,
      startedAtMs: 1_000,
    });
    session = markActiveTripBoarded(session, 2_000);

    // Train is mid-way along leg, then gets canceled
    const midSec = Math.round((leg.departureSec + leg.arrivalSec) / 2);
    const res = replanActiveTrip(
      staticData,
      { trips: { [leg.tripId]: { tripId: leg.tripId, serviceDate, canceled: true } } },
      session,
      { serviceDate, timeSec: midSec },
      { nowMs: 10_000, feedsFresh: true },
    );

    expect(res.reasons.some((r) => r.kind === "TRIP_CANCELED")).toBe(true);
    expect(res.session.boardedTripId).toBeNull();
    expect(["WAITING", "BOARDING_PROMPT"]).toContain(res.session.progress);
    expect(res.session.planStatus).toBe("ADJUSTED");
    expect(res.session.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);
    expect(res.session.itinerary.destination).toBe("EMBR");
    // Should replan from an intermediate reachable station (not teleport back to ANTC)
    expect(res.session.itinerary.legs[0]!.originStationId).not.toBe("ANTC");
  });

  it("locks an already BOARDED rider onto boardedTripId and replans downstream only when a downstream transfer breaks", () => {
    const xferItin = planTransfer("BERY", "DUBL");
    const leg0 = xferItin.legs[0]!;
    const leg1 = xferItin.legs[1]!;

    let session = createActiveTripSession({
      id: "solo-locked-downstream",
      itinerary: xferItin,
      startedAtMs: 1_000,
    });
    session = markActiveTripBoarded(session, 2_000);

    // Rider is mid-way on leg 0; leg 1 is canceled (so downstream transfer breaks!)
    const midLeg0Sec = Math.round((leg0.departureSec + leg0.arrivalSec) / 2);
    const res = replanActiveTrip(
      staticData,
      { trips: { [leg1.tripId]: { tripId: leg1.tripId, serviceDate, canceled: true } } },
      session,
      { serviceDate, timeSec: midLeg0Sec },
      { nowMs: 10_000, feedsFresh: true },
    );

    expect(res.reasons.some((r) => r.kind === "TRIP_CANCELED")).toBe(true);
    expect(res.planChanged).toBe(true);
    expect(res.session.planStatus).toBe("ADJUSTED");
    // Still BOARDED on the exact same leg 0 train (never teleported!)
    expect(res.session.progress).toBe("BOARDED");
    expect(res.session.boardedTripId).toBe(leg0.tripId);
    expect(res.session.itinerary.legs[0]!.tripId).toBe(leg0.tripId);
    // Downstream leg replaced with a valid later connecting train
    expect(res.session.itinerary.legs.length).toBeGreaterThanOrEqual(2);
    expect(res.session.itinerary.legs[1]!.tripId).not.toBe(leg1.tripId);
    expect(res.session.itinerary.transfers[0]!.marginSec).toBeGreaterThanOrEqual(0);
  });

  it("handles ASSUMED_MISSED 75s grace, standby itinerary, commit, and 5-min Undo rollback", () => {
    const itin = planDirect("ROCK", "EMBR");
    const leg = itin.legs[0]!;
    let session = createActiveTripSession({
      id: "solo-assumed-missed",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    // T - 8 min -> BOARDING_PROMPT
    const rPrompt = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      session,
      { serviceDate, timeSec: leg.departureSec - BOARDING_LEAD_SEC + 120 },
      { nowMs: 2_000, feedsFresh: false },
    );
    expect(rPrompt.session.progress).toBe("BOARDING_PROMPT");
    session = rPrompt.session;

    // T + 3 min -> ASSUMED_MISSED with standbyItinerary prepared (original itinerary intact during grace)
    const rAssumed = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      session,
      { serviceDate, timeSec: leg.departureSec + AUTO_MISS_AFTER_SEC + 60 },
      { nowMs: 10_000, feedsFresh: false },
    );
    expect(rAssumed.session.progress).toBe("ASSUMED_MISSED");
    expect(rAssumed.session.assumedMissedTripId).toBe(leg.tripId);
    expect(rAssumed.session.standbyItinerary).not.toBeNull();
    expect(rAssumed.session.standbyItinerary!.legs[0]!.tripId).not.toBe(leg.tripId);
    expect(rAssumed.session.itinerary.legs[0]!.tripId).toBe(leg.tripId);

    // Path A: Undo during grace ("I actually made it") -> discards standby & locks BOARDED on original train
    const undoneDuringGrace = undoActiveTripMissed(rAssumed.session, 20_000);
    expect(undoneDuringGrace.progress).toBe("BOARDED");
    expect(undoneDuringGrace.boardedTripId).toBe(leg.tripId);
    expect(undoneDuringGrace.standbyItinerary).toBeNull();
    expect(undoneDuringGrace.itinerary.legs[0]!.tripId).toBe(leg.tripId);

    // Path B: Grace expires (75s+) -> commits standby itinerary automatically
    const rCommitted = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      rAssumed.session,
      { serviceDate, timeSec: leg.departureSec + AUTO_MISS_AFTER_SEC + 140 },
      { nowMs: 10_000 + AUTO_MISS_GRACE_MS + 1_000, feedsFresh: false },
    );
    expect(rCommitted.session.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);
    expect(["WAITING", "BOARDING_PROMPT"]).toContain(rCommitted.session.progress);
    expect(rCommitted.session.standbyItinerary).toBeNull();

    // Still within UNDO_WINDOW_MS (5 min): tapping "I actually made it" rolls back to original train!
    const undoneAfterCommit = undoActiveTripMissed(
      rCommitted.session,
      10_000 + AUTO_MISS_GRACE_MS + 5_000,
    );
    expect(undoneAfterCommit.progress).toBe("BOARDED");
    expect(undoneAfterCommit.boardedTripId).toBe(leg.tripId);
    expect(undoneAfterCommit.itinerary.legs[0]!.tripId).toBe(leg.tripId);

    // Expired undo deadline -> no-op
    const expiredUndo = undoActiveTripMissed(
      rCommitted.session,
      10_000 + UNDO_WINDOW_MS + 60_000,
    );
    expect(expiredUndo).toEqual(rCommitted.session);
  });

  it("returns NO_SERVICE_REMAINING with nextServiceSec when last train of the day is canceled", () => {
    // Find the very last direct trip on ROCK -> EMBR on serviceDate
    const index = getTransitIndex(staticData);
    const lateTrips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "ROCK",
      destination: "EMBR",
      serviceDate,
      timeSec: 23 * 3600 + 30 * 60,
      maxResults: 5,
      searchWindowSec: 4 * 3600,
    });
    expect(lateTrips.length).toBeGreaterThan(0);
    const lastItin = lateTrips[lateTrips.length - 1]!;
    const lastLeg = lastItin.legs[0]!;

    // Cancel all trips departing ROCK >= lastLeg.departureSec - 600 on serviceDate
    const cancelAllLate: RealtimeOverlay = { trips: {} };
    for (const trip of index.data.timetable.trips) {
      const lastStop = trip.stopTimes[trip.stopTimes.length - 1];
      if (lastStop && lastStop[2] >= lastLeg.departureSec - 600) {
        cancelAllLate.trips[trip.id] = { tripId: trip.id, serviceDate, canceled: true };
      }
    }

    const session = createActiveTripSession({
      id: "solo-no-service",
      itinerary: lastItin,
      startedAtMs: 1_000,
    });
    const res = replanActiveTrip(
      staticData,
      cancelAllLate,
      session,
      { serviceDate, timeSec: lastLeg.departureSec - 300 },
      { nowMs: 2_000, feedsFresh: true },
    );

    expect(res.session.planStatus).toBe("NO_SERVICE_REMAINING");
    expect(res.session.nextServiceSec).not.toBeNull();
    expect(res.session.nextServiceSec!).toBeGreaterThan(0);
  });

  it("supports rider actions: skip, manual missed, undo boarded, transfer auto-advance + undo, missed stop, destination change, and quiet arrival", () => {
    const xferItin = planTransfer("BERY", "DUBL");
    const leg0 = xferItin.legs[0]!;
    const leg1 = xferItin.legs[1]!;

    const session = createActiveTripSession({
      id: "solo-actions",
      itinerary: xferItin,
      startedAtMs: 1_000,
    });

    // Skip train -> picks later train & sets skippedTripId
    const skipped = skipActiveTripTrain(staticData, EMPTY_OVERLAY, session, {
      serviceDate,
      timeSec: leg0.departureSec - 900,
    });
    expect(skipped.skippedTripId).toBe(leg0.tripId);
    expect(skipped.itinerary.legs[0]!.tripId).not.toBe(leg0.tripId);

    // Manual Missed -> switches to next train
    const missed = markActiveTripMissed(staticData, EMPTY_OVERLAY, session, {
      serviceDate,
      timeSec: leg0.departureSec - 120,
    });
    expect(missed.itinerary.legs[0]!.tripId).not.toBe(leg0.tripId);

    // Board -> Undo boarded
    const boarded = markActiveTripBoarded(session, 5_000);
    expect(boarded.progress).toBe("BOARDED");
    expect(boarded.boardedTripId).toBe(leg0.tripId);
    const unboarded = undoActiveTripBoarded(boarded, 10_000);
    expect(unboarded.progress).toBe("BOARDING_PROMPT");
    expect(unboarded.boardedTripId).toBeNull();

    // Change destination while BOARDED keeps rider locked on leg0.tripId
    const changedDest = changeActiveTripDestination(
      staticData,
      EMPTY_OVERLAY,
      boarded,
      "EMBR",
      { serviceDate, timeSec: Math.round((leg0.departureSec + leg0.arrivalSec) / 2) },
    );
    expect(changedDest.destinationStationId).toBe("EMBR");
    expect(changedDest.boardedTripId).toBe(leg0.tripId);
    expect(changedDest.itinerary.legs[0]!.tripId).toBe(leg0.tripId);
    expect(changedDest.itinerary.destination).toBe("EMBR");

    // Transfer auto-advance snapshots leg 0 into completedLegs, and undo rolls it back
    const afterTransfer = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      boarded,
      { serviceDate, timeSec: leg0.arrivalSec + 45 },
      { nowMs: 50_000, feedsFresh: false },
    ).session;
    expect(afterTransfer.activeLegIndex).toBe(1);
    expect(afterTransfer.completedLegs.length).toBe(1);
    expect(afterTransfer.completedLegs[0]!.tripId).toBe(leg0.tripId);
    expect(afterTransfer.previousBoardedTripId).toBe(leg0.tripId);

    const rolledBackTransfer = undoActiveTripTransfer(afterTransfer, 60_000);
    expect(rolledBackTransfer.activeLegIndex).toBe(0);
    expect(rolledBackTransfer.completedLegs.length).toBe(0);
    expect(rolledBackTransfer.progress).toBe("BOARDED");
    expect(rolledBackTransfer.boardedTripId).toBe(leg0.tripId);

    // Board leg 1 -> ARRIVAL_PROMPT -> LIKELY_ARRIVED -> COMPLETED
    let onLeg1 = markActiveTripBoarded(afterTransfer, 70_000);
    expect(onLeg1.boardedTripId).toBe(leg1.tripId);

    const arrPrompt = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      onLeg1,
      { serviceDate, timeSec: leg1.arrivalSec - 120 },
      { nowMs: 80_000, feedsFresh: false },
    );
    expect(arrPrompt.session.progress).toBe("ARRIVAL_PROMPT");
    onLeg1 = arrPrompt.session;

    const quietArr = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      onLeg1,
      { serviceDate, timeSec: leg1.arrivalSec + QUIET_ARRIVAL_AFTER_SEC + 10 },
      { nowMs: 90_000, feedsFresh: false },
    );
    expect(quietArr.session.progress).toBe("LIKELY_ARRIVED");
    expect(quietArr.session.planStatus).toBe("COMPLETED");
    expect(quietArr.session.completedLegs.length).toBe(2);
    expect(quietArr.finalizedCompletionKind).toBe("likely-arrived");

    // Missed stop recovery on a mid-corridor exit (ROCK -> 19TH, overshooting 19TH on a train continuing to SFO)
    const midCorridorItin = planDirect("ROCK", "19TH");
    let midSession = markActiveTripBoarded(
      createActiveTripSession({ id: "solo-overshoot", itinerary: midCorridorItin, startedAtMs: 1_000 }),
      2_000,
    );
    const missedStopSession = markActiveTripMissedStop(
      staticData,
      EMPTY_OVERLAY,
      midSession,
      { serviceDate, timeSec: midCorridorItin.legs[0]!.arrivalSec + 10 },
      5_000,
    );
    expect(missedStopSession.progress).toBe("MISSED_STOP");
    expect(missedStopSession.missedStopRecovery).not.toBeNull();
    expect(missedStopSession.missedStopRecovery!.targetStationId).toBe("19TH");
    expect(missedStopSession.missedStopRecovery!.overshootStationId).not.toBe("19TH");
    // Confirm arrival after return ride
    midSession = markActiveTripArrived(staticData, missedStopSession, 10_000);
    expect(midSession.progress).toBe("ARRIVED");
    expect(midSession.planStatus).toBe("COMPLETED");
  });

  it("preserves post-midnight (>86,400s) serviceDate continuity and auto-finalizes or discards stale sessions", () => {
    const lateTrips = planTrip(staticData, EMPTY_OVERLAY, {
      origin: "EMBR",
      destination: "DALY",
      serviceDate,
      timeSec: 23 * 3600 + 45 * 60,
      maxResults: 5,
      searchWindowSec: 3 * 3600,
    });
    const postMidnightItin =
      lateTrips.find((t) => t.arrivalSec >= 86_400) ?? lateTrips[lateTrips.length - 1]!;
    const finalLeg = postMidnightItin.legs[postMidnightItin.legs.length - 1]!;

    const unstarted = createActiveTripSession({
      id: "solo-midnight-unstarted",
      itinerary: postMidnightItin,
      startedAtMs: 1_000,
    });
    const boarded = markActiveTripBoarded(unstarted, 2_000);

    // At 00:30 AM (88,200s) on the SAME serviceDate -> still active (not stale!)
    const duringMidnight = evaluateStaleActiveTrip(staticData, boarded, {
      serviceDate,
      timeSec: Math.max(86_400 + 1800, finalLeg.arrivalSec + 600),
    });
    expect(duringMidnight.status).toBe("active");

    // > 2 hours past final arrival -> BOARDED on final leg auto-finalizes as likely-arrived
    const stale2hBoarded = evaluateStaleActiveTrip(staticData, boarded, {
      serviceDate,
      timeSec: finalLeg.arrivalSec + ACTIVE_TRIP_STALE_AFTER_SEC + 60,
    });
    expect(stale2hBoarded.status).toBe("auto-finalize");
    if (stale2hBoarded.status === "auto-finalize") {
      expect(stale2hBoarded.session.planStatus).toBe("COMPLETED");
      expect(stale2hBoarded.receipt.completionKind).toBe("likely-arrived");
      expect(stale2hBoarded.receipt.legs.length).toBeGreaterThan(0);
    }

    // > 2 hours past final arrival -> unstarted session is cleanly discarded
    const stale2hUnstarted = evaluateStaleActiveTrip(staticData, unstarted, {
      serviceDate,
      timeSec: finalLeg.arrivalSec + ACTIVE_TRIP_STALE_AFTER_SEC + 60,
    });
    expect(stale2hUnstarted.status).toBe("discard");

    // Rolled past 03:00 AM service-day boundary (next serviceDate) -> auto-finalizes boarded & discards unstarted
    const nextServiceDate = shiftGtfsDate(serviceDate, 1);
    const after3amBoarded = evaluateStaleActiveTrip(staticData, boarded, {
      serviceDate: nextServiceDate,
      timeSec: 3 * 3600 + 300,
    });
    expect(after3amBoarded.status).toBe("auto-finalize");

    const after3amUnstarted = evaluateStaleActiveTrip(staticData, unstarted, {
      serviceDate: nextServiceDate,
      timeSec: 3 * 3600 + 300,
    });
    expect(after3amUnstarted.status).toBe("discard");
  });

  it("re-validates canceled standbyItinerary on grace expiry, ignores past-origin skip when BOARDED, and projects post-03:00 AM clocks without wrapping", () => {
    const itin = planDirect("ROCK", "EMBR");
    const leg = itin.legs[0]!;
    const base = createActiveTripSession({
      id: "solo-review-regressions",
      itinerary: itin,
      startedAtMs: 1_000,
    });

    // 1. Enter ASSUMED_MISSED -> standbyItinerary prepared; cancel standby before 75s grace expires
    const rPrompt = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      base,
      { serviceDate, timeSec: leg.departureSec - BOARDING_LEAD_SEC + 60 },
      { nowMs: 2_000, feedsFresh: false },
    ).session;
    const rAssumed = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      rPrompt,
      { serviceDate, timeSec: leg.departureSec + AUTO_MISS_AFTER_SEC + 60 },
      { nowMs: 10_000, feedsFresh: false },
    ).session;
    const standbyTripId = rAssumed.standbyItinerary!.legs[0]!.tripId;

    const rCommit = replanActiveTrip(
      staticData,
      { trips: { [standbyTripId]: { tripId: standbyTripId, serviceDate, canceled: true } } },
      rAssumed,
      { serviceDate, timeSec: leg.departureSec + AUTO_MISS_AFTER_SEC + 140 },
      { nowMs: 10_000 + AUTO_MISS_GRACE_MS + 1_000, feedsFresh: true },
    ).session;
    expect(rCommit.itinerary.legs[0]!.tripId).not.toBe(leg.tripId);
    expect(rCommit.itinerary.legs[0]!.tripId).not.toBe(standbyTripId);

    // 2. BOARDED rider whose already-departed originStopIndex gets flagged skipped is NOT falsely broken
    const boarded = markActiveTripBoarded(base, 2_000);
    const rPastOriginSkip = replanActiveTrip(
      staticData,
      {
        trips: {
          [leg.tripId]: {
            tripId: leg.tripId,
            serviceDate,
            stopTimeUpdates: [{ stopIndex: leg.originStopIndex, skipped: true }],
          },
        },
      },
      boarded,
      { serviceDate, timeSec: Math.round((leg.departureSec + leg.arrivalSec) / 2) },
      { nowMs: 5_000, feedsFresh: true },
    );
    expect(rPastOriginSkip.reasons).toHaveLength(0);
    expect(rPastOriginSkip.session.boardedTripId).toBe(leg.tripId);

    // 3. Post-03:00 AM serviceDate rollover does not wrap clock backward on replanActiveTrip
    const nextServiceDate = shiftGtfsDate(serviceDate, 1);
    const rAfterRollover = replanActiveTrip(
      staticData,
      EMPTY_OVERLAY,
      { ...boarded, progress: "ARRIVAL_PROMPT" },
      { serviceDate: nextServiceDate, timeSec: 3 * 3600 + 300 },
      { feedsFresh: false },
    );
    expect(rAfterRollover.session.progress).toBe("LIKELY_ARRIVED");
    expect(rAfterRollover.session.planStatus).toBe("COMPLETED");
  });
});
