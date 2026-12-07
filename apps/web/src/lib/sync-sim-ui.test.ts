// @vitest-environment jsdom
import {
  fares,
  lines,
  meta,
  shapes,
  stations,
  timetable,
  transfers,
  type StationId,
} from "@tidebound/bart-data";
import {
  evaluateRiderProgressTick,
  gtfsWeekdayIndex,
  isServiceActiveOnDate,
  planSync,
  serviceClockToEpochSec,
  shiftGtfsDate,
  type BartStaticData,
  type SyncItinerary,
  type SyncRiderProgressState,
} from "@tidebound/bart-math";
import { cleanup, render } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) =>
    createElement("a", { href }, children),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({ showToast: vi.fn() }),
  useClockNowMs: () => 0,
  useElapsedTickSec: () => 0,
}));

import { MergeDiagram } from "@/components/transit/MergeDiagram";
import { RiderList } from "@/components/transit/SyncComponents";
import {
  canShowMissedStop,
  deriveCheckinControlsState,
  deriveSyncCountdownState,
  deriveSyncDocumentTitle,
  formatRiderProgressText,
  resolveRiderActiveLocation,
} from "@/lib/sync-view-model";
import type { SyncSession, SyncSessionRider } from "@/lib/types";

const STATIC_DATA: BartStaticData = {
  stations,
  lines,
  timetable,
  fares,
  shapes,
  transfers,
};

function findActiveWeekday(): string {
  const services = Object.values(timetable.services);
  let candidate = meta.calendarStartDate;
  while (candidate <= meta.calendarEndDate) {
    const dow = gtfsWeekdayIndex(candidate);
    if (dow >= 1 && dow <= 5 && services.some((cal) => isServiceActiveOnDate(cal, candidate))) {
      return candidate;
    }
    candidate = shiftGtfsDate(candidate, 1);
  }
  return meta.calendarStartDate;
}

const RAW_CODE_REGEX = new RegExp(`\\b(?:${stations.map((s) => s.id).join("|")})\\b`);

function assertNoRawCodesOrNaN(text: string | null | undefined, label: string): void {
  if (!text) return;
  expect(text, `${label} contains NaN`).not.toContain("NaN");
  expect(text, `${label} contains raw station code: ${text}`).not.toMatch(RAW_CODE_REGEX);
}

function makeSessionRider(
  id: string,
  label: string,
  origin: StationId,
  overrides: Partial<SyncSessionRider> = {},
): SyncSessionRider {
  return {
    id,
    label,
    origin,
    initialOrigin: origin,
    joinedAtMs: 1_000,
    earliestDepartureSec: 8 * 3600 + 30 * 60,
    progress: "WAITING",
    activeLegIndex: 0,
    boardedTripId: null,
    departedLegTripId: null,
    previousBoardedTripId: null,
    ...overrides,
  };
}

function buildGoldenSession(
  itinerary: SyncItinerary,
  riders: SyncSessionRider[],
  overrides: Partial<SyncSession> = {},
): SyncSession {
  return {
    code: "SIM888",
    hostRiderId: riders[0]!.id,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    expiresAtMs: 99_999_999,
    revision: 3,
    isLocked: false,
    ...(itinerary.destination ? { destination: itinerary.destination } : {}),
    padding: { minMinutes: 5, maxMinutes: 8 },
    status: "SYNC_OK",
    riders,
    pendingRequests: [],
    itinerary,
    lastSnapshotVersion: 1,
    standbyItinerary: null,
    brokenReplacementItinerary: null,
    lastChangeSummary: null,
    planChanged: false,
    lastBreakReasons: [],
    ...overrides,
  };
}

function assertUiInvariantsAcrossPerspectives(
  session: SyncSession,
  nowSec: number | null,
  nowMs: number,
  terminatedMessage: string | null = null,
): void {
  const perspectives: Array<string | null> = [...session.riders.map((r) => r.id), null];

  for (const myRiderId of perspectives) {
    const myRider = myRiderId ? (session.riders.find((r) => r.id === myRiderId) ?? null) : null;
    const displayRider = myRiderId
      ? (session.itinerary?.riders.find((rp) => rp.riderId === myRiderId) ??
        session.itinerary?.riders[0] ??
        null)
      : (session.itinerary?.riders[0] ?? null);
    const displayLegIdx = myRider
      ? Math.min(
          Math.max(0, myRider.activeLegIndex ?? 0),
          Math.max(0, (displayRider?.legs.length ?? 1) - 1),
        )
      : 0;
    const activeLeg = displayRider?.legs[displayLegIdx];

    // Check every roster row formatting & station vs. train agreement (Invariant #1)
    for (const r of session.riders) {
      const loc = resolveRiderActiveLocation(r, session);
      const rPlan = session.itinerary?.riders.find((rp) => rp.riderId === r.id);
      const rLeg = rPlan?.legs[Math.max(0, r.activeLegIndex ?? 0)];
      const prog = formatRiderProgressText(
        r,
        loc.arrived ? loc.mapStationId : null,
        loc.stationId,
        Boolean(session.itinerary),
        rLeg,
      );
      if (loc.boardedTripId === null && prog.text) {
        expect(prog.text.startsWith("On train"), `Invariant #1 failed: ${prog.text}`).toBe(false);
      }
      assertNoRawCodesOrNaN(prog.text, `progress(${r.id})`);
    }

    // Countdown (Invariant #2)
    const countdown = deriveSyncCountdownState({
      session,
      activeItinerary: session.itinerary,
      myRider,
      displayRider,
      displayLegIdx,
      activeLeg,
      nowSec,
    });
    if (countdown && myRider && activeLeg) {
      const preDeparture = myRider.departedLegTripId === null;
      const farArrival = nowSec === null || activeLeg.arrivalSec - nowSec > 30;
      if (preDeparture || farArrival) {
        expect(
          countdown.headlineOverride,
          `Invariant #2 premature "Arriving now" (preDep=${preDeparture}, farArr=${farArrival})`,
        ).not.toBe("Arriving now");
      }
      assertNoRawCodesOrNaN(countdown.subtitle, "countdown.subtitle");
      assertNoRawCodesOrNaN(countdown.headlineOverride, "countdown.headlineOverride");
      assertNoRawCodesOrNaN(countdown.titleText, "countdown.titleText");
    }

    // Missed stop visibility (Invariant #3)
    if (
      myRider &&
      myRider.departedLegTripId === null &&
      (myRider.progress === "BOARDED" || myRider.progress === "ARRIVAL_PROMPT")
    ) {
      expect(
        canShowMissedStop(myRider, activeLeg, nowSec, nowMs),
        `Invariant #3 failed for pre-departure rider ${myRider.id}`,
      ).toBe(false);
    }

    // Terminated tab title (Invariant #4)
    const title = deriveSyncDocumentTitle({
      terminatedMessage,
      session,
      normalized: session.code,
      countdownState: countdown,
    });
    assertNoRawCodesOrNaN(title, "document.title");
    if (terminatedMessage !== null) {
      expect(title.startsWith("In sync"), `Invariant #4 leaked title: ${title}`).toBe(false);
      expect(title.startsWith("Plan updated"), `Invariant #4 leaked title: ${title}`).toBe(false);
    }

    // Mutually exclusive check-in actions (Invariant #5)
    const controls = deriveCheckinControlsState({
      session,
      myRider,
      activeLeg,
      nowSec,
      nowMs,
      isRecognizedRider: Boolean(myRider),
      sampleDataOnly: false,
    });
    expect(
      controls.inBoardingWindow && controls.isOnBoard,
      "Invariant #5: inBoardingWindow and isOnBoard cannot both be true",
    ).toBe(false);
    if (controls.isOnBoard && myRider?.manualOverride) {
      expect(controls.showNotOnThisTrain).toBe(false);
      const deadline = myRider.manualOverrideUndoDeadlineMs;
      const withinDeadline = deadline != null && (nowMs <= 0 || nowMs <= deadline);
      expect(controls.showOverrideRevertButton).toBe(withinDeadline);
    }
  }
}

describe("Train Sync Layer-1 pure view-model & UI invariants", () => {
  afterEach(() => {
    cleanup();
  });

  it("holds invariants 1-5 across real bart-math progression and golden lifecycle snapshots", () => {
    const serviceDate = findActiveWeekday();
    const baseTimeSec = 8 * 3600 + 30 * 60;
    const plan = planSync(
      STATIC_DATA,
      { updatedAtMs: 0, trips: {} },
      {
        riders: [
          { id: "r1", origin: "DUBL", earliestDepartureSec: baseTimeSec },
          { id: "r2", origin: "RICH", earliestDepartureSec: baseTimeSec },
          { id: "r3", origin: "WOAK", earliestDepartureSec: baseTimeSec },
        ],
        destination: "SFIA",
        serviceDate,
        timeSec: baseTimeSec,
      },
    );
    expect(plan).toBeTruthy();

    const r1Leg0 = plan!.riders[0]!.legs[0]!;
    const r2Leg0 = plan!.riders[1]!.legs[0]!;
    const r3Leg0 = plan!.riders[2]!.legs[0]!;
    const stepMs = (tSec: number) => serviceClockToEpochSec({ serviceDate, timeSec: tSec }) * 1000;

    // 1. Live bart-math tick progression for R1 (BOARDING_PROMPT -> early BOARDED -> IN_TRANSIT)
    let state1: SyncRiderProgressState = {
      id: "r1",
      origin: "DUBL",
      activeLegIndex: 0,
      progress: "WAITING",
      boardedTripId: null,
      departedLegTripId: null,
      progressUpdatedAtMs: stepMs(r1Leg0.departureSec - 1200),
    };
    const tPromptSec = r1Leg0.departureSec - 300;
    state1 = evaluateRiderProgressTick(
      STATIC_DATA,
      { updatedAtMs: stepMs(tPromptSec), trips: {} },
      plan!,
      state1,
      {
        nowMs: stepMs(tPromptSec),
        clock: { serviceDate, timeSec: tPromptSec },
        feedsFresh: true,
      },
    ).next;
    expect(state1.progress).toBe("BOARDING_PROMPT");

    // Advance early-boarded state past train departure -> departedLegTripId populates and invariants hold
    const tDepartedSec = r1Leg0.departureSec + 90;
    const boardedState: SyncRiderProgressState = {
      ...state1,
      progress: "BOARDED",
      boardedTripId: r1Leg0.tripId,
      departedLegTripId: null,
      progressUpdatedAtMs: stepMs(tPromptSec),
    };
    const departedTick = evaluateRiderProgressTick(
      STATIC_DATA,
      {
        updatedAtMs: stepMs(tDepartedSec),
        trips: { [r1Leg0.tripId]: { tripId: r1Leg0.tripId, serviceDate, delaySec: 0 } },
      },
      plan!,
      boardedState,
      {
        nowMs: stepMs(tDepartedSec),
        clock: { serviceDate, timeSec: tDepartedSec },
        feedsFresh: true,
      },
    ).next;
    expect(departedTick.departedLegTripId).toBe(r1Leg0.tripId);
    assertUiInvariantsAcrossPerspectives(
      buildGoldenSession(plan!, [
        makeSessionRider("r1", "Alice", "DUBL", {
          progress: departedTick.progress,
          boardedTripId: departedTick.boardedTripId,
          departedLegTripId: departedTick.departedLegTripId,
          liveTrainStatus: departedTick.liveTrainStatus ?? null,
        }),
        makeSessionRider("r2", "Bob", "RICH", { progress: "WAITING" }),
        makeSessionRider("r3", "Carol", "WOAK", { progress: "WAITING" }),
      ]),
      tDepartedSec,
      stepMs(tDepartedSec),
    );

    // 2. Early boarding (departedLegTripId === null) + premature ARRIVAL_PROMPT defense + final approach
    const earlyBoardTime = r1Leg0.departureSec - 90;
    const overrideDeadlineMs = stepMs(earlyBoardTime) + 180_000;
    const goldenSnapshots: Array<{
      session: SyncSession;
      nowSec: number | null;
      nowMs: number;
      terminated?: string;
    }> = [
      // Pre-departure early board + manual override inside 3m revert window
      {
        nowSec: earlyBoardTime,
        nowMs: stepMs(earlyBoardTime) + 30_000,
        session: buildGoldenSession(plan!, [
          makeSessionRider("r1", "Alice", "DUBL", {
            progress: "BOARDED",
            boardedTripId: r1Leg0.tripId,
            departedLegTripId: null,
            manualOverride: true,
            manualOverrideUndoDeadlineMs: overrideDeadlineMs,
            liveTrainStatus: {
              tripId: r1Leg0.tripId,
              lineId: r1Leg0.lineId,
              headsign: r1Leg0.headsign,
              status: "IN_TRANSIT",
              nextStationId: r1Leg0.originStationId,
              etaNextSec: 90,
              delaySec: 0,
              stopIndex: r1Leg0.originStopIndex,
            },
          }),
          makeSessionRider("r2", "Bob", "RICH", { progress: "ASSUMED_MISSED" }),
          makeSessionRider("r3", "Carol", "WOAK", { progress: "WAITING" }),
        ]),
      },
      // Manual override after 3m deadline expiry + transfer handoff waiting + pre-departure ARRIVAL_PROMPT edge
      {
        nowSec: r1Leg0.arrivalSec - 120,
        nowMs: overrideDeadlineMs + 5_000,
        session: buildGoldenSession(
          plan!,
          [
            makeSessionRider("r1", "Alice", "DUBL", {
              progress: "ARRIVAL_PROMPT",
              boardedTripId: r1Leg0.tripId,
              departedLegTripId: null, // Invariant #2/#3 must hold even if status says ARRIVAL_PROMPT
              manualOverride: true,
              manualOverrideUndoDeadlineMs: overrideDeadlineMs,
            }),
            makeSessionRider("r2", "Bob", plan!.riders[1]!.legs[1]?.originStationId ?? "MCAR", {
              progress: "WAITING",
              activeLegIndex: Math.min(1, plan!.riders[1]!.legs.length - 1),
              previousBoardedTripId: r2Leg0.tripId,
            }),
            makeSessionRider("r3", "Carol", "WOAK", {
              progress: "BOARDED",
              boardedTripId: r3Leg0.tripId,
              departedLegTripId: r3Leg0.tripId,
            }),
          ],
          { status: "ADJUSTED", planChanged: true, lastChangeSummary: "Updated transfer timing" },
        ),
      },
      // True departed ARRIVAL_PROMPT far (>30s) then imminent (<=30s) and terminated tab check
      {
        nowSec: r3Leg0.arrivalSec - 90,
        nowMs: stepMs(r3Leg0.arrivalSec - 90),
        session: buildGoldenSession(plan!, [
          makeSessionRider("r1", "Alice", "SFIA", { progress: "ARRIVED" }),
          makeSessionRider("r2", "Bob", "RICH", { progress: "MISSED" }),
          makeSessionRider("r3", "Carol", "WOAK", {
            progress: "ARRIVAL_PROMPT",
            boardedTripId: r3Leg0.tripId,
            departedLegTripId: r3Leg0.tripId,
          }),
        ]),
        terminated: "You were removed from this sync by the host.",
      },
      {
        nowSec: r3Leg0.arrivalSec - 15,
        nowMs: stepMs(r3Leg0.arrivalSec - 15),
        session: buildGoldenSession(plan!, [
          makeSessionRider("r1", "Alice", "SFIA", { progress: "ARRIVED" }),
          makeSessionRider("r2", "Bob", "RICH", { progress: "ARRIVED" }),
          makeSessionRider("r3", "Carol", "WOAK", {
            progress: "ARRIVAL_PROMPT",
            boardedTripId: r3Leg0.tripId,
            departedLegTripId: r3Leg0.tripId,
          }),
        ]),
      },
    ];

    for (const snap of goldenSnapshots) {
      assertUiInvariantsAcrossPerspectives(
        snap.session,
        snap.nowSec,
        snap.nowMs,
        snap.terminated ?? null,
      );
    }

    // Confirm final approach <= 30s once departed genuinely renders "Arriving now"
    const imminentCountdown = deriveSyncCountdownState({
      session: goldenSnapshots[3]!.session,
      activeItinerary: plan!,
      myRider: goldenSnapshots[3]!.session.riders[2]!,
      displayRider: plan!.riders[2]!,
      displayLegIdx: 0,
      activeLeg: r3Leg0,
      nowSec: r3Leg0.arrivalSec - 15,
    });
    expect(imminentCountdown?.headlineOverride).toBe("Arriving now");

    // Confirm null nowSec never returns "Arriving now"
    const nullSecCountdown = deriveSyncCountdownState({
      session: goldenSnapshots[3]!.session,
      activeItinerary: plan!,
      myRider: goldenSnapshots[3]!.session.riders[2]!,
      displayRider: plan!.riders[2]!,
      displayLegIdx: 0,
      activeLeg: r3Leg0,
      nowSec: null,
    });
    expect(nullSecCountdown?.headlineOverride).toBe("Arriving");
  });

  it("Invariant #6: renders MergeDiagram and RiderList cleanly in jsdom for 2-, 3-, and 4-rider sessions", () => {
    if (typeof window.matchMedia !== "function") {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }),
      });
    }
    const serviceDate = findActiveWeekday();
    const baseTimeSec = 8 * 3600 + 30 * 60;
    const riderSets: Array<Array<{ id: string; label: string; origin: StationId }>> = [
      [
        { id: "r1", label: "Alice", origin: "ROCK" },
        { id: "r2", label: "Bob", origin: "19TH" },
      ],
      [
        { id: "r1", label: "Alice", origin: "ROCK" },
        { id: "r2", label: "Bob", origin: "19TH" },
        { id: "r3", label: "Carol", origin: "MCAR" },
      ],
      [
        { id: "r1", label: "Alice", origin: "ROCK" },
        { id: "r2", label: "Bob", origin: "19TH" },
        { id: "r3", label: "Carol", origin: "MCAR" },
        { id: "r4", label: "Dave", origin: "WOAK" },
      ],
    ];

    for (const group of riderSets) {
      const plan = planSync(
        STATIC_DATA,
        { updatedAtMs: 0, trips: {} },
        {
          riders: group.map((r) => ({
            id: r.id,
            origin: r.origin,
            earliestDepartureSec: baseTimeSec,
          })),
          destination: "EMBR",
          serviceDate,
          timeSec: baseTimeSec,
        },
      );
      expect(plan).toBeTruthy();

      const session = buildGoldenSession(
        plan!,
        group.map((r, i) =>
          makeSessionRider(r.id, r.label, r.origin, {
            progress: i === 0 ? "BOARDED" : "WAITING",
            boardedTripId: i === 0 ? plan!.riders[0]!.legs[0]!.tripId : null,
          }),
        ),
      );

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const res = render(
          createElement(
            "div",
            null,
            createElement(MergeDiagram, {
              itinerary: plan!,
              riderNames: group.map((r) => r.label),
              localRiderId: "r1",
              localProgress: "BOARDED",
              localActiveLegIndex: 0,
              localDepartedLegTripId: null,
            }),
            createElement(RiderList, {
              session,
              myRiderId: "r1",
              nowMs: serviceClockToEpochSec({ serviceDate, timeSec: baseTimeSec }) * 1000,
            }),
          ),
        );
        expect(res.container.querySelectorAll("svg").length).toBeGreaterThanOrEqual(1);
        expect(res.container.textContent).toContain(`Riders (${group.length}/4)`);
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        cleanup();
      }
    }
  });
});
