import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const mockAlarmState = vi.hoisted(() => ({
  stopAlarms: [] as Array<{
    id: string;
    tripId: string;
    lineId: string;
    headsign: string;
    stationId: "EMBR";
    leadMinutes: 1 | 2 | 5;
    arrivalSec: number;
    delaySec: number;
    alarmSec: number;
    movedFromSec?: number;
    createdAtMs: number;
    state: "ARMED" | "FIRED" | "CANCELED";
  }>,
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    stopAlarms: mockAlarmState.stopAlarms,
    armStopAlarm: vi.fn(),
    updateStopAlarm: vi.fn(),
    cancelStopAlarm: vi.fn(),
    showToast: vi.fn(),
    defaultAlarmLeadMin: 2,
    notificationPrefs: { enabled: true, stopAlarms: true },
  }),
  useClockNowMs: () => 0,
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({ offline: false }),
}));

vi.mock("@/lib/sample-mode", () => ({
  SAMPLE_DATA_ONLY: false,
}));

vi.mock("@/lib/push", () => ({
  detectPushEnvironment: () => "unsupported",
  registerAlarmPush: vi.fn(),
  unregisterAlarmPush: vi.fn(),
}));

import { AlertCard } from "./AlertCard";
import { ItineraryCard } from "./ItineraryCard";
import { StopAlarmCard } from "./StopAlarmCard";

describe("StopAlarmCard live movedFromSec shift", () => {
  it("shows delay shift message and changed alarm styling when existingAlarm.movedFromSec shifts >= 60s", () => {
    mockAlarmState.stopAlarms = [
      {
        id: "alarm-T1",
        tripId: "T1",
        lineId: "yellow",
        headsign: "Antioch",
        stationId: "EMBR",
        leadMinutes: 2,
        arrivalSec: 18 * 3600 + 20 * 60,
        delaySec: 180,
        alarmSec: 18 * 3600 + 18 * 60,
        movedFromSec: 18 * 3600 + 15 * 60,
        createdAtMs: 1_000,
        state: "ARMED",
      },
    ];

    const html = renderToStaticMarkup(
      <StopAlarmCard
        train={{
          tripId: "T1",
          routeId: "R1",
          lineId: "yellow",
          headsign: "Antioch",
          directionId: 0,
          lat: 37.79,
          lng: -122.4,
          bearingDeg: 45,
          status: "IN_TRANSIT",
          previousStationId: "MONT",
          nextStationId: "EMBR",
          nextPlatformStopId: "EMBR-2",
          nextPlatformCode: "2",
          progress: 0.5,
          delaySec: 180,
          etaNextSec: 120,
          realtime: true,
          approximate: true,
          upcomingStops: [
            {
              stationId: "EMBR",
              platformCode: "2",
              arrivalSec: 18 * 3600 + 20 * 60,
              scheduledArrivalSec: 18 * 3600 + 17 * 60,
              delaySec: 180,
              skipped: false,
            },
          ],
        }}
      />,
    );

    expect(html).toContain("Train running 3 min late. Alarm moved to 6:18 pm.");
    expect(html).toContain("changed");
  });

  it("shows earlier-train message when movedFromSec shifted earlier by >= 60s", () => {
    mockAlarmState.stopAlarms = [
      {
        id: "alarm-T2",
        tripId: "T2",
        lineId: "blue",
        headsign: "Daly City",
        stationId: "EMBR",
        leadMinutes: 2,
        arrivalSec: 18 * 3600 + 15 * 60,
        delaySec: 0,
        alarmSec: 18 * 3600 + 13 * 60,
        movedFromSec: 18 * 3600 + 16 * 60,
        createdAtMs: 1_000,
        state: "ARMED",
      },
    ];

    const html = renderToStaticMarkup(
      <StopAlarmCard
        train={{
          tripId: "T2",
          routeId: "R2",
          lineId: "blue",
          headsign: "Daly City",
          directionId: 1,
          lat: 37.79,
          lng: -122.4,
          bearingDeg: 225,
          status: "IN_TRANSIT",
          previousStationId: "WOAK",
          nextStationId: "EMBR",
          nextPlatformStopId: "EMBR-1",
          nextPlatformCode: "1",
          progress: 0.5,
          delaySec: 0,
          etaNextSec: 120,
          realtime: true,
          approximate: true,
          upcomingStops: [
            {
              stationId: "EMBR",
              platformCode: "1",
              arrivalSec: 18 * 3600 + 15 * 60,
              scheduledArrivalSec: 18 * 3600 + 15 * 60,
              delaySec: 0,
              skipped: false,
            },
          ],
        }}
      />,
    );

    expect(html).toContain("Train running earlier. Alarm moved to 6:13 pm.");
  });
});

describe("Muted attention triangle glyph in AlertCard and ItineraryCard", () => {
  it("renders a triangle polygon glyph in --text-2 on service AlertCard", () => {
    const html = renderToStaticMarkup(
      <AlertCard
        alert={{
          id: "a1",
          source: "gtfs-rt",
          header: "Delays on Yellow line",
          description: "10-minute delays through downtown Oakland.",
          affectedLineIds: ["yellow"],
          affectedStationIds: [],
          activePeriods: [],
        }}
      />,
    );
    expect(html).toContain("<polygon");
    expect(html).toContain("var(--text-2)");
    expect(html).not.toContain("<circle");
  });

  it("renders a triangle polygon glyph in --text-2 for ItineraryCard warnings", () => {
    const html = renderToStaticMarkup(
      <ItineraryCard
        itinerary={{
          id: "itin-1",
          origin: "ROCK",
          destination: "EMBR",
          serviceDate: "20261206",
          departureSec: 30_000,
          arrivalSec: 31_200,
          durationSec: 1_200,
          transferCount: 0,
          transfers: [],
          fareCents: 455,
          fareCategory: "clipper",
          allFares: {
            clipper: 455,
            youth: 225,
            senior: 170,
            start: 225,
          },
          legs: [
            {
              tripId: "T1",
              routeId: "R1",
              lineId: "yellow",
              headsign: "SFO",
              directionId: 1,
              originStationId: "ROCK",
              originPlatformStopId: "ROCK-2",
              originPlatformCode: "2",
              originStopIndex: 0,
              destinationStationId: "EMBR",
              destinationPlatformStopId: "EMBR-1",
              destinationPlatformCode: "1",
              destinationStopIndex: 4,
              departureSec: 30_000,
              scheduledDepartureSec: 30_000,
              departureDelaySec: 0,
              arrivalSec: 31_200,
              scheduledArrivalSec: 31_200,
              arrivalDelaySec: 0,
              stopCount: 4,
              realtime: true,
            },
          ],
          warnings: [
            {
              id: "w1",
              source: "gtfs-rt",
              header: "Major delays on Yellow line",
              description: "15-minute residual delays.",
              affectedLineIds: ["yellow"],
              affectedStationIds: [],
              activePeriods: [],
            },
          ],
        }}
      />,
    );
    expect(html).toContain("<polygon");
    expect(html).toContain("var(--text-2)");
  });
});
