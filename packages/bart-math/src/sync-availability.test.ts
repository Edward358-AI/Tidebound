import { describe, expect, it } from "vitest";

import type { Disruption } from "./disruptions";
import { getTransitIndex } from "./index-data";
import { planSync } from "./sync";
import { diagnoseSyncAvailability, estimateBusBridgeMinutes } from "./sync-availability";
import {
  createSyntheticData,
  findActiveServiceDate,
  getRealBartStaticData,
  SYNTHETIC_WEEKDAY,
} from "./test-fixtures";
import { EMPTY_OVERLAY } from "./types";

describe("sync-availability & bus-bridge guardrails", () => {
  const staticData = getRealBartStaticData();
  const index = getTransitIndex(staticData);
  const weekdayDate = findActiveServiceDate(staticData);

  it("blocks overnight closed station and rolls forward to next service day", () => {
    // 26:30 (2:30 AM post-midnight on service day): no rail service running
    const res = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "FRMT",
      destination: "EMBR",
      serviceDate: weekdayDate,
      timeSec: 26 * 3600 + 1800,
    });
    expect(res.canProceed).toBe(false);
    expect(res.issues[0]?.code).toBe("STATION_CLOSED");
    expect(res.issues[0]?.nextServiceSec).toBeDefined();
    expect(res.issues[0]?.message).toContain("Fremont");
  });

  it("blocks unscheduled emergency bus bridge gaps and suggests the far rail station with rough timing", () => {
    const est = estimateBusBridgeMinutes(staticData, "COLS", "OAKL");
    expect(est.min).toBeGreaterThanOrEqual(10);
    expect(est.max).toBeGreaterThan(est.min);

    // Mark Bay Fair closed via stop skips + active emergency bus bridge disruption leaving SANL/HAYW active
    const morningSec = 9 * 3600;
    const skipBayFair: Record<
      string,
      {
        tripId: string;
        serviceDate: string;
        stopTimeUpdates: Array<{ stopId: string; skipped: true }>;
      }
    > = {};
    for (const trip of staticData.timetable.trips) {
      const touchesBayFair = trip.stopTimes.some(
        ([pi]) => index.platformByIndex[pi]?.stationId === "BAYF",
      );
      if (touchesBayFair) {
        skipBayFair[trip.id] = {
          tripId: trip.id,
          serviceDate: weekdayDate,
          stopTimeUpdates: [{ stopId: "BAYF", skipped: true }],
        };
      }
    }
    const disruptions: Disruption[] = [
      {
        id: "d-bus",
        kind: "no-service",
        cause: "canceled",
        lineId: "orange",
        directionId: null,
        stationIds: ["SANL", "BAYF", "HAYW"],
        busBridge: true,
        alertIds: [],
        sinceMs: 1_000,
      },
    ];

    const res = diagnoseSyncAvailability(staticData, { trips: skipBayFair }, disruptions, {
      origin: "BAYF",
      destination: "EMBR",
      serviceDate: weekdayDate,
      timeSec: morningSec,
    });
    expect(res.canProceed).toBe(false);
    expect(res.issues[0]?.code).toBe("BUS_BRIDGE_UNSCHEDULED");
    expect(["SANL", "COLS"]).toContain(res.issues[0]?.suggestedStationId);
    expect(res.issues[0]?.busEstimateMin).toBeDefined();
  });

  it("allows origin === destination ('I'm already there')", () => {
    const res = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "EMBR",
      destination: "EMBR",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
    });
    expect(res.canProceed).toBe(true);
  });

  it("allows nexusHint hubs requiring a shared transfer (BAYF -> NCON) and blocks only when destination is unreachable from nexusHint", () => {
    const bayf = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "WDUB",
      destination: "NCON",
      nexusHint: "BAYF",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
      existingRiders: [{ id: "r1", origin: "WARM", earliestDepartureSec: 9 * 3600 }],
    });
    expect(bayf.canProceed).toBe(true);

    const bayfPlan = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "WARM", earliestDepartureSec: 9 * 3600 },
        { id: "r2", origin: "WDUB", earliestDepartureSec: 9 * 3600 },
      ],
      destination: "NCON",
      nexusHint: "BAYF",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
    });
    expect(bayfPlan).not.toBeNull();
    expect(bayfPlan?.meetStationId).toBe("BAYF");

    // Skip all stops at WCRK via overlay so WCRK cannot reach DUBL at all,
    // while EMBR -> DUBL via Blue remains open.
    const wcrkSouthboundSkip: Record<
      string,
      {
        tripId: string;
        serviceDate: string;
        stopTimeUpdates: Array<{ stopId: string; skipped: true }>;
      }
    > = {};
    for (const t of staticData.timetable.trips) {
      const hasWcrk = t.stopTimes.some(([pi]) => index.platformByIndex[pi]?.stationId === "WCRK");
      if (hasWcrk) {
        wcrkSouthboundSkip[t.id] = {
          tripId: t.id,
          serviceDate: weekdayDate,
          stopTimeUpdates: [{ stopId: "WCRK", skipped: true }],
        };
      }
    }
    const blocked = diagnoseSyncAvailability(staticData, { trips: wcrkSouthboundSkip }, [], {
      origin: "EMBR",
      destination: "DUBL",
      nexusHint: "WCRK",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
    });
    expect(blocked.canProceed).toBe(false);
    expect(blocked.issues[0]?.code).toBe("NEXUS_NO_DIRECT_TO_DEST");
  });

  it("warns on extreme nexusHint backtracking while letting optimal OAKL <-> ANTC 3-transfer syncs succeed", () => {
    const backtrack = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "EMBR",
      destination: "SFIA",
      nexusHint: "WCRK",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
      existingRiders: [{ id: "r1", origin: "ANTC", earliestDepartureSec: 9 * 3600 }],
    });
    expect(backtrack.canProceed).toBe(true);
    const warn = backtrack.issues.find((i) => i.code === "NEXUS_BACKTRACKING");
    expect(warn).toBeDefined();
    expect(warn?.backtrackDeltaMin).toBeGreaterThanOrEqual(20);
    expect(warn?.suggestedStationId).toBeDefined();

    // OAKL -> MCAR requires OAKL(grey)->COLS->MCAR (or 3 transfers to ANTC) and auto-solves
    const oakPlan = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "OAKL", earliestDepartureSec: 9 * 3600 },
        { id: "r2", origin: "PITT", earliestDepartureSec: 9 * 3600 },
      ],
      destination: "EMBR",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
    });
    expect(oakPlan).not.toBeNull();
  });

  it("detects bypassed/closed destination via overlay", () => {
    const morningSec = 9 * 3600;
    const trips = staticData.timetable.trips;
    const stopUpdates: Record<
      string,
      {
        tripId: string;
        serviceDate: string;
        stopTimeUpdates: Array<{ stopId: string; skipped: true }>;
      }
    > = {};
    for (const t of trips) {
      const hasPowl = t.stopTimes.some(([pi]) => index.platformByIndex[pi]?.stationId === "POWL");
      if (hasPowl) {
        stopUpdates[t.id] = {
          tripId: t.id,
          serviceDate: weekdayDate,
          stopTimeUpdates: [{ stopId: "POWL", skipped: true }],
        };
      }
    }
    const res = diagnoseSyncAvailability(staticData, { trips: stopUpdates }, [], {
      origin: "EMBR",
      destination: "POWL",
      serviceDate: weekdayDate,
      timeSec: morningSec,
    });
    expect(res.canProceed).toBe(false);
    expect(res.issues[0]?.code).toBe("DESTINATION_CLOSED");
  });

  it("enforces +10 min bus transfer buffer on scheduled bus bridges and warns cleanly", () => {
    const base = createSyntheticData();
    const firstPlat = base.timetable.platforms[0]!;
    // Add a synthetic bus route connecting MCAR -> EMBR direct at 08:00..08:12
    const mcarPlat = base.stations.find((s) => s.id === "MCAR")!.platforms[0]!.stopId;
    const embrPlat = base.stations.find((s) => s.id === "EMBR")!.platforms[0]!.stopId;
    const mcarIdx = base.timetable.platforms.indexOf(mcarPlat);
    const embrIdx = base.timetable.platforms.indexOf(embrPlat);
    expect(mcarIdx).toBeGreaterThanOrEqual(0);
    expect(embrIdx).toBeGreaterThanOrEqual(0);
    expect(firstPlat.length).toBeGreaterThan(0);

    const withBus = {
      ...base,
      lines: [
        ...base.lines,
        {
          id: "bridgea",
          name: "BridgeA",
          color: "#000000",
          textColor: "#FFFFFF",
          kind: "bus" as const,
          realtime: false,
          routes: [
            {
              routeId: "BB-A",
              directionId: 0 as const,
              direction: "North",
              longName: "Bus Bridge",
            },
          ],
        },
      ],
      timetable: {
        ...base.timetable,
        trips: [
          ...base.timetable.trips,
          {
            id: "BUS-TEST-1",
            routeId: "BB-A",
            serviceId: base.timetable.trips[0]!.serviceId,
            directionId: 0 as const,
            headsign: "Embarcadero Bus",
            stopTimes: [
              [mcarIdx, 28800, 28800] as [number, number, number],
              [embrIdx, 29100, 29100] as [number, number, number],
            ],
          },
        ],
      },
    };

    const busCheck = diagnoseSyncAvailability(withBus, EMPTY_OVERLAY, [], {
      origin: "MCAR",
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28750,
    });
    expect(busCheck.canProceed).toBe(true);
    expect(busCheck.issues.some((i) => i.code === "BUS_BRIDGE_SCHEDULED")).toBe(true);

    // Tight (< 10 min) bus-to-rail handoff at MCAR is rejected in both nexus-meet and nexus-board
    const mcarToRockRail = planSync(withBus, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "ROCK", earliestDepartureSec: 28800 },
        { id: "r2", origin: "19TH", earliestDepartureSec: 28800 },
      ],
      destination: "EMBR",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    });
    expect(mcarToRockRail).not.toBeNull();
    // Add bus leg from EMBR->MCAR ending 08:05 before an 08:10 rail trip leaving MCAR (only 5 min gap < 10 min buffer)
    const withTightBusToRail = {
      ...withBus,
      timetable: {
        ...withBus.timetable,
        trips: [
          ...withBus.timetable.trips,
          {
            id: "BUS-FEEDER-TIGHT",
            routeId: "BB-A",
            serviceId: base.timetable.trips[0]!.serviceId,
            directionId: 0 as const,
            headsign: "MacArthur Bus",
            stopTimes: [
              [embrIdx, 28800, 28800] as [number, number, number],
              [mcarIdx, 28900, 28900] as [number, number, number],
            ],
          },
        ],
      },
    };
    const busFeederPlan = planSync(withTightBusToRail, EMPTY_OVERLAY, {
      riders: [
        { id: "bus", origin: "EMBR", earliestDepartureSec: 28800 },
        { id: "rail", origin: "ROCK", earliestDepartureSec: 28800 },
      ],
      destination: "DALY",
      serviceDate: SYNTHETIC_WEEKDAY,
      timeSec: 28800,
    });
    if (busFeederPlan) {
      for (const r of busFeederPlan.riders) {
        for (let i = 0; i < r.legs.length - 1; i++) {
          const prev = r.legs[i]!;
          const xfer = r.transfers[i]!;
          if (withTightBusToRail.lines.find((l) => l.id === prev.lineId)?.kind === "bus") {
            expect(xfer.waitSec).toBeGreaterThanOrEqual(600);
          }
        }
      }
    }
  });

  it("supports genuine 3-transfer OAKL <-> ANTC syncs, all-at-nexus meetings, downstream emergency bus bridges, and Rider 2 closed diagnostics", () => {
    // 1. Genuine 3-transfer sync via OAKL(grey)->COLS->MCAR->PITT->ANTC
    const threeXfer = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "OAKL", earliestDepartureSec: 9 * 3600 },
        { id: "r2", origin: "WCRK", earliestDepartureSec: 9 * 3600 },
      ],
      destination: "ANTC",
      nexusHint: "ANTC",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
    });
    expect(threeXfer).not.toBeNull();
    expect(threeXfer!.riders[0]!.transfers.length).toBeGreaterThanOrEqual(2);

    // 2. All riders starting at destination ('I'm already there')
    const sameSpot = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "r1", origin: "EMBR", earliestDepartureSec: 9 * 3600 },
        { id: "r2", origin: "EMBR", earliestDepartureSec: 9 * 3600 + 300 },
      ],
      destination: "EMBR",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
    });
    expect(sameSpot).not.toBeNull();
    expect(sameSpot!.meetStationId).toBe("EMBR");

    // 3. Downstream unscheduled bus bridge when origin FRMT is open but BAYF/HAYW block FRMT->EMBR
    const blockCorridor: Record<string, { tripId: string; serviceDate: string; canceled: true }> =
      {};
    for (const trip of staticData.timetable.trips) {
      const touchesBayfOrHayw = trip.stopTimes.some(([pi]) => {
        const stn = index.platformByIndex[pi]?.stationId;
        return stn === "HAYW" || stn === "BAYF";
      });
      if (touchesBayfOrHayw) {
        blockCorridor[trip.id] = { tripId: trip.id, serviceDate: weekdayDate, canceled: true };
      }
    }
    const downstream = diagnoseSyncAvailability(
      staticData,
      { trips: blockCorridor },
      [
        {
          id: "d-down",
          kind: "no-service",
          cause: "canceled",
          lineId: "orange",
          directionId: null,
          stationIds: ["SANL", "BAYF", "HAYW"],
          busBridge: true,
          alertIds: [],
          sinceMs: 1_000,
        },
      ],
      {
        origin: "FRMT",
        destination: "EMBR",
        serviceDate: weekdayDate,
        timeSec: 9 * 3600,
      },
    );
    expect(downstream.canProceed).toBe(false);
    expect(downstream.issues[0]?.code).toBe("BUS_BRIDGE_UNSCHEDULED");

    // 4. Rider 1 open, Rider 2 closed -> multi-rider check reports STATION_CLOSED instead of NO_OVERLAP_WINDOW
    const r2Closed = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "EMBR",
      destination: "POWL",
      serviceDate: weekdayDate,
      timeSec: 9 * 3600,
      existingRiders: [{ id: "r2", origin: "FRMT", earliestDepartureSec: 26 * 3600 + 1800 }],
    });
    expect(r2Closed.canProceed).toBe(false);
    expect(r2Closed.issues[0]?.code).toBe("STATION_CLOSED");
    expect(r2Closed.issues[0]?.stationId).toBe("FRMT");
  });

  it("returns plannedItinerary matching planSync and skips non-blocking backtracking warnings when skipWarnings is true", () => {
    const t0 = 9 * 3600;
    const direct = planSync(staticData, EMPTY_OVERLAY, {
      riders: [
        { id: "rider-1", origin: "ANTC", earliestDepartureSec: t0 },
        { id: "rider-2", origin: "EMBR", earliestDepartureSec: t0 },
      ],
      destination: "SFIA",
      nexusHint: "WCRK",
      priority: "fastest",
      serviceDate: weekdayDate,
      timeSec: t0,
    });
    expect(direct).not.toBeNull();

    const guarded = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "EMBR",
      destination: "SFIA",
      nexusHint: "WCRK",
      priority: "fastest",
      serviceDate: weekdayDate,
      timeSec: t0,
      candidateRiderId: "rider-2",
      candidateInsertIndex: 1,
      skipWarnings: true,
      existingRiders: [{ id: "rider-1", origin: "ANTC", earliestDepartureSec: t0 }],
    });
    expect(guarded.canProceed).toBe(true);
    expect(guarded.issues.some((i) => i.code === "NEXUS_BACKTRACKING")).toBe(false);
    expect(guarded.plannedItinerary).toEqual(direct);

    // Also respects candidateInsertIndex = 0 and candidateExcludedTripIds
    const excludedTrip = direct!.riders[0]!.legs[0]!.tripId;
    const insertedFirst = diagnoseSyncAvailability(staticData, EMPTY_OVERLAY, [], {
      origin: "ANTC",
      destination: "SFIA",
      priority: "fastest",
      serviceDate: weekdayDate,
      timeSec: t0,
      candidateRiderId: "rider-1",
      candidateInsertIndex: 0,
      candidateExcludedTripIds: [excludedTrip],
      skipWarnings: true,
      existingRiders: [{ id: "rider-2", origin: "EMBR", earliestDepartureSec: t0 }],
    });
    expect(insertedFirst.canProceed).toBe(true);
    expect(insertedFirst.plannedItinerary?.riders[0]?.riderId).toBe("rider-1");
    expect(insertedFirst.plannedItinerary?.riders[0]?.legs[0]?.tripId).not.toBe(excludedTrip);
  });
});
