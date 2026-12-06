import type { SyncItinerary, TripLeg } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import {
  canShowMissedStop,
  didLocalTrainChange,
  diffItineraryFields,
  formatArrivalCountdown,
  formatBoardingCountdown,
  pickLocalRiderPlan,
  resolveBreakBannerActor,
  resolveRiderActiveLocation,
} from "./sync-perspective";

const baseItinerary = {
  kind: "same-train",
  serviceDate: "20261203",
  meetStationId: "BAYF",
  meetTimeSec: 36_000,
  sharedTripId: "T-SHARED",
  sharedLineId: "green",
  destination: "EMBR",
  withinPadding: true,
  scoreSec: 100,
  request: {
    timeSec: 34_800,
    riders: [
      { id: "rider-1", origin: "FRMT", earliestDepartureSec: 34_800 },
      { id: "rider-2", origin: "HAYW", earliestDepartureSec: 35_000 },
    ],
    padding: { minMinutes: 5, maxMinutes: 8 },
  },
  riders: [
    {
      riderId: "rider-1",
      origin: "FRMT",
      departureSec: 35_100,
      finalArrivalSec: 37_800,
      arrivalAtMeetSec: 36_000,
      meetWaitSec: 0,
      approachLegs: [],
      approachTransfers: [],
      sharedLeg: null,
      legs: [{ originPlatformCode: "2" }],
      transfers: [],
      instructions: ["Board at Fremont"],
    },
    {
      riderId: "rider-2",
      origin: "HAYW",
      departureSec: 35_700,
      finalArrivalSec: 37_800,
      arrivalAtMeetSec: 36_000,
      meetWaitSec: 0,
      approachLegs: [],
      approachTransfers: [],
      sharedLeg: null,
      legs: [{ originPlatformCode: "1" }],
      transfers: [],
      instructions: ["Board at Hayward"],
    },
  ],
} as unknown as SyncItinerary;

describe("sync-perspective helpers", () => {
  it("picks Rider 2's own origin, platform, and instructions when myRiderId is rider-2", () => {
    const plan = pickLocalRiderPlan(baseItinerary, "rider-2")!;
    expect(plan.origin).toBe("HAYW");
    expect(plan.legs[0]!.originPlatformCode).toBe("1");
    expect(plan.instructions).toEqual(["Board at Hayward"]);
  });

  it("diffs departure shifts against the local rider's leg instead of Rider 1", () => {
    const shifted = structuredClone(baseItinerary);
    shifted.riders[1]!.departureSec += 180;
    expect(diffItineraryFields(baseItinerary, shifted, "rider-1")).toBeUndefined();
    expect(diffItineraryFields(baseItinerary, shifted, "rider-2")).toEqual({
      departureTime: true,
    });
  });

  it("resolves break banner attribution from Rider 2's point of view", () => {
    const session = {
      riders: [
        { id: "rider-1", label: "Alice", origin: "FRMT" as const, joinedAtMs: 0 },
        { id: "rider-2", label: "Bob", origin: "HAYW" as const, joinedAtMs: 0 },
      ],
    };
    const r1Canceled = { kind: "TRIP_CANCELED" as const, riderId: "rider-1", message: "Canceled" };
    expect(resolveBreakBannerActor(session, "rider-2", r1Canceled)).toEqual({
      isSelf: false,
      friendLabel: "Alice",
    });
    expect(resolveBreakBannerActor(session, "rider-1", r1Canceled)).toEqual({
      isSelf: true,
      friendLabel: "Bob",
    });

    // Multi-rider (3+ riders): break by rider-3 blames rider-3 specifically, not rider-1
    const group = {
      riders: [
        ...session.riders,
        { id: "rider-3", label: "Carol", origin: "OAKL" as const, joinedAtMs: 0 },
      ],
    };
    const r3Canceled = { kind: "TRIP_CANCELED" as const, riderId: "rider-3", message: "Canceled" };
    expect(resolveBreakBannerActor(group, "rider-2", r3Canceled)).toEqual({
      isSelf: false,
      friendLabel: "Carol",
    });
  });

  it("only shows Missed stop when in transit to or past the leg's actual stopping point", () => {
    const leg: Pick<
      TripLeg,
      "destinationStationId" | "destinationStopIndex" | "departureSec" | "arrivalSec"
    > = {
      destinationStationId: "EMBR",
      destinationStopIndex: 5,
      departureSec: 36_000,
      arrivalSec: 36_900,
    };

    // Stops ahead of destination -> hidden
    expect(
      canShowMissedStop(
        {
          progress: "BOARDED",
          boardedTripId: "T1",
          liveTrainStatus: {
            tripId: "T1",
            lineId: "yellow",
            headsign: "SFO",
            status: "IN_TRANSIT",
            nextStationId: "WOAK",
            etaNextSec: 120,
            delaySec: 0,
            stopIndex: 4,
          },
        },
        leg,
        36_300,
      ),
    ).toBe(false);

    // Next stop IS the stopping point (transfer or final) -> shown
    expect(
      canShowMissedStop(
        {
          progress: "BOARDED",
          boardedTripId: "T1",
          liveTrainStatus: {
            tripId: "T1",
            lineId: "yellow",
            headsign: "SFO",
            status: "IN_TRANSIT",
            nextStationId: "EMBR",
            etaNextSec: 90,
            delaySec: 0,
            stopIndex: 5,
          },
        },
        leg,
        36_700,
      ),
    ).toBe(true);

    // Overshot past stopping point -> shown
    expect(
      canShowMissedStop(
        {
          progress: "BOARDED",
          boardedTripId: "T1",
          liveTrainStatus: {
            tripId: "T1",
            lineId: "yellow",
            headsign: "SFO",
            status: "IN_TRANSIT",
            nextStationId: "MONT",
            etaNextSec: 60,
            delaySec: 0,
            stopIndex: 6,
          },
        },
        leg,
        36_950,
      ),
    ).toBe(true);

    // Scheduled/no liveTrainStatus fallback: hidden early, shown in arrival window or ARRIVAL_PROMPT
    expect(
      canShowMissedStop(
        { progress: "BOARDED", boardedTripId: "T1", liveTrainStatus: null },
        leg,
        36_300,
      ),
    ).toBe(false);
    expect(
      canShowMissedStop(
        { progress: "BOARDED", boardedTripId: "T1", liveTrainStatus: null },
        leg,
        36_700,
      ),
    ).toBe(true);
    expect(
      canShowMissedStop(
        { progress: "ARRIVAL_PROMPT", boardedTripId: "T1", liveTrainStatus: null },
        leg,
        36_700,
      ),
    ).toBe(true);

    // Post-transfer undo window: WAITING / BOARDING_PROMPT at activeLegIndex 1 with previousBoardedTripId
    expect(
      canShowMissedStop(
        {
          progress: "BOARDING_PROMPT",
          boardedTripId: null,
          previousBoardedTripId: "T0",
          activeLegIndex: 1,
          undoDeadlineMs: 100_000,
          liveTrainStatus: null,
        },
        leg,
        36_700,
        90_000,
      ),
    ).toBe(true);
    expect(
      canShowMissedStop(
        {
          progress: "BOARDING_PROMPT",
          boardedTripId: null,
          previousBoardedTripId: "T0",
          activeLegIndex: 1,
          undoDeadlineMs: 100_000,
          liveTrainStatus: null,
        },
        leg,
        36_700,
        110_000,
      ),
    ).toBe(false);

    // A-4: early manual Boarded check-in before train departs/reaches <=90s of exit hides Missed stop
    expect(
      canShowMissedStop(
        {
          progress: "BOARDED",
          boardedTripId: "T1",
          departedLegTripId: null,
          liveTrainStatus: {
            tripId: "T1",
            lineId: "yellow",
            headsign: "SFO",
            status: "IN_TRANSIT",
            nextStationId: "EMBR",
            etaNextSec: 240,
            delaySec: 0,
            stopIndex: 5,
          },
        },
        leg,
        35_700,
      ),
    ).toBe(false);
  });

  it("A-3: formatArrivalCountdown shows minutes remaining until final <1m arrival", () => {
    expect(formatArrivalCountdown(4)).toEqual({ headline: "Arriving", detail: "~4 min" });
    expect(formatArrivalCountdown(1)).toEqual({ headline: "Arriving", detail: "~1 min" });
    expect(formatArrivalCountdown(0)).toEqual({ headline: "Arriving now", detail: null });
    expect(formatArrivalCountdown(null)).toEqual({ headline: "Arriving now", detail: null });
  });

  it("S-5: formatBoardingCountdown does not clamp to 1 min once departureSec has passed", () => {
    expect(formatBoardingCountdown(36_000, 35_700, false)).toEqual({
      label: "Board in",
      minutes: 5,
      headlineOverride: undefined,
      titleText: "Board in 5 min",
    });
    expect(formatBoardingCountdown(36_000, 35_990, false)).toEqual({
      label: "Board in",
      minutes: null,
      headlineOverride: "Departing now",
      titleText: "Departing now",
    });
    expect(formatBoardingCountdown(36_000, 36_045, false)).toEqual({
      label: "Board in",
      minutes: null,
      headlineOverride: "Train departed",
      titleText: "Train departed",
    });
  });

  it("N-4: didLocalTrainChange returns false when only room kind changes and local rider keeps the same train", () => {
    const sameLeg: TripLeg = {
      tripId: "T-SHARED",
      routeId: "R1",
      lineId: "yellow",
      directionId: 1,
      headsign: "ANTC",
      originStationId: "19TH",
      originPlatformCode: "3",
      originPlatformStopId: "19TH_3",
      originStopIndex: 5,
      destinationStationId: "LAFY",
      destinationPlatformCode: "1",
      destinationPlatformStopId: "LAFY_1",
      destinationStopIndex: 10,
      departureSec: 36_000,
      scheduledDepartureSec: 36_000,
      departureDelaySec: 0,
      arrivalSec: 36_900,
      scheduledArrivalSec: 36_900,
      arrivalDelaySec: 0,
      stopCount: 5,
      realtime: true,
    };
    const prevItin: SyncItinerary = {
      ...baseItinerary,
      kind: "nexus-board",
      riders: [
        baseItinerary.riders[0]!,
        { ...baseItinerary.riders[1]!, legs: [sameLeg] },
      ],
    };
    const nextSameTrip: SyncItinerary = {
      ...prevItin,
      kind: "same-train",
      riders: [
        baseItinerary.riders[0]!,
        {
          ...baseItinerary.riders[1]!,
          legs: [{ ...sameLeg, departureSec: 35_982 }],
        },
      ],
    };
    expect(didLocalTrainChange(prevItin, nextSameTrip, "rider-2")).toBe(false);

    const nextDiffTrip: SyncItinerary = {
      ...nextSameTrip,
      riders: [
        baseItinerary.riders[0]!,
        {
          ...baseItinerary.riders[1]!,
          legs: [{ ...sameLeg, tripId: "T-OTHER", originPlatformCode: "1" }],
        },
      ],
    };
    expect(didLocalTrainChange(prevItin, nextDiffTrip, "rider-2")).toBe(true);
  });

  it("does not report a train change when a completed prior leg is trimmed after transfer", () => {
    const leg0 = {
      ...baseItinerary.riders[0]!.legs[0]!,
      tripId: "T-ORANGE",
      lineId: "orange",
      originStationId: "FTVL" as const,
      destinationStationId: "19TH" as const,
      originPlatformCode: "2",
    };
    const leg1 = {
      ...baseItinerary.riders[0]!.legs[0]!,
      tripId: "T-YELLOW",
      lineId: "yellow",
      originStationId: "19TH" as const,
      destinationStationId: "ROCK" as const,
      originPlatformCode: "3",
    };
    const prevMultiLeg: SyncItinerary = {
      ...baseItinerary,
      kind: "nexus-board",
      riders: [{ ...baseItinerary.riders[0]!, legs: [leg0, leg1] }, baseItinerary.riders[1]!],
    };
    const nextTrimmedSameYellow: SyncItinerary = {
      ...prevMultiLeg,
      kind: "same-train",
      riders: [{ ...baseItinerary.riders[0]!, legs: [leg1] }, baseItinerary.riders[1]!],
    };
    expect(didLocalTrainChange(prevMultiLeg, nextTrimmedSameYellow, "rider-1")).toBe(false);

    const nextTrimmedDiffYellow: SyncItinerary = {
      ...nextTrimmedSameYellow,
      riders: [
        { ...baseItinerary.riders[0]!, legs: [{ ...leg1, tripId: "T-YELLOW-2" }] },
        baseItinerary.riders[1]!,
      ],
    };
    expect(didLocalTrainChange(prevMultiLeg, nextTrimmedDiffYellow, "rider-1")).toBe(true);
  });

  it("shows active location only and hides origin once boarded, transferred, or arrived", () => {
    const multiLegItinerary = {
      ...baseItinerary,
      riders: [
        {
          ...baseItinerary.riders[0]!,
          legs: [{ originStationId: "FRMT" }, { originStationId: "BAYF" }],
        },
      ],
    } as unknown as SyncItinerary;
    const session = { destination: "EMBR" as const, itinerary: multiLegItinerary };

    expect(
      resolveRiderActiveLocation(
        { id: "rider-1", origin: "FRMT", progress: "WAITING", activeLegIndex: 0 },
        session,
      ),
    ).toEqual({
      stationId: "FRMT",
      boardedTripId: null,
      mapStationId: "FRMT",
      arrived: false,
    });

    // At transfer station on leg 2: shows transfer station instead of origin
    expect(
      resolveRiderActiveLocation(
        { id: "rider-1", origin: "FRMT", progress: "BOARDING_PROMPT", activeLegIndex: 1 },
        session,
      ),
    ).toEqual({
      stationId: "BAYF",
      boardedTripId: null,
      mapStationId: "BAYF",
      arrived: false,
    });

    // On train: hides starting station
    expect(
      resolveRiderActiveLocation(
        {
          id: "rider-1",
          origin: "FRMT",
          progress: "BOARDED",
          boardedTripId: "T-123",
          activeLegIndex: 0,
        },
        session,
      ),
    ).toEqual({
      stationId: null,
      boardedTripId: "T-123",
      mapStationId: "FRMT",
      arrived: false,
    });

    // Arrived: hides starting station and targets destination
    expect(
      resolveRiderActiveLocation(
        { id: "rider-1", origin: "FRMT", progress: "ARRIVED", activeLegIndex: 1 },
        session,
      ),
    ).toEqual({
      stationId: null,
      boardedTripId: null,
      mapStationId: "EMBR",
      arrived: true,
    });
  });
});
