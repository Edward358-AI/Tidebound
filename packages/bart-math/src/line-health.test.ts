import { describe, expect, it } from "vitest";

import { deriveLineHealth, LINE_HEALTH_GAP_DISCREPANCY_SEC } from "./line-health";
import { createSyntheticData, findActiveServiceDate, getRealBartStaticData } from "./test-fixtures";
import { serviceClockToEpochSec } from "./time";
import { EMPTY_OVERLAY, type BartStaticData, type RealtimeOverlay } from "./types";

const WEEKDAY = "20261119";

function at(serviceDate: string, timeSec: number): Date {
  return new Date(serviceClockToEpochSec({ serviceDate, timeSec }) * 1000);
}

/** Build a live overlay covering all active synthetic trips around `timeSec` so `hideUnconfirmedRealtime` keeps them. */
function makeLiveOverlay(
  data: BartStaticData,
  overrides: Record<string, { delaySec?: number; canceled?: boolean }> = {},
): RealtimeOverlay {
  const trips: RealtimeOverlay["trips"] = {};
  for (const trip of data.timetable.trips) {
    if (trip.serviceId !== "WD") continue;
    const ov = overrides[trip.id];
    if (ov?.canceled) {
      trips[trip.id] = { tripId: trip.id, canceled: true };
      continue;
    }
    const delaySec = ov?.delaySec ?? 0;
    trips[trip.id] = {
      tripId: trip.id,
      delaySec,
    };
  }
  return {
    updatedAtMs: at(WEEKDAY, 30_600).getTime(),
    trips,
    unmatchedStopIds: [],
  };
}

describe("deriveLineHealth", () => {
  it("reports 'On schedule' across active lines under nominal service", () => {
    const data = createSyntheticData();
    const now = at(WEEKDAY, 30_600); // 08:30 AM
    const health = deriveLineHealth(data, EMPTY_OVERLAY, now);

    expect(health.map((h) => h.lineId)).toEqual(["orange", "blue", "yellow"]);
    for (const row of health) {
      expect(row.activeTrains).toBeGreaterThan(0);
      expect(row.delayedTrains).toBe(0);
      expect(row.hasGapDiscrepancy).toBe(false);
      expect(row.realtime).toBe(true);
      expect(row.status).toBe("ok");
      expect(row.summary).toBe("On schedule");
    }
  });

  it("counts delayed trains >= 180s and ignores sub-threshold jitter and implausible delays", () => {
    const data = createSyntheticData();
    const now = at(WEEKDAY, 30_600); // 08:30 AM (trip Y-N-04 departs DALY 32400? Wait: check synthetic active trips)
    // At 30_600 (08:30):
    // Y-N-04: t0=28800..30900 (DALY 08:00 -> ROCK 08:35)
    // Y-N-05: t0=29700..31800 (08:15 -> 08:50)
    // Y-S-04: t0=28800..30900
    // B-E-04: t0=28800..31980
    // O-N-04: t0=28800..30900
    const overlay = makeLiveOverlay(data, {
      "Y-N-04": { delaySec: 240 }, // >= 180s -> counted
      "Y-N-05": { delaySec: 120 }, // < 180s -> minor jitter, ignored
      "Y-S-04": { delaySec: 25_000 }, // > maxDelaySec (10_800s) -> noise, ignored
    });

    const health = deriveLineHealth(data, overlay, now);
    const yellow = health.find((h) => h.lineId === "yellow")!;
    expect(yellow.delayedTrains).toBe(1);
    expect(yellow.status).toBe("delayed");
    expect(yellow.summary).toContain("1 delayed");
  });

  it("flags headway gap discrepancy when live max gap exceeds scheduled max gap by >= 180s", () => {
    const data = createSyntheticData();
    const now = at(WEEKDAY, 30_600); // 08:30 AM
    // Cancel Y-S-05 (between Y-S-04 and Y-S-06) so the South gap widens from 15m (900s) to 30m (1800s),
    // and delay active Y-N-04 by 4 min so delayedTrains = 1 as well.
    const overlay = makeLiveOverlay(data, {
      "Y-S-05": { canceled: true },
      "Y-N-04": { delaySec: 240 },
    });

    const health = deriveLineHealth(data, overlay, now);
    const yellow = health.find((h) => h.lineId === "yellow")!;
    expect(yellow.liveMaxGapSec).toBe(1800);
    expect(yellow.scheduledMaxGapSec).toBe(900);
    expect(yellow.liveMaxGapSec! - yellow.scheduledMaxGapSec!).toBeGreaterThanOrEqual(
      LINE_HEALTH_GAP_DISCREPANCY_SEC,
    );
    expect(yellow.hasGapDiscrepancy).toBe(true);
    expect(yellow.status).toBe("gap");
    expect(yellow.summary).toBe("30m max gap (sched 15m), 1 delayed");
  });

  it("does not flag scheduled evening/off-peak wide headways as discrepancies", () => {
    const data = createSyntheticData();
    // Create a copy of data with 30-min (1800s) headways so scheduledMaxGapSec is already 1800s
    const wideData: BartStaticData = {
      ...data,
      timetable: {
        ...data.timetable,
        trips: data.timetable.trips.filter(
          (t) => !t.id.endsWith("-05") && !t.id.startsWith("Y-N-B"),
        ),
      },
    };
    const overlay = makeLiveOverlay(wideData);
    const health = deriveLineHealth(wideData, overlay, at(WEEKDAY, 30_600));
    const yellow = health.find((h) => h.lineId === "yellow")!;
    expect(yellow.scheduledMaxGapSec).toBe(1800);
    expect(yellow.liveMaxGapSec).toBe(1800);
    expect(yellow.hasGapDiscrepancy).toBe(false);
    expect(yellow.status).toBe("ok");
    expect(yellow.summary).toBe("On schedule");
  });

  it("reports 'No trains running' when no trains are active on a line", () => {
    const data = createSyntheticData();
    const health = deriveLineHealth(data, EMPTY_OVERLAY, at(WEEKDAY, 14_400)); // 04:00 AM
    expect(health.length).toBeGreaterThan(0);
    for (const row of health) {
      expect(row.activeTrains).toBe(0);
      expect(row.delayedTrains).toBe(0);
      expect(row.liveMaxGapSec).toBeNull();
      expect(row.status).toBe("no-service");
      expect(row.summary).toBe("No trains running");
    }
  });

  it("marks schedule-only lines (realtime: false) as 'Scheduled' without flagging delays", () => {
    const real = getRealBartStaticData();
    const serviceDate = findActiveServiceDate(real);
    // Daytime weekday when grey (OAK connector) is running
    const health = deriveLineHealth(real, EMPTY_OVERLAY, at(serviceDate, 12 * 3600));
    const grey = health.find((h) => h.lineId === "grey");
    expect(grey).toBeDefined();
    expect(grey!.realtime).toBe(false);
    expect(grey!.activeTrains).toBeGreaterThan(0);
    expect(grey!.delayedTrains).toBe(0);
    expect(grey!.hasGapDiscrepancy).toBe(false);
    expect(grey!.summary).toBe("Scheduled");
  });

  it("preserves invariants across the real BART dataset (daytime and post-midnight)", () => {
    const real = getRealBartStaticData();
    const serviceDate = findActiveServiceDate(real);
    const railLineIds = real.lines.filter((l) => l.kind === "rail").map((l) => l.id);

    for (const checkDate of [
      at(serviceDate, 9 * 3600), // 09:00 local
      at(serviceDate, 24 * 3600 + 30 * 60), // 00:30 post-midnight (same serviceDate)
    ]) {
      const a = deriveLineHealth(real, EMPTY_OVERLAY, checkDate);
      const b = deriveLineHealth(real, EMPTY_OVERLAY, checkDate);
      expect(a).toEqual(b);
      expect(a.map((h) => h.lineId)).toEqual(railLineIds);
      for (const row of a) {
        expect(row.activeTrains).toBeGreaterThanOrEqual(0);
        expect(row.delayedTrains).toBeGreaterThanOrEqual(0);
        expect(row.delayedTrains).toBeLessThanOrEqual(row.activeTrains);
        if (row.liveMaxGapSec !== null) expect(row.liveMaxGapSec).toBeGreaterThan(0);
        if (row.scheduledMaxGapSec !== null) expect(row.scheduledMaxGapSec).toBeGreaterThan(0);
      }
    }
  });
});
