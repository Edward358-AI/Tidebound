// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PlanView } from "@/components/pages/PlanView";

let mockServerNowMs = new Date("2026-12-08T08:00:00-08:00").getTime();
let mockSearchParams = new URLSearchParams("");
let mockSpaPlanSlice: Record<string, unknown> | null = null;
const mockWriteSpaSlice = vi.fn();

const EMPTY_ALERTS: readonly unknown[] = [];
const EMPTY_LOGBOOK: readonly unknown[] = [];
const mockReportSnapshot = vi.fn();
const mockSetOffline = vi.fn();
const mockSetFareCategory = vi.fn();
const mockStartTrip = vi.fn();
const mockRouter = { push: vi.fn(), replace: vi.fn() };
const mockPreferencesValue = {
  fareCategory: "clipper" as const,
  setFareCategory: mockSetFareCategory,
};
const mockActiveTripValue = {
  activeTrip: null,
  hasActiveSoloTrip: false,
  startTrip: mockStartTrip,
};
const mockLiveDataValue = {
  alerts: EMPTY_ALERTS,
  reportSnapshot: mockReportSnapshot,
  setOffline: mockSetOffline,
  storedOverlay: null,
};
const mockLiveTrainDetailValue = { train: null };

vi.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/server-clock", () => ({
  serverNowMs: () => mockServerNowMs,
}));

vi.mock("@/lib/page-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/page-state")>();
  return {
    ...actual,
    readSpaSlice: () => mockSpaPlanSlice,
    writeSpaSlice: (...args: unknown[]) => mockWriteSpaSlice(...args),
    subscribeSpaStateReset: () => () => {},
  };
});

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => mockPreferencesValue,
  useActiveSync: () => null,
  useClockNowMs: () => mockServerNowMs,
}));

vi.mock("@/lib/active-trip", () => ({
  useActiveTrip: () => mockActiveTripValue,
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => mockLiveDataValue,
  useLiveTrainDetail: () => mockLiveTrainDetailValue,
}));

vi.mock("@/lib/ride-log-storage", () => ({
  readRideLogbook: () => EMPTY_LOGBOOK,
  subscribeRideLogbook: () => () => {},
}));

describe("PlanView Depart at / Arrive by default clock refresh (Bug #4)", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    mockServerNowMs = new Date("2026-12-08T08:00:00-08:00").getTime();
    mockSearchParams = new URLSearchParams("");
    mockSpaPlanSlice = null;
    mockWriteSpaSlice.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("refreshes date/time from synced serverNowMs() when switching from now to depart/arrive unless user edited them", () => {
    render(<PlanView />);

    // Initial mount happened at 2026-12-08 08:00; now serverClockOffset syncs to 2026-12-09 14:35 PT
    mockServerNowMs = new Date("2026-12-09T14:35:00-08:00").getTime();

    const departBtns = screen.getAllByRole("tab", { name: "Depart at" });
    fireEvent.click(departBtns[departBtns.length - 1]!);

    const dateInput = document.getElementById("desktop-plan-date") as HTMLInputElement;
    const timeInput = document.getElementById("desktop-plan-time") as HTMLInputElement;
    expect(dateInput.value).toBe("2026-12-09");
    expect(timeInput.value).toBe("14:35");

    // Once the user edits date or time, subsequent mode switches must preserve their values
    fireEvent.change(timeInput, { target: { value: "18:15" } });
    const nowBtns = screen.getAllByRole("tab", { name: "Leave now" });
    fireEvent.click(nowBtns[nowBtns.length - 1]!);

    mockServerNowMs = new Date("2026-12-10T09:00:00-08:00").getTime();
    const arriveBtns = screen.getAllByRole("tab", { name: "Arrive by" });
    fireEvent.click(arriveBtns[arriveBtns.length - 1]!);

    const timeInputAfter = document.getElementById("desktop-plan-time") as HTMLInputElement;
    const dateInputAfter = document.getElementById("desktop-plan-date") as HTMLInputElement;
    expect(dateInputAfter.value).toBe("2026-12-09");
    expect(timeInputAfter.value).toBe("18:15");
  });

  it("preserves explicit URL t= scheduled time when switching modes", () => {
    mockSearchParams = new URLSearchParams("t=2026-12-11T20:05");
    render(<PlanView />);

    mockServerNowMs = new Date("2026-12-12T06:00:00-08:00").getTime();
    const departBtns = screen.getAllByRole("tab", { name: "Depart at" });
    fireEvent.click(departBtns[departBtns.length - 1]!);

    const dateInput = document.getElementById("desktop-plan-date") as HTMLInputElement;
    const timeInput = document.getElementById("desktop-plan-time") as HTMLInputElement;
    expect(dateInput.value).toBe("2026-12-11");
    expect(timeInput.value).toBe("20:05");
  });

  it("preserves restored SPA depart date/time while refreshing restored SPA now mode on switch", () => {
    mockSpaPlanSlice = {
      fromStation: null,
      toStation: null,
      mode: "depart",
      dateInput: "2026-12-11",
      timeInput: "20:05",
      laterOffsetSec: 0,
      laterFromSec: null,
      mobileFormOpen: false,
    };
    const { unmount } = render(<PlanView />);
    mockServerNowMs = new Date("2026-12-12T06:00:00-08:00").getTime();
    fireEvent.click(screen.getAllByRole("tab", { name: "Leave now" }).at(-1)!);
    fireEvent.click(screen.getAllByRole("tab", { name: "Arrive by" }).at(-1)!);
    expect((document.getElementById("desktop-plan-date") as HTMLInputElement).value).toBe(
      "2026-12-11",
    );
    expect((document.getElementById("desktop-plan-time") as HTMLInputElement).value).toBe("20:05");
    unmount();

    mockSpaPlanSlice = {
      fromStation: null,
      toStation: null,
      mode: "now",
      dateInput: "2026-12-08",
      timeInput: "08:00",
      laterOffsetSec: 0,
      laterFromSec: null,
      mobileFormOpen: false,
    };
    mockServerNowMs = new Date("2026-12-08T08:00:00-08:00").getTime();
    render(<PlanView />);
    mockServerNowMs = new Date("2026-12-12T06:00:00-08:00").getTime();
    fireEvent.click(screen.getAllByRole("tab", { name: "Depart at" }).at(-1)!);
    expect((document.getElementById("desktop-plan-date") as HTMLInputElement).value).toBe(
      "2026-12-12",
    );
    expect((document.getElementById("desktop-plan-time") as HTMLInputElement).value).toBe("06:00");
  });
});
