import type { Disruption } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import { MAP_LINE_STATION_ORDERS } from "@/generated/map-geo";
import { buildLineSchematics } from "@/lib/line-schematic";
import type { TrackedTrain } from "@/lib/types";

function makeTrain(
  tripId: string,
  partial: Partial<TrackedTrain> & Pick<TrackedTrain, "lineId" | "previousStationId" | "nextStationId">,
): TrackedTrain {
  return {
    tripId,
    routeId: "1",
    headsign: "Antioch",
    directionId: 0,
    lat: 37.78,
    lng: -122.4,
    bearingDeg: 45,
    status: "IN_TRANSIT",
    nextPlatformStopId: "M16-2",
    nextPlatformCode: "2",
    progress: 0.5,
    delaySec: 0,
    etaNextSec: 60,
    realtime: true,
    approximate: true,
    upcomingStops: [],
    ...partial,
  };
}

describe("buildLineSchematics (T-42)", () => {
  it("projects evenly-spaced stations from MAP_LINE_STATION_ORDERS and interpolates trains across hops and branches", () => {
    const yellowOrder = MAP_LINE_STATION_ORDERS.yellow!;
    const embrIdx = yellowOrder.indexOf("EMBR");
    const woakIdx = yellowOrder.indexOf("WOAK");
    const mlbrIdx = yellowOrder.indexOf("MLBR");
    const sbrnIdx = yellowOrder.indexOf("SBRN");
    const antyIdx = yellowOrder.indexOf("ANTC");

    const trains: TrackedTrain[] = [
      // Mid-segment in direction 0 (EMBR -> WOAK at 0.4)
      makeTrain("Y-FWD", {
        lineId: "yellow",
        directionId: 0,
        previousStationId: "EMBR",
        nextStationId: "WOAK",
        progress: 0.4,
        delaySec: 240,
      }),
      // Branch skip-stop in direction 0 (MLBR -> SBRN skipping SFIA at 0.5 => index (0 + 2)/2 = 1)
      makeTrain("Y-BRANCH", {
        lineId: "yellow",
        directionId: 0,
        previousStationId: "MLBR",
        nextStationId: "SBRN",
        progress: 0.5,
      }),
      // AT_STATION held train going reverse (ANTC -> PCTR, AT_STATION at PCTR)
      makeTrain("Y-REV-HELD", {
        lineId: "yellow",
        directionId: 1,
        status: "AT_STATION",
        previousStationId: "ANTC",
        nextStationId: "PCTR",
        progress: 0,
        delaySec: 420,
        heldSec: 300,
      }),
    ];

    const [yellow] = buildLineSchematics(trains, [], { lineIds: ["yellow"] });
    expect(yellow).toBeDefined();
    expect(yellow!.stationIds).toEqual(yellowOrder);

    const fwd = yellow!.trains.find((t) => t.tripId === "Y-FWD")!;
    expect(fwd.stripDirection).toBe(0);
    expect(fwd.positionIndex).toBeCloseTo(embrIdx + (woakIdx - embrIdx) * 0.4, 5);
    expect(fwd.isDelayed).toBe(true);
    expect(fwd.delayMinutes).toBe(4);
    expect(fwd.isHeld).toBe(false);

    const branch = yellow!.trains.find((t) => t.tripId === "Y-BRANCH")!;
    expect(branch.stripDirection).toBe(0);
    expect(branch.positionIndex).toBeCloseTo(mlbrIdx + (sbrnIdx - mlbrIdx) * 0.5, 5);

    const revHeld = yellow!.trains.find((t) => t.tripId === "Y-REV-HELD")!;
    expect(revHeld.stripDirection).toBe(1);
    expect(revHeld.positionIndex).toBe(antyIdx - 1);
    expect(revHeld.isHeld).toBe(true);
    expect(revHeld.heldMinutes).toBe(5);
  });

  it("computes notable inter-train station gaps per direction", () => {
    const trains: TrackedTrain[] = [
      makeTrain("B-1", {
        lineId: "blue",
        directionId: 0,
        status: "AT_STATION",
        previousStationId: "DALY",
        nextStationId: "DALY",
        progress: 0,
      }),
      makeTrain("B-2", {
        lineId: "blue",
        directionId: 0,
        status: "AT_STATION",
        previousStationId: "EMBR",
        nextStationId: "EMBR",
        progress: 0,
      }),
    ];

    const blueOrder = MAP_LINE_STATION_ORDERS.blue!;
    const expectedSpan = blueOrder.indexOf("EMBR") - blueOrder.indexOf("DALY");
    const [blue] = buildLineSchematics(trains, [], { lineIds: ["blue"] });
    expect(blue!.gaps.length).toBe(1);
    expect(blue!.gaps[0]).toMatchObject({
      direction: 0,
      stationSpan: expectedSpan,
    });
  });

  it("projects T-29 disruptions onto station index ranges and ignores off-line stations", () => {
    const disruptions: Disruption[] = [
      {
        id: "d-closed",
        kind: "no-service",
        cause: "schedule",
        lineId: "red",
        directionId: null,
        stationIds: ["MLBR", "SFIA", "SBRN", "DALY"],
        sinceMs: 1_000,
        alertIds: [],
      },
      {
        id: "d-late",
        kind: "delayed",
        cause: "late-trains",
        lineId: "red",
        directionId: 0,
        stationIds: ["MONT", "EMBR", "WOAK"],
        delaySec: 360,
        sinceMs: 2_000,
        alertIds: [],
      },
    ];
    const offLineTrain = makeTrain("BAD", {
      lineId: "red",
      previousStationId: "XXXX",
      nextStationId: "DUBL",
    });

    const [red] = buildLineSchematics([offLineTrain], disruptions, { lineIds: ["red"] });
    expect(red!.trains).toEqual([]);
    expect(red!.disruptions).toHaveLength(2);
    expect(red!.disruptions[0]).toMatchObject({
      id: "d-closed",
      kind: "no-service",
      startIndex: 0,
      endIndex: 5,
    });
  });
});
