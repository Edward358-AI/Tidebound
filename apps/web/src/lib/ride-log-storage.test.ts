import type { RideLogEntry } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import {
  buildSyncReceiptId,
  clearRideLogbook,
  dismissSyncReceipt,
  isSyncReceiptDismissed,
  MAX_DISMISSED_SYNC_RECEIPTS,
  parseAndMergeRideLogbookImport,
  readDismissedSyncReceipts,
  readRideLogbook,
  serializeRideLogbookExport,
  undismissSyncReceipt,
  upsertRideLogEntry,
} from "./ride-log-storage";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function makeEntry(overrides: Partial<RideLogEntry> = {}): RideLogEntry {
  return {
    id: "solo:trip-1",
    version: 1,
    mode: "solo",
    serviceDate: "20261206",
    startedAtMs: 1_796_580_000_000,
    completedAtMs: 1_796_581_800_000,
    originStationId: "ROCK",
    destinationStationId: "EMBR",
    legs: [
      {
        lineId: "yellow",
        routeId: "R-Y",
        tripId: "T-1",
        headsign: "SFO",
        originStationId: "ROCK",
        destinationStationId: "EMBR",
        scheduledDepartureSec: 30_600,
        actualDepartureSec: 30_600,
        scheduledArrivalSec: 32_100,
        actualArrivalSec: 32_220,
        departureDelaySec: 0,
        arrivalDelaySec: 120,
        stopCount: 5,
        intermediateStationIds: ["MCAR", "19TH", "12TH", "WOAK"],
        distanceM: 18_500,
      },
    ],
    totalDistanceM: 18_500,
    totalDurationSec: 1_620,
    totalDelaySec: 120,
    transferCount: 0,
    fareCents: 465,
    fareCategory: "clipper",
    completionKind: "arrived",
    source: "web-manual",
    ...overrides,
  };
}

describe("ride-log-storage (Slice 4)", () => {
  it("builds deterministic sync receipt IDs and manages dismissedSyncReceipts tombstones capped at 50", () => {
    const store = createMemoryStorage();
    const id = buildSyncReceiptId("K7P4M2", "20261206", "r-1");
    expect(id).toBe("sync:K7P4M2:20261206:r-1");

    expect(isSyncReceiptDismissed(id, store)).toBe(false);
    dismissSyncReceipt(id, store);
    expect(isSyncReceiptDismissed(id, store)).toBe(true);

    undismissSyncReceipt(id, store);
    expect(isSyncReceiptDismissed(id, store)).toBe(false);

    for (let i = 0; i < MAX_DISMISSED_SYNC_RECEIPTS + 15; i++) {
      dismissSyncReceipt(`sync:CODE${i}:20261206:r-1`, store);
    }
    const list = readDismissedSyncReceipts(store);
    expect(list).toHaveLength(MAX_DISMISSED_SYNC_RECEIPTS);
    expect(list[0]).toBe(`sync:CODE${MAX_DISMISSED_SYNC_RECEIPTS + 14}:20261206:r-1`);
  });

  it("exports JSON, Zod-validates imports, deduplicates by id, merges chronologically, and clears cleanly", () => {
    const store = createMemoryStorage();
    const e1 = makeEntry({ id: "solo:1", completedAtMs: 1_796_581_000_000 });
    const e2 = makeEntry({
      id: "sync:ABC123:20261206:r-1",
      mode: "sync",
      syncRiderCount: 2,
      completedAtMs: 1_796_585_000_000,
    });
    const e3 = makeEntry({ id: "solo:3", completedAtMs: 1_796_583_000_000 });

    upsertRideLogEntry(e1, store);
    const exported = serializeRideLogbookExport([e1, e2, e3, e2]);
    const parsed = parseAndMergeRideLogbookImport(exported, readRideLogbook(store));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.addedCount).toBe(2);
    expect(parsed.skippedCount).toBe(2); // e1 already exists + duplicate e2 in file
    expect(parsed.merged.map((e) => e.id)).toEqual([e2.id, e3.id, e1.id]);

    // Also accepts a raw RideLogEntry[] array
    const rawArrayRes = parseAndMergeRideLogbookImport(JSON.stringify([e3]), [e1]);
    expect(rawArrayRes.ok).toBe(true);
    if (rawArrayRes.ok) {
      expect(rawArrayRes.addedCount).toBe(1);
    }

    // Rejects invalid JSON / bad schema via Zod
    expect(parseAndMergeRideLogbookImport("not-json", []).ok).toBe(false);
    expect(
      parseAndMergeRideLogbookImport(JSON.stringify({ version: 1, entries: [{ id: "" }] }), []).ok,
    ).toBe(false);
    expect(
      parseAndMergeRideLogbookImport(
        JSON.stringify([
          { ...e1, originStationId: "INVALID_STATION_ID_TOO_LONG" },
        ]),
        [],
      ).ok,
    ).toBe(false);

    clearRideLogbook(store);
    expect(readRideLogbook(store)).toEqual([]);
  });
});
