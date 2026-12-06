import { timetable } from "@tidebound/bart-data";
import { EMPTY_OVERLAY, type RealtimeOverlay } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import {
  estimateDeparturesOffline,
  estimateTrainDetailOffline,
  estimateTrainsOffline,
  planTripsOffline,
} from "./offline-engine";

function findMondayMorningMs(): number {
  const weekdayCal = Object.values(timetable.services).find(
    (c) => c.days[0] === 1 && c.days[1] === 1 && c.days[2] === 1,
  );
  if (!weekdayCal) throw new Error("Expected a weekday calendar in bart-data");
  const y = Number(weekdayCal.startDate.slice(0, 4));
  const m = Number(weekdayCal.startDate.slice(4, 6)) - 1;
  const d = Number(weekdayCal.startDate.slice(6, 8));
  const cursor = new Date(Date.UTC(y, m, d, 16, 0, 0));
  while (cursor.getUTCDay() !== 1) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return cursor.getTime();
}

describe("offline estimation engine", () => {
  const nowMs = findMondayMorningMs();

  it("estimates departures from the timetable and shifts delayed trips", () => {
    const base = estimateDeparturesOffline("EMBR", EMPTY_OVERLAY, nowMs);
    expect(base.length).toBeGreaterThan(0);
    expect(base.every((d) => d.estimated)).toBe(true);

    const target = base[0]!;
    const overlay: RealtimeOverlay = {
      updatedAtMs: nowMs,
      trips: { [target.tripId!]: { tripId: target.tripId!, delaySec: 300 } },
    };
    const shifted = estimateDeparturesOffline("EMBR", overlay, nowMs).find(
      (d) => d.tripId === target.tripId,
    );
    expect(shifted).toBeDefined();
    expect(shifted!.delaySec).toBe(300);
    expect(shifted!.departureSec).toBe(target.departureSec + 300);
  });

  it("keeps unconfirmed scheduled trains visible on the offline map alongside live overlays", () => {
    const baseTrains = estimateTrainsOffline(EMPTY_OVERLAY, nowMs);
    expect(baseTrains.length).toBeGreaterThan(5);

    const sample = baseTrains[0]!;
    const overlay: RealtimeOverlay = {
      updatedAtMs: nowMs,
      trips: { [sample.tripId]: { tripId: sample.tripId, delaySec: 240 } },
    };
    const withOverlay = estimateTrainsOffline(overlay, nowMs);
    expect(withOverlay.length).toBeGreaterThan(1);
    expect(withOverlay.find((t) => t.tripId === sample.tripId)?.delaySec).toBe(240);
    expect(sample.computedAtMs).toBe(nowMs);
    expect(typeof sample.speedMps).toBe("number");

    const detail = estimateTrainDetailOffline(sample.tripId, EMPTY_OVERLAY, nowMs);
    expect(detail).not.toBeNull();
    expect(detail!.computedAtMs).toBe(nowMs);
    expect(typeof detail!.speedMps).toBe("number");
  });

  it("plans offline trips with exact fares", () => {
    const trips = planTripsOffline({ origin: "FRMT", destination: "EMBR" }, EMPTY_OVERLAY, nowMs);
    expect(trips.length).toBeGreaterThan(0);
    expect(trips.every((t) => t.estimated)).toBe(true);
    expect(trips[0]!.allFares.clipper).toBeGreaterThan(0);
  });
});
