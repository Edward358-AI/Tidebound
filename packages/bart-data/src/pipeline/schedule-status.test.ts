import { describe, expect, it } from "vitest";

import { scheduleStatus } from "./schedule-status";

const CURRENT = "google_transit_20260810-20270108_v04.zip";

describe("scheduleStatus", () => {
  it("reports no change when BART's link points to our file", () => {
    const status = scheduleStatus({
      currentFile: CURRENT,
      location: `https://www.bart.gov/sites/default/files/2026-11/${CURRENT}`,
      calendarEndDate: "20270110",
      today: "20261203",
    });
    expect(status).toEqual({ latestFile: CURRENT, changed: false, daysLeft: 38, expiring: false });
  });

  it("detects a new revision from a relative redirect", () => {
    const status = scheduleStatus({
      currentFile: CURRENT,
      location: "/dev/schedules/google_transit_20260810-20270108_v05.zip",
      calendarEndDate: "20270110",
      today: "20261203",
    });
    expect(status.changed).toBe(true);
    expect(status.latestFile).toBe("google_transit_20260810-20270108_v05.zip");
  });

  it("warns when the schedule is about to run out and BART has nothing newer", () => {
    const params = { calendarEndDate: "20270110", today: "20270104" };
    const same = scheduleStatus({ ...params, currentFile: CURRENT, location: CURRENT });
    expect(same.daysLeft).toBe(6);
    expect(same.expiring).toBe(true);
    const newer = scheduleStatus({
      ...params,
      currentFile: CURRENT,
      location: "google_transit_20270111-20270605_v01.zip",
    });
    expect(newer.expiring).toBe(false);
  });

  it("rejects a redirect that isn't a GTFS zip", () => {
    const base = { currentFile: CURRENT, calendarEndDate: "20270110", today: "20261203" };
    expect(() => scheduleStatus({ ...base, location: null })).toThrow();
    expect(() =>
      scheduleStatus({ ...base, location: "https://www.bart.gov/maintenance.html" }),
    ).toThrow();
  });

  it("defers future-dated schedules until their start date while suppressing expiry warnings", () => {
    const futureFile = "google_transit_20270111-20270806_v01.zip";
    const early = scheduleStatus({
      currentFile: CURRENT,
      location: futureFile,
      calendarEndDate: "20270110",
      today: "20261224",
    });
    expect(early).toMatchObject({
      latestFile: futureFile,
      changed: false,
      expiring: false,
      upcomingStartDate: "20270111",
    });

    // Within 7 days of current expiry while replacement is queued: stay deferred, do not fail expiry check.
    const nearExpiry = scheduleStatus({
      currentFile: CURRENT,
      location: futureFile,
      calendarEndDate: "20270110",
      today: "20270104",
    });
    expect(nearExpiry).toMatchObject({
      latestFile: futureFile,
      changed: false,
      expiring: false,
      upcomingStartDate: "20270111",
    });

    // Cutover day activates the new schedule.
    const cutover = scheduleStatus({
      currentFile: CURRENT,
      location: futureFile,
      calendarEndDate: "20270110",
      today: "20270111",
    });
    expect(cutover.changed).toBe(true);
    expect(cutover.expiring).toBe(false);
    expect(cutover.upcomingStartDate).toBeUndefined();

    // Mid-season revision for the already-active period activates immediately.
    const revision = scheduleStatus({
      currentFile: CURRENT,
      location: "google_transit_20260810-20270108_v05.zip",
      calendarEndDate: "20270110",
      today: "20261203",
    });
    expect(revision.changed).toBe(true);
    expect(revision.upcomingStartDate).toBeUndefined();

    // Non-dated filename falls back to immediate change without crashing.
    const undated = scheduleStatus({
      currentFile: CURRENT,
      location: "google_transit_emergency.zip",
      calendarEndDate: "20270110",
      today: "20261224",
    });
    expect(undated.changed).toBe(true);
    expect(undated.upcomingStartDate).toBeUndefined();
  });
});
