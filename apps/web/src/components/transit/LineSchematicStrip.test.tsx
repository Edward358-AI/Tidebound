// @vitest-environment jsdom
import type { Disruption } from "@tidebound/bart-math";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LineSchematicStrip } from "@/components/transit/LineSchematicStrip";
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

describe("LineSchematicStrip (T-42)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders evenly-spaced stations, dual-direction trains, gap badges, disruption stretches, and handles clicks", () => {
    const trains: TrackedTrain[] = [
      makeTrain("Y-FWD-1", {
        lineId: "yellow",
        headsign: "Antioch",
        directionId: 0,
        previousStationId: "DALY",
        nextStationId: "BALB",
        progress: 0.5,
        delaySec: 240,
      }),
      makeTrain("Y-FWD-2", {
        lineId: "yellow",
        headsign: "Antioch",
        directionId: 0,
        previousStationId: "MCAR",
        nextStationId: "ROCK",
        progress: 0.25,
      }),
      makeTrain("Y-REV-1", {
        lineId: "yellow",
        headsign: "Millbrae",
        directionId: 1,
        previousStationId: "CONC",
        nextStationId: "PHIL",
        progress: 0.5,
        delaySec: 420,
        heldSec: 300,
      }),
    ];
    const disruptions: Disruption[] = [
      {
        id: "d-yel-delay",
        kind: "delayed",
        cause: "late-trains",
        lineId: "yellow",
        directionId: 0,
        stationIds: ["MONT", "EMBR", "WOAK"],
        delaySec: 360,
        sinceMs: 1_000,
        alertIds: [],
      },
    ];
    const onSelectTrain = vi.fn();
    const onSelectStation = vi.fn();

    render(
      <LineSchematicStrip
        trains={trains}
        disruptions={disruptions}
        activeLineIds={["yellow"]}
        onSelectTrain={onSelectTrain}
        onSelectStation={onSelectStation}
      />,
    );

    const yellowRegion = screen.getByRole("region", { name: /yellow line schematic/i });
    expect(within(yellowRegion).getByText("3 trains")).toBeTruthy();
    expect(within(yellowRegion).getByText("+4m")).toBeTruthy();
    expect(within(yellowRegion).getByText("Held")).toBeTruthy();
    expect(within(yellowRegion).getByText(/stop gap/i)).toBeTruthy();

    fireEvent.click(within(yellowRegion).getByRole("button", { name: /near balboa park, 4m late/i }));
    expect(onSelectTrain).toHaveBeenCalledWith("Y-FWD-1");

    fireEvent.click(within(yellowRegion).getByRole("button", { name: "Embarcadero" }));
    expect(onSelectStation).toHaveBeenCalledWith("EMBR");
  });

  it("shows empty train count when no trains are running on filtered line", () => {
    render(
      <LineSchematicStrip
        trains={[]}
        disruptions={[]}
        activeLineIds={["blue"]}
        onSelectTrain={vi.fn()}
        onSelectStation={vi.fn()}
      />,
    );

    const blueRegion = screen.getByRole("region", { name: /blue line schematic/i });
    expect(within(blueRegion).getByText("0 trains")).toBeTruthy();
  });
});
