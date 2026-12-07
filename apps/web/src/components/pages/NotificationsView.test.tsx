// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NotificationsView } from "@/components/pages/NotificationsView";
import type { StopAlarm } from "@/lib/types";

let mockStopAlarms: StopAlarm[] = [];
let mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime(); // 36,000s
let mockNotificationPrefs = {
  enabled: true,
  stopAlarms: true,
  syncUpdates: false,
  disruptions: false,
};

const updateStopAlarmMock = vi.fn();
const cancelStopAlarmMock = vi.fn();
const showToastMock = vi.fn();
const registerAlarmPushMock = vi.fn(async () => ({ id: "push-new" }));
const unregisterAlarmPushMock = vi.fn(async () => undefined);

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/live-data", () => ({
  useLiveData: () => ({
    alerts: [],
    reportSnapshot: vi.fn(),
  }),
}));

vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({
    hydrated: true,
    stopAlarms: mockStopAlarms,
    updateStopAlarm: updateStopAlarmMock,
    cancelStopAlarm: cancelStopAlarmMock,
    activeSync: null,
    setActiveSync: vi.fn(),
    clearActiveSync: vi.fn(),
    notificationPrefs: mockNotificationPrefs,
    showToast: showToastMock,
  }),
  useClockNowMs: () => mockNowMs,
  useElapsedTickSec: () => 0,
}));

vi.mock("@/lib/push", () => ({
  registerAlarmPush: (...args: unknown[]) => registerAlarmPushMock(...(args as [])),
  unregisterAlarmPush: (...args: unknown[]) => unregisterAlarmPushMock(...(args as [])),
  registerSyncPush: vi.fn(async () => null),
  unregisterSyncPush: vi.fn(async () => undefined),
}));

vi.mock("@/lib/sample-mode", () => ({
  SAMPLE_DATA_ONLY: false,
  MOCK_NOW_SEC: 36_000,
}));

describe("NotificationsView stop alarm lead-time editor", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
    mockStopAlarms = [];
    mockNowMs = new Date("2026-12-06T10:00:00-08:00").getTime();
    mockNotificationPrefs = {
      enabled: true,
      stopAlarms: true,
      syncUpdates: false,
      disruptions: false,
    };
    updateStopAlarmMock.mockReset();
    cancelStopAlarmMock.mockReset();
    showToastMock.mockReset();
    registerAlarmPushMock.mockClear();
    unregisterAlarmPushMock.mockClear();
  });

  it("renders selectable lead-time options for ARMED alarms, updates alarm & push, skips push when muted, and hides editor on FIRED alarms", async () => {
    const uctyAlarm: StopAlarm = {
      id: "alarm-ucty",
      tripId: "T-1",
      lineId: "orange",
      headsign: "Berryessa / North San Jose",
      stationId: "UCTY",
      leadMinutes: 2,
      arrivalSec: 36_290, // 290s ahead => 5 min disabled, 1 min & 2 min enabled
      delaySec: 0,
      alarmSec: 36_170,
      serviceDate: "20261206",
      createdAtMs: mockNowMs,
      pushRegistrationId: "push-old",
      state: "ARMED",
    };
    const firedAlarm: StopAlarm = {
      id: "alarm-frem",
      tripId: "T-2",
      lineId: "green",
      headsign: "Daly City",
      stationId: "FRMT",
      leadMinutes: 2,
      arrivalSec: 36_600,
      delaySec: 0,
      alarmSec: 36_480,
      createdAtMs: mockNowMs,
      state: "FIRED",
    };
    mockStopAlarms = [uctyAlarm, firedAlarm];

    const { rerender } = render(<NotificationsView />);

    const group = screen.getByRole("tablist", { name: "Alert lead time for Union City" });
    const tab1 = within(group).getByRole("tab", { name: "1 min" }) as HTMLButtonElement;
    const tab2 = within(group).getByRole("tab", { name: "2 min" }) as HTMLButtonElement;
    const tab5 = within(group).getByRole("tab", { name: "5 min" }) as HTMLButtonElement;
    expect(tab1.disabled).toBe(false);
    expect(tab2.disabled).toBe(false);
    expect(tab5.disabled).toBe(true);

    // FIRED alarm card must omit lead-time selector
    expect(screen.queryByRole("tablist", { name: "Alert lead time for Fremont" })).toBeNull();

    // Switching from 2 min -> 1 min updates local state and refreshes Web Push
    fireEvent.click(tab1);
    expect(updateStopAlarmMock).toHaveBeenCalledTimes(1);
    const updater = updateStopAlarmMock.mock.calls[0]?.[1] as (cur: StopAlarm) => StopAlarm;
    expect(updater(uctyAlarm)).toEqual({
      ...uctyAlarm,
      leadMinutes: 1,
      alarmSec: 36_230,
      movedFromSec: undefined,
    });
    expect(showToastMock).toHaveBeenCalledWith("Alarm set for 1 min before Union City");

    // Let async push refresh resolve
    await Promise.resolve();
    await Promise.resolve();
    expect(unregisterAlarmPushMock).toHaveBeenCalledWith({ id: "push-old", tripId: "T-1" });
    expect(registerAlarmPushMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tripId: "T-1",
        stationId: "UCTY",
        leadMinutes: 1,
      }),
      { requestPermission: false },
    );

    // Muted alarm updates leadMinutes locally without re-registering push
    updateStopAlarmMock.mockReset();
    registerAlarmPushMock.mockClear();
    unregisterAlarmPushMock.mockClear();
    mockStopAlarms = [{ ...uctyAlarm, leadMinutes: 2, muted: true }];
    rerender(<NotificationsView />);
    fireEvent.click(
      within(screen.getByRole("tablist", { name: "Alert lead time for Union City" })).getByRole(
        "tab",
        { name: "1 min" },
      ),
    );
    expect(updateStopAlarmMock).toHaveBeenCalledTimes(1);
    expect(registerAlarmPushMock).not.toHaveBeenCalled();
  });
});
