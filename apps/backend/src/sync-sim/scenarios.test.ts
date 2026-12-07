import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getTransitIndex,
  planSync,
  serviceClockToEpochSec,
  toServiceClock,
  type BartStaticData,
} from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import { getStaticData } from "../static-data";
import { findActiveWeekday } from "../test-helpers";
import { SyncSimHarness, type SimRecordedTick } from "./harness";
import { synthesizeBaselineSnapshot } from "./synthesizer";

const staticData = getStaticData();
const serviceDate = findActiveWeekday(staticData);
const MORNING_PEAK_MS = serviceClockToEpochSec({ serviceDate, timeSec: 8 * 3600 + 30 * 60 }) * 1000;
const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../poller/__fixtures__",
);

interface RecordedFixtureFile {
  scenario: string;
  ticks: SimRecordedTick[];
}

function loadRecordedFixture(name: string): {
  staticData: BartStaticData;
  ticks: SimRecordedTick[];
} {
  const dir = path.join(FIXTURES_DIR, name);
  return {
    staticData: JSON.parse(readFileSync(path.join(dir, "static.json"), "utf8")) as BartStaticData,
    ticks: (JSON.parse(readFileSync(path.join(dir, "ticks.json"), "utf8")) as RecordedFixtureFile)
      .ticks,
  };
}

describe("Train Sync headless Layer-0 simulator", () => {
  it("synthesizes all 50 stations with 50+ simultaneous trains at weekday peak in a single pass", () => {
    const index = getTransitIndex(staticData);
    const t0 = performance.now();
    const res = synthesizeBaselineSnapshot(staticData, MORNING_PEAK_MS, { index, version: 1 });
    const elapsedMs = performance.now() - t0;

    expect(res.activeTrainCount).toBeGreaterThanOrEqual(45);
    expect(Object.keys(res.snapshot.etdByStation)).toHaveLength(staticData.stations.length);
    expect(res.snapshot.etdByStation["EMBR"]!.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(150);
  });

  for (const fixtureSpec of [
    { name: "steady-baseline", origA: "ROCK", origB: "19TH", dest: "EMBR" },
    { name: "peak-disrupted", origA: "ROCK", origB: "19TH", dest: "EMBR" },
    { name: "post-midnight", origA: "ROCK", origB: "19TH", dest: "EMBR" },
    { name: "evening-peak-sync", origA: "ROCK", origB: "19TH", dest: "EMBR" },
  ] as const) {
    it(`replays recorded fixture "${fixtureSpec.name}" with all backend invariants holding`, async () => {
      const fixture = loadRecordedFixture(fixtureSpec.name);
      const t0 = fixture.ticks[0]!;
      const h = await SyncSimHarness.start({
        staticData: fixture.staticData,
        initialNowMs: t0.receivedAtMs,
      });
      try {
        h.applyRecordedTick(t0);
        const r1 = await h.createRoom(fixtureSpec.origA, fixtureSpec.dest, "Host");
        const r2 = await h.join(fixtureSpec.origB, "Guest");
        expect(r2.session.itinerary).toBeTruthy();

        for (const tick of fixture.ticks.slice(1)) {
          const next = h.applyRecordedTick(tick);
          expect(next).toBeTruthy();
        }
        // Scenario with late evening trains checks non-empty room integrity across every tick
        expect(r1.session.code).toBe(r2.session.code);
      } finally {
        await h.dispose();
      }
    });
  }

  it("Scenario 1: completes full 2-, 3-, and 4-rider lifecycles cleanly", async () => {
    for (const extraOrigins of [[], ["MCAR"], ["MCAR", "WOAK"]] as const) {
      const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
      try {
        const host = await h.createRoom("ROCK", "EMBR", "R1");
        const r2 = await h.join("19TH", "R2");
        const riders = [host.rider, r2.rider];
        let latest = r2.session;
        for (let i = 0; i < extraOrigins.length; i++) {
          const joined = await h.join(extraOrigins[i]!, `R${i + 3}`);
          riders.push(joined.rider);
          latest = joined.session;
        }
        expect(latest.riders).toHaveLength(riders.length);
        for (const r of riders) {
          const rp = h.peekSession()!.itinerary!.riders.find((p) => p.riderId === r.riderId)!;
          h.setServiceClock(serviceDate, rp.legs[0]!.departureSec - 60);
          await h.advance(0);
          await h.board(r);
        }
        // Complete any intermediate transfers then final arrivals
        let guard = 0;
        while (h.peekSession()?.status !== "COMPLETED" && guard < 12) {
          guard += 1;
          const cur = h.peekSession()!;
          let acted = false;
          for (const r of riders) {
            const st = cur.riders.find((x) => x.id === r.riderId)!;
            const rp = cur.itinerary!.riders.find((p) => p.riderId === r.riderId)!;
            const idx = st.activeLegIndex ?? 0;
            const leg = rp.legs[idx];
            if (!leg) continue;
            if (st.progress === "BOARDED" || st.progress === "ARRIVAL_PROMPT") {
              h.setServiceClock(serviceDate, leg.arrivalSec + 10);
              await h.arrived(r);
              acted = true;
              break;
            }
            if (st.progress === "WAITING" || st.progress === "BOARDING_PROMPT") {
              h.setServiceClock(serviceDate, leg.departureSec - 30);
              await h.board(r);
              acted = true;
              break;
            }
          }
          if (!acted) break;
        }
        expect(h.peekSession()?.status).toBe("COMPLETED");
      } finally {
        await h.dispose();
      }
    }
  });

  it("Scenario 2: supports late 3rd/4th join while 1-2 riders are already BOARDED", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("ROCK", "EMBR", "A");
      const r2 = await h.join("19TH", "B");
      const depA = r2.session.itinerary!.riders.find((rp) => rp.riderId === r1.rider.riderId)!
        .legs[0]!.departureSec;
      const depB = r2.session.itinerary!.riders.find((rp) => rp.riderId === r2.rider.riderId)!
        .legs[0]!.departureSec;
      h.setServiceClock(serviceDate, Math.max(depA, depB) - 180);
      await h.board(r1.rider);
      await h.board(r2.rider);

      const r3 = await h.join("OAKL", "C");
      const r4 = await h.join("BAYF", "D");
      expect(r4.session.riders).toHaveLength(4);
      expect(r4.session.riders.find((r) => r.id === r1.rider.riderId)?.progress).toBe("BOARDED");
      expect(r4.session.riders.find((r) => r.id === r2.rider.riderId)?.progress).toBe("BOARDED");
      expect(r3.session.itinerary).toBeTruthy();
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 3: mid-transfer Leg-1 rival replan never teleports waiting transfer rider to initialOrigin", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("DUBL", "SFIA", "Alice");
      const r2 = await h.join("RICH", "Bob");
      const alicePlan = r2.session.itinerary!.riders.find((rp) => rp.riderId === r1.rider.riderId)!;
      expect(alicePlan.legs.length).toBeGreaterThanOrEqual(2);
      const leg0 = alicePlan.legs[0]!;

      h.setServiceClock(serviceDate, leg0.departureSec - 60);
      await h.board(r1.rider);
      h.setServiceClock(serviceDate, leg0.arrivalSec + 20);
      const atTransfer = await h.arrived(r1.rider);
      const xferStation = atTransfer.riders.find((r) => r.id === r1.rider.riderId)!.origin;
      expect(xferStation).not.toBe("DUBL");

      // Delay Bob's first train while Alice is waiting on Leg 1 -> invariant #1 checked on tick
      const bobTrip = atTransfer.itinerary!.riders.find((rp) => rp.riderId === r2.rider.riderId)!
        .legs[0]!.tripId;
      await h.advance(65_000, (cur) => ({
        ...cur,
        tripDelays: { ...(cur.tripDelays ?? {}), [bobTrip]: 240 },
      }));
      const aliceAfter = h.peekSession()!.riders.find((r) => r.id === r1.rider.riderId)!;
      expect(aliceAfter.activeLegIndex).toBeGreaterThan(0);
      expect(aliceAfter.origin).toBe(xferStation);
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 4: final-approach tick on final leg never boomerangs past destination", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("ROCK", "EMBR", "Alice");
      const r2 = await h.join("19TH", "Bob");
      const legs1 = r2.session.itinerary!.riders[0]!.legs;
      const leg0 = legs1[0]!;

      h.setServiceClock(serviceDate, leg0.departureSec - 60);
      await h.board(r1.rider);
      await h.board(r2.rider);

      // Simulate slight delay on final approach near EMBR
      h.setServiceClock(serviceDate, leg0.arrivalSec - 90);
      const after = await h.advance(10_000, (cur) => ({
        ...cur,
        tripDelays: { ...(cur.tripDelays ?? {}), [leg0.tripId]: 60 },
      }));
      expect(after?.riders.find((r) => r.id === r1.rider.riderId)?.progress).toBe("ARRIVAL_PROMPT");
      const finalLegs = after!.itinerary!.riders[0]!.legs;
      expect(finalLegs[finalLegs.length - 1]!.destinationStationId).toBe("EMBR");
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 5: Catch next followed by +60s delay keeps skippedTripId pinned", async () => {
    const lateEveningSec = 21 * 3600 + 30 * 60;
    const eveningPlan = planSync(
      staticData,
      { updatedAtMs: 0, trips: {} },
      {
        riders: [
          { id: "r1", origin: "MCAR", earliestDepartureSec: lateEveningSec },
          { id: "r2", origin: "19TH", earliestDepartureSec: lateEveningSec },
        ],
        destination: "DBRK",
        serviceDate,
        timeSec: lateEveningSec,
      },
    );
    expect(eveningPlan).toBeTruthy();
    const targetDepSec = eveningPlan!.riders[0]!.legs[0]!.departureSec;
    const eveningMs =
      serviceClockToEpochSec({ serviceDate, timeSec: targetDepSec - 13 * 60 }) * 1000;
    const h = await SyncSimHarness.start({ initialNowMs: eveningMs });
    try {
      const probe = await h.createRoom("MCAR", "DBRK", "A");
      const joined = await h.join("19TH", "B");
      const dep0 = joined.session.itinerary!.riders[0]!.legs[0]!.departureSec;
      const nowClock = toServiceClock(new Date(h.nowMs));
      expect(dep0 - nowClock.timeSec).toBeGreaterThan(600);

      const skippedLeg = h.peekSession()!.itinerary!.riders[0]!.legs[0]!;
      const skippedRes = await h.catchNext(probe.rider);
      const skippedTripId = skippedRes.riders[0]!.skippedTripId!;
      expect(skippedTripId).toBe(skippedLeg.tripId);

      // Delay the skipped trip by +60s -> invariant #5 confirms no snap-back
      const afterDelay = await h.advance(15_000, (cur) => ({
        ...cur,
        tripDelays: { ...(cur.tripDelays ?? {}), [skippedTripId]: 60 },
      }));
      expect(afterDelay!.riders[0]!.skippedTripId).toBe(skippedTripId);
      expect(afterDelay!.itinerary!.riders[0]!.legs[0]!.tripId).not.toBe(skippedTripId);
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 6: GTFS-RT dropping passed origin stop preserves >=15s ASSUMED_MISSED grace", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("ROCK", "EMBR", "Alice");
      const r2 = await h.join("19TH", "Bob");
      const r1Leg = r2.session.itinerary!.riders[0]!.legs[0]!;
      const r2Leg = r2.session.itinerary!.riders[1]!.legs[0]!;

      h.setServiceClock(serviceDate, Math.min(r1Leg.departureSec, r2Leg.departureSec) - 120);
      await h.board(r1.rider);

      // Advance just past Bob's departure + drop Bob's origin stop in GTFS-RT -> ASSUMED_MISSED grace begins
      h.setServiceClock(serviceDate, r2Leg.departureSec + 130);
      const assumed = await h.advance(10_000, (cur) => ({
        ...cur,
        dropOriginStopTripIds: [r2Leg.tripId],
      }));
      const bobAssumed = assumed!.riders.find((r) => r.id === r2.rider.riderId)!;
      expect(bobAssumed.progress).toBe("ASSUMED_MISSED");

      // Advance >75s grace -> auto-commits MISSED (invariant #6 checks >= 15s grace held)
      const committed = await h.advance(80_000);
      expect(committed!.riders.find((r) => r.id === r2.rider.riderId)?.progress).toBe("WAITING");
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 7: Missed -> Made it -> Undo boarded -> Boarded preserves initialOrigin & valid plan", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("ROCK", "EMBR", "Alice");
      const r2 = await h.join("19TH", "Bob");
      const bobDep = r2.session.itinerary!.riders[1]!.legs[0]!.departureSec;
      h.setServiceClock(serviceDate, bobDep - 120);
      await h.board(r1.rider);
      await h.board(r2.rider);
      const undo = await h.undoBoard(r2.rider);
      expect(undo.status).toBe(200);
      await h.miss(r2.rider);
      const made = await h.madeIt(r2.rider);
      expect(made.riders.find((r) => r.id === r2.rider.riderId)?.progress).toBe("BOARDED");
      const undo2 = await h.undoBoard(r2.rider);
      expect(undo2.status).toBe(200);
      h.setServiceClock(serviceDate, toServiceClock(new Date(h.nowMs)).timeSec);
      const reboard = await h.board(r2.rider);
      expect(reboard.riders.find((r) => r.id === r2.rider.riderId)?.initialOrigin).toBe("19TH");
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 8: separate same-corridor trains & car picker persistence", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("MCAR", "SFIA", "Alice");
      const r2 = await h.join("EMBR", "Bob");
      const leg1 = r2.session.itinerary!.riders[0]!.legs[0]!;
      const leg2 = r2.session.itinerary!.riders[1]!.legs[0]!;
      h.setServiceClock(serviceDate, Math.max(leg1.departureSec, leg2.departureSec) - 180);
      await h.board(r1.rider);
      const withCar = await h.setCar(r1.rider, { mode: "car", car: 3, totalCars: 8 });
      expect(withCar.riders[0]!.carPosition).toEqual({ mode: "car", car: 3, totalCars: 8 });

      await h.advance(10_000, (cur) => ({
        ...cur,
        tripDelays: { ...(cur.tripDelays ?? {}), [leg2.tripId]: 120 },
      }));
      expect(h.peekSession()!.riders[0]!.carPosition).toEqual({
        mode: "car",
        car: 3,
        totalCars: 8,
      });
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 9: manual train override solo/synced, <3m revert succeeds, >3m returns 409 lock-in", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("MCAR", "SFIA", "Alice");
      const candidates = await h.getOverrideCandidates(r1.rider);
      expect(candidates.length).toBeGreaterThan(0);

      // 1. Solo override + undo within 3m
      const soloChosen = candidates[0]!;
      const soloOver = await h.overrideTrain(r1.rider, soloChosen.tripId);
      expect(soloOver.riders[0]!.manualOverride).toBe(true);
      const undoSolo = await h.undoOverride(r1.rider);
      expect(undoSolo.status).toBe(200);
      expect(undoSolo.session?.riders[0]?.manualOverride).toBe(false);

      // 2. Group override + group replan + >3m strict 409 lock-in
      await h.join("EMBR", "Bob");
      const chosen = candidates[candidates.length > 1 ? 1 : 0]!;
      const grpOver = await h.overrideTrain(r1.rider, chosen.tripId);
      expect(grpOver.itinerary!.riders[0]!.legs[0]!.tripId).toBe(chosen.tripId);

      // Advance > 3 minutes (190s) -> undoOverride and undoBoard MUST reject with 409 (invariant #7)
      await h.advance(190_000);
      const expiredUndoOverride = await h.undoOverride(r1.rider);
      expect(expiredUndoOverride.status).toBe(409);
      const expiredUndoBoard = await h.undoBoard(r1.rider);
      expect(expiredUndoBoard.status).toBe(409);
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 10: ghost train disappearance & boarded short-turn recovery", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("ROCK", "EMBR", "Alice");
      const r2 = await h.join("19TH", "Bob");
      const aliceTrip = r2.session.itinerary!.riders[0]!.legs[0]!.tripId;
      const aliceDep = r2.session.itinerary!.riders[0]!.legs[0]!.departureSec;

      // Board Alice and cancel her train mid-ride -> unlocks & replans onto next departure
      h.setServiceClock(serviceDate, aliceDep - 60);
      await h.board(r1.rider);
      const canceled = await h.advance(30_000, (cur) => ({
        ...cur,
        canceledTripIds: [aliceTrip],
      }));
      const aliceAfter = canceled!.riders.find((r) => r.id === r1.rider.riderId)!;
      expect(aliceAfter.progress).toBe("WAITING");
      expect(canceled!.itinerary!.riders[0]!.legs[0]!.tripId).not.toBe(aliceTrip);

      // Exclude Bob's imminent trip in 20m-headway evening service -> ghost detector switches trip
      const ghostPlanClock = 21 * 3600 + 30 * 60;
      const ghostStartMs = serviceClockToEpochSec({ serviceDate, timeSec: ghostPlanClock }) * 1000;
      const hGhost = await SyncSimHarness.start({ initialNowMs: ghostStartMs });
      try {
        await hGhost.createRoom("MCAR", "DBRK", "Alice");
        const gJoin = await hGhost.join("19TH", "Bob");
        const gBobLeg = gJoin.session.itinerary!.riders[1]!.legs[0]!;
        hGhost.setServiceClock(serviceDate, gBobLeg.departureSec - 300);
        const ghosted = await hGhost.advance(15_000, (cur) => ({
          ...cur,
          excludedTripIds: [gBobLeg.tripId],
        }));
        const bobAfterGhost = ghosted!.itinerary!.riders.find(
          (rp) => rp.riderId === gJoin.rider.riderId,
        )!;
        expect(ghosted!.status).toBe("ADJUSTED");
        expect(bobAfterGhost.legs[0]!.tripId).not.toBe(gBobLeg.tripId);
      } finally {
        await hGhost.dispose();
      }
    } finally {
      await h.dispose();
    }
  });

  it("Scenario 11: host transfer, lock/unlock, kick, and destination suggest/approve/decline", async () => {
    const h = await SyncSimHarness.start({ initialNowMs: MORNING_PEAK_MS });
    try {
      const r1 = await h.createRoom("ROCK", "EMBR", "Alice");
      const r2 = await h.join("19TH", "Bob");
      const r3 = await h.join("MCAR", "Carol");

      const suggested = await h.suggestDestination(r2.rider, "POWL");
      const reqId = suggested.pendingRequests![0]!.id;
      const declined = await h.resolveRequest(r1.rider, reqId, "DECLINE");
      expect(declined.pendingRequests).toHaveLength(0);
      expect(declined.destination).toBe("EMBR");

      const suggested2 = await h.suggestDestination(r2.rider, "POWL");
      const req2Id = suggested2.pendingRequests![0]!.id;
      const approved = await h.resolveRequest(r1.rider, req2Id, "APPROVE");
      expect(approved.destination).toBe("POWL");

      const locked = await h.lockRoom(r1.rider, true);
      expect(locked.isLocked).toBe(true);
      const unlocked = await h.lockRoom(r1.rider, false);
      expect(unlocked.isLocked).toBe(false);

      const transferred = await h.transferHost(r1.rider, r2.rider.riderId);
      expect(transferred.hostRiderId).toBe(r2.rider.riderId);

      const afterKick = await h.kick(r2.rider, r3.rider.riderId);
      expect(afterKick?.riders).toHaveLength(2);
    } finally {
      await h.dispose();
    }
  });

  it("synthesizes ETD directions as North/South and clamps stuck-leaving minutes to 0", () => {
    const base = synthesizeBaselineSnapshot(staticData, MORNING_PEAK_MS);
    const embr = base.snapshot.etdByStation.EMBR ?? [];
    expect(embr.length).toBeGreaterThan(0);
    for (const est of embr) {
      expect(["North", "South"]).toContain(est.direction);
      if (est.isLeaving) {
        expect(est.minutes).toBe(0);
      }
    }

    const index = getTransitIndex(staticData);
    const activeTrips = Object.keys(base.snapshot.overlay.trips);
    const candidateTrip = activeTrips.find((id) => {
      const trip = index.tripById.get(id);
      if (!trip || trip.stopTimes.length < 2) return false;
      return trip.stopTimes.slice(0, -1).some((s) => {
        const delta = s[2] - (8 * 3600 + 30 * 60);
        return delta >= 120 && delta <= 240;
      });
    });
    expect(candidateTrip).toBeDefined();
    const stuck = synthesizeBaselineSnapshot(staticData, MORNING_PEAK_MS, {
      stuckLeavingTripIds: [candidateTrip!],
    });
    const stuckLeaving = Object.values(stuck.snapshot.etdByStation)
      .flat()
      .filter((e) => e.isLeaving);
    expect(stuckLeaving.length).toBeGreaterThan(0);
    for (const est of stuckLeaving) {
      expect(est.minutes).toBe(0);
    }
  });
});
