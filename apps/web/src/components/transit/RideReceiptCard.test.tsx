// @vitest-environment jsdom
import type { RideLogEntry } from "@tidebound/bart-math";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RideReceiptCard } from "./RideReceiptCard";

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const sampleEntry: RideLogEntry = {
  id: "solo:trip-42",
  version: 1,
  mode: "solo",
  serviceDate: "20261206",
  startedAtMs: 1_796_580_000_000,
  completedAtMs: 1_796_582_400_000,
  originStationId: "ROCK",
  destinationStationId: "POWL",
  legs: [
    {
      lineId: "yellow",
      routeId: "R-Y",
      tripId: "T-1",
      headsign: "SFO",
      originStationId: "ROCK",
      destinationStationId: "MCAR",
      scheduledDepartureSec: 30_600,
      actualDepartureSec: 30_600,
      scheduledArrivalSec: 30_900,
      actualArrivalSec: 30_960,
      departureDelaySec: 0,
      arrivalDelaySec: 60,
      stopCount: 1,
      intermediateStationIds: [],
      distanceM: 3_218.688,
    },
    {
      lineId: "red",
      routeId: "R-R",
      tripId: "T-2",
      headsign: "Millbrae",
      originStationId: "MCAR",
      destinationStationId: "POWL",
      scheduledDepartureSec: 31_200,
      actualDepartureSec: 31_260,
      scheduledArrivalSec: 32_400,
      actualArrivalSec: 32_640,
      departureDelaySec: 60,
      arrivalDelaySec: 240,
      stopCount: 5,
      intermediateStationIds: ["19TH", "12TH", "WOAK", "EMBR"],
      distanceM: 16_093.44,
    },
  ],
  totalDistanceM: 19_312.128, // 12.0 mi
  totalDurationSec: 2_040, // 34 min
  totalDelaySec: 240, // +4 min
  transferCount: 1,
  fareCents: 465,
  fareCategory: "clipper",
  completionKind: "likely-arrived",
  source: "web-manual",
};

describe("RideReceiptCard (ACTIVE-TRIP §4.3)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders full completion receipt with 4-stat grid, leg breakdown, return trip, logbook, remove, and missed-stop recovery", () => {
    const onPlanReturn = vi.fn();
    const onRemove = vi.fn();
    const onMissedStop = vi.fn();

    render(
      <RideReceiptCard
        entry={sampleEntry}
        variant="completed"
        canMissedStopUndo
        onPlanReturn={onPlanReturn}
        onRemove={onRemove}
        onMissedStop={onMissedStop}
      />,
    );

    expect(screen.getByText(/Likely arrived/i)).toBeTruthy();
    expect(screen.getByText(/Rockridge → Powell St/i)).toBeTruthy();
    expect(screen.getByText("34 min")).toBeTruthy();
    expect(screen.getByText("12.0 mi")).toBeTruthy();
    expect(screen.getByText("+4 min")).toBeTruthy();
    expect(screen.getByText("$4.65")).toBeTruthy();
    expect(screen.getByText(/Transfer at MacArthur/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Plan return trip" }));
    expect(onPlanReturn).toHaveBeenCalledTimes(1);

    const logbookLink = screen.getByRole("link", { name: "View in logbook" });
    expect(logbookLink.getAttribute("href")).toBe("/plan/logbook");

    fireEvent.click(screen.getByRole("button", { name: "Remove from logbook" }));
    expect(onRemove).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Actually missed my stop" }));
    expect(onMissedStop).toHaveBeenCalledTimes(1);
  });

  it("supports expandable logbook row mode with Train Sync tag, Ride again, and Delete", () => {
    const onDelete = vi.fn();
    render(
      <RideReceiptCard
        entry={{ ...sampleEntry, mode: "sync", totalDelaySec: 0, completionKind: "arrived" }}
        variant="logbook"
        onDelete={onDelete}
      />,
    );

    expect(screen.getByText("Train Sync")).toBeTruthy();
    // Collapsed by default -> expand
    fireEvent.click(screen.getByRole("button", { name: /Rockridge to Powell St/i }));
    expect(screen.getByText("On time")).toBeTruthy();
    const rideAgain = screen.getByRole("link", { name: "Ride again" });
    expect(rideAgain.getAttribute("href")).toBe("/plan?from=ROCK&to=POWL&mode=now");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
