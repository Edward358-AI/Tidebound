// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { toServiceClock } from "@tidebound/bart-math";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DepartureBoard } from "@/components/transit/DepartureBoard";
import type { EnrichedDeparture } from "@/lib/types";

const fixedNowMs = Date.parse("2026-12-06T04:38:10Z");
const nowServiceSec = toServiceClock(new Date(fixedNowMs)).timeSec;

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  LayoutGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  motion: {
    div: ({ children, className }: { children: React.ReactNode; className?: string }) => (
      <div className={className}>{children}</div>
    ),
  },
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({
    alerts: [],
    snapshot: { version: 1, updatedAtMs: fixedNowMs, ageMs: 0, stale: false },
  }),
  useLiveDepartures: () => ({
    departures: [],
    alerts: [],
    loading: false,
    hasLoaded: true,
    error: null,
    estimated: false,
    offlineMode: null,
    offlineAgeMs: null,
  }),
}));

vi.mock("@/lib/preferences", () => ({
  useClockNowMs: () => fixedNowMs,
  useElapsedTickSec: () => 0,
}));

vi.mock("@/lib/motion", () => ({
  useHydratedReducedMotion: () => true,
}));

describe("DepartureBoard stale GTFS-RT vs live ETD countdown", () => {
  afterEach(() => {
    cleanup();
  });

  it("never lets stale past GTFS-RT departureSec override live ETD >= 1 min into Leaving", () => {
    const rows: EnrichedDeparture[] = [
      {
        id: "dep-1968534",
        tripId: "1968534",
        lineId: "orange",
        destinationStationId: "RICH",
        destinationName: "Richmond",
        platformCode: "2",
        direction: "North",
        minutes: 3,
        isLeaving: false,
        length: 8,
        delaySec: 131,
        departureSec: nowServiceSec - 110, // frozen GTFS-RT 110s in the past while live ETD says 3 min
        realtime: true,
        fromSchedule: false,
      },
      {
        id: "dep-1968999",
        tripId: "1968999",
        lineId: "blue",
        destinationStationId: "DALY",
        destinationName: "Daly City",
        platformCode: "1",
        direction: "South",
        minutes: 0,
        isLeaving: true,
        length: 6,
        delaySec: 0,
        departureSec: nowServiceSec + 10,
        realtime: true,
        fromSchedule: false,
      },
      {
        id: "dep-sched-1",
        tripId: "SCHED-1",
        lineId: "yellow",
        destinationStationId: "SFIA",
        destinationName: "SFO Airport",
        platformCode: "3",
        direction: "South",
        minutes: 1,
        isLeaving: false,
        length: 6,
        delaySec: 0,
        departureSec: nowServiceSec + 20, // scheduled row <= 30s away still shows Leaving
        realtime: false,
        fromSchedule: true,
      },
    ];

    render(<DepartureBoard stationId="BAYF" departures={rows} />);

    expect(screen.getByLabelText("Richmond Orange train in 3 minutes, platform 2")).toBeTruthy();
    expect(screen.getByLabelText("Daly City Blue train leaving now, platform 1")).toBeTruthy();
    expect(
      screen.getByLabelText("SFO Airport Yellow train leaving now, platform 3, scheduled time"),
    ).toBeTruthy();
  });

  it("badges single-tracking platform overrides with Platform N (changed) (T-36)", () => {
    const rows: EnrichedDeparture[] = [
      {
        id: "dep-override",
        tripId: "T-OVR",
        lineId: "yellow",
        destinationStationId: "SFIA",
        destinationName: "SF Airport",
        platformCode: "2",
        scheduledPlatformCode: "1",
        platformChanged: true,
        direction: "South",
        minutes: 4,
        isLeaving: false,
        length: 9,
        delaySec: 0,
        departureSec: nowServiceSec + 240,
        realtime: true,
      },
      {
        id: "dep-normal",
        tripId: "T-NRM",
        lineId: "yellow",
        destinationStationId: "ANTC",
        destinationName: "Antioch",
        platformCode: "2",
        scheduledPlatformCode: "2",
        platformChanged: false,
        direction: "North",
        minutes: 7,
        isLeaving: false,
        length: 9,
        delaySec: 0,
        departureSec: nowServiceSec + 420,
        realtime: true,
      },
    ];

    render(<DepartureBoard stationId="EMBR" departures={rows} />);

    const badge = screen.getByText("Platform 2 (changed)");
    expect(badge).toBeTruthy();
    expect(badge.getAttribute("title")).toBe("Normally Platform 1");
    expect(
      screen.getByLabelText("SF Airport Yellow train in 4 minutes, platform 2 (changed)"),
    ).toBeTruthy();
    expect(screen.getAllByText(/Platform 2 \(changed\)/)).toHaveLength(1);
  });

  it("renders Next after: +Nm trailing gaps and Last train tonight badges (T-34)", () => {
    const rows: EnrichedDeparture[] = [
      {
        id: "dep-gap",
        tripId: "T-GAP",
        lineId: "yellow",
        destinationStationId: "SFIA",
        destinationName: "SF Airport",
        platformCode: "1",
        direction: "South",
        minutes: 5,
        isLeaving: false,
        delaySec: 0,
        departureSec: nowServiceSec + 300,
        realtime: true,
        isLastTrain: false,
        nextAfterSec: 20 * 60,
        scheduledHeadwaySec: 10 * 60,
      },
      {
        id: "dep-last",
        tripId: "T-LAST",
        lineId: "yellow",
        destinationStationId: "MLBR",
        destinationName: "Millbrae",
        platformCode: "1",
        direction: "South",
        minutes: 25,
        isLeaving: false,
        delaySec: 0,
        departureSec: nowServiceSec + 1500,
        realtime: true,
        isLastTrain: true,
        nextAfterSec: null,
        scheduledHeadwaySec: 20 * 60,
      },
      {
        id: "dep-normal",
        tripId: "T-NRM-2",
        lineId: "blue",
        destinationStationId: "DALY",
        destinationName: "Daly City",
        platformCode: "1",
        direction: "South",
        minutes: 8,
        isLeaving: false,
        delaySec: 0,
        departureSec: nowServiceSec + 480,
        realtime: true,
        isLastTrain: false,
        nextAfterSec: 10 * 60,
        scheduledHeadwaySec: 10 * 60,
      },
    ];

    render(<DepartureBoard stationId="EMBR" departures={rows} />);

    expect(screen.getByText("Next after: +20m")).toBeTruthy();
    expect(screen.getByText("Last train tonight")).toBeTruthy();
    expect(screen.queryByText("Next after: +10m")).toBeNull();
    expect(
      screen.getByLabelText(
        "SF Airport Yellow train in 5 minutes, platform 1, next train 20 minutes after",
      ),
    ).toBeTruthy();
    expect(
      screen.getByLabelText("Millbrae Yellow train in 25 minutes, platform 1, last train tonight"),
    ).toBeTruthy();
  });

  it("labels dynamic 'white' rail trains cleanly on DepartureBoard without calling them Bus bridge", () => {
    const rows: EnrichedDeparture[] = [
      {
        id: "dep-787191710",
        tripId: "787191710",
        lineId: "white",
        destinationStationId: "COLM",
        destinationName: "Colma",
        platformCode: "1",
        direction: "North",
        minutes: 4,
        isLeaving: false,
        length: 9,
        delaySec: 0,
        departureSec: nowServiceSec + 240,
        realtime: true,
        fromSchedule: false,
      },
    ];

    render(<DepartureBoard stationId="SBRN" departures={rows} />);

    expect(screen.getByLabelText("Colma Special train in 4 minutes, platform 1")).toBeTruthy();
    expect(screen.getByLabelText("Special line")).toBeTruthy();
    expect(screen.queryByLabelText("Bus bridge line")).toBeNull();
  });
});
