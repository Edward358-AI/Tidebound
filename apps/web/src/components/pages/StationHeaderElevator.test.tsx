// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DeparturesView } from "@/components/pages/DeparturesView";
import { StationDetailView } from "@/components/pages/StationDetailView";
import { stationById } from "@/lib/bart-static";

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

const elevatorAlerts = [
  {
    id: "elev-powl",
    source: "elevator" as const,
    header: "Elevator advisory",
    description: "Powell St platform elevator out of service",
    activePeriods: [],
    affectedLineIds: [],
    affectedStationIds: ["POWL"],
  },
];

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({
    alerts: elevatorAlerts,
    snapshot: { version: 1, updatedAtMs: 1_700_000_000_000, ageMs: 0, stale: false },
  }),
  useLiveDepartures: () => ({
    departures: [],
    alerts: elevatorAlerts,
    loading: false,
    hasLoaded: true,
    error: null,
    estimated: false,
    offlineMode: null,
    offlineAgeMs: null,
  }),
}));

vi.mock("@/lib/preferences", () => ({
  useClockNowMs: () => 1_700_000_000_000,
  useElapsedTickSec: () => 0,
  usePreferences: () => ({
    hydrated: true,
    savedStations: ["POWL"],
    addSavedStation: vi.fn(),
    toggleSavedStation: vi.fn(),
    isStationSaved: () => true,
  }),
}));

vi.mock("@/lib/motion", () => ({
  useHydratedReducedMotion: () => true,
}));

describe("DeparturesView & StationDetailView header elevator warnings (T-38)", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows Elevator out at <Station> in DeparturesView header without duplicating in DepartureBoard", () => {
    render(<DeparturesView />);
    const links = screen.getAllByRole("link", { name: /Elevator out at Powell St/i });
    expect(links.length).toBeGreaterThanOrEqual(1);
    expect(links[0]!.getAttribute("href")).toBe("/alerts?station=POWL&type=elevator");
  });

  it("shows Elevator out at <Station> in StationDetailView header without duplicating in DepartureBoard", () => {
    const powl = stationById.get("POWL")!;
    render(<StationDetailView station={powl} platforms={[]} timetableGroups={[]} />);
    const links = screen.getAllByRole("link", { name: /Elevator out at Powell St/i });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("/alerts?station=POWL&type=elevator");
  });
});
