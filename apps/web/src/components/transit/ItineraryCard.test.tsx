// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ItineraryCard } from "@/components/transit/ItineraryCard";
import type { ItineraryWithWarnings } from "@/lib/types";

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function makeBaseItinerary(): ItineraryWithWarnings {
  return {
    id: "itin-1",
    origin: "RICH",
    destination: "SFIA",
    serviceDate: "20261208",
    departureSec: 28_800,
    arrivalSec: 32_100,
    durationSec: 3_300,
    transferCount: 1,
    fareCents: 615,
    fareCategory: "clipper",
    allFares: { clipper: 615, youth: 305, senior: 230, start: 305 },
    warnings: [],
    legs: [
      {
        tripId: "O-S-1",
        routeId: "4",
        lineId: "orange",
        headsign: "Berryessa",
        directionId: 1,
        originStationId: "RICH",
        originPlatformStopId: "R60-2",
        originPlatformCode: "2",
        originStopIndex: 0,
        destinationStationId: "MCAR",
        destinationPlatformStopId: "K30-2",
        destinationPlatformCode: "2",
        destinationStopIndex: 4,
        departureSec: 28_800,
        arrivalSec: 29_880,
        scheduledDepartureSec: 28_800,
        scheduledArrivalSec: 29_400,
        departureDelaySec: 0,
        arrivalDelaySec: 480,
        stopCount: 4,
        realtime: true,
      },
      {
        tripId: "Y-S-1",
        routeId: "1",
        lineId: "yellow",
        headsign: "SF Airport",
        directionId: 1,
        originStationId: "MCAR",
        originPlatformStopId: "K30-4",
        originPlatformCode: "4",
        originStopIndex: 2,
        destinationStationId: "SFIA",
        destinationPlatformStopId: "Y10-1",
        destinationPlatformCode: "1",
        destinationStopIndex: 10,
        departureSec: 29_940,
        arrivalSec: 32_100,
        scheduledDepartureSec: 29_940,
        scheduledArrivalSec: 32_100,
        departureDelaySec: 0,
        arrivalDelaySec: 0,
        stopCount: 8,
        realtime: true,
        isLastTrain: true,
      },
    ],
    transfers: [
      {
        stationId: "MCAR",
        fromPlatformStopId: "K30-2",
        fromPlatformCode: "2",
        toPlatformStopId: "K30-4",
        toPlatformCode: "4",
        fromRouteId: "4",
        toRouteId: "1",
        minTransferSec: 0,
        waitSec: 60,
        marginSec: 60,
        transferMarginSec: 60,
        isCrossPlatform: true,
        isTimedTransfer: true,
        incomingDelaySec: 480,
        risk: "at-risk",
      },
    ],
  };
}

describe("ItineraryCard transfer margins, last-train badges & elevator warnings", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders At risk — incoming train +Nm late and Last train tonight badges (T-35)", () => {
    render(<ItineraryCard itinerary={makeBaseItinerary()} defaultExpanded />);
    expect(screen.getByText(/At risk — incoming train \+8m late/i)).toBeTruthy();
    expect(screen.getByText("Last train tonight")).toBeTruthy();
  });

  it("renders Cross-platform · N min margin and Tight · 1 min when comfortable or tight (T-35)", () => {
    const comfy = makeBaseItinerary();
    comfy.legs[0]!.arrivalDelaySec = 0;
    comfy.legs[1]!.isLastTrain = false;
    comfy.transfers[0] = {
      ...comfy.transfers[0]!,
      waitSec: 300,
      marginSec: 300,
      transferMarginSec: 300,
      incomingDelaySec: 0,
      risk: "comfortable",
    };

    const { rerender } = render(<ItineraryCard itinerary={comfy} defaultExpanded />);
    expect(screen.getByText(/Cross-platform · 5 min margin/i)).toBeTruthy();

    const tight = makeBaseItinerary();
    tight.legs[0]!.arrivalDelaySec = 0;
    tight.legs[1]!.isLastTrain = false;
    tight.transfers[0] = {
      ...tight.transfers[0]!,
      waitSec: 60,
      marginSec: 60,
      transferMarginSec: 60,
      incomingDelaySec: 0,
      risk: "tight",
    };
    rerender(<ItineraryCard itinerary={tight} defaultExpanded />);
    expect(screen.getByText(/Tight · 1 min/i)).toBeTruthy();
  });

  it("renders scoped Elevator out at <Station> warnings without duplicating transfer station (T-38)", () => {
    const itin = makeBaseItinerary();
    itin.warnings = [
      {
        id: "elev-mcar",
        source: "elevator",
        header: "Elevator advisory",
        description: "MacArthur street elevator out",
        activePeriods: [],
        affectedLineIds: [],
        affectedStationIds: ["MCAR"],
      },
    ];

    render(<ItineraryCard itinerary={itin} defaultExpanded />);
    const matches = screen.getAllByText("Elevator out at MacArthur");
    // Top summary row + once in timeline (not duplicated for both incoming leg dest and outgoing leg origin)
    expect(matches.length).toBe(2);
    const links = screen.getAllByRole("link", { name: /Elevator out at MacArthur/i });
    expect(links.some((a) => a.getAttribute("href") === "/alerts?station=MCAR&type=elevator")).toBe(
      true,
    );
  });
});
