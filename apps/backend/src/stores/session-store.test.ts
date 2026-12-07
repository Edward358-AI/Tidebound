import { DEFAULT_SYNC_PADDING } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import {
  COMPLETED_SESSION_TTL_MS,
  InMemorySessionStore,
  resolveSessionExpiresAtMs,
  SOLO_SESSION_TTL_MS,
} from "./session-store";
import type { SyncSession } from "./types";

const BASE_NOW_MS = 1_800_000_000_000;
const FOUR_HOURS_MS = 14_400_000;

function makeSession(overrides: Partial<SyncSession> = {}): SyncSession {
  return {
    code: "ABC123",
    createdAtMs: BASE_NOW_MS,
    updatedAtMs: BASE_NOW_MS,
    expiresAtMs: BASE_NOW_MS + FOUR_HOURS_MS,
    hostRiderId: "r1",
    isLocked: false,
    revision: 1,
    riders: [
      {
        id: "r1",
        label: "Alice",
        origin: "ROCK",
        initialOrigin: "ROCK",
        joinedAtMs: BASE_NOW_MS,
      },
    ],
    padding: { ...DEFAULT_SYNC_PADDING },
    status: "WAITING",
    itinerary: null,
    lastSnapshotVersion: 1,
    lastBreakReasons: [],
    ...overrides,
  };
}

describe("session-store TTL helpers and PAUSED state (T-55 / T-54)", () => {
  it("gives solo WAITING rooms a 30-45 min TTL, expands on 2nd rider, and shrinks on COMPLETED or leave", () => {
    expect(SOLO_SESSION_TTL_MS).toBeGreaterThanOrEqual(30 * 60_000);
    expect(SOLO_SESSION_TTL_MS).toBeLessThanOrEqual(45 * 60_000);
    expect(COMPLETED_SESSION_TTL_MS).toBeGreaterThanOrEqual(20 * 60_000);
    expect(COMPLETED_SESSION_TTL_MS).toBeLessThanOrEqual(30 * 60_000);

    const soloExpiry = resolveSessionExpiresAtMs(BASE_NOW_MS, FOUR_HOURS_MS, {
      riders: [{ id: "r1" }],
      status: "WAITING",
    });
    expect(soloExpiry).toBe(BASE_NOW_MS + SOLO_SESSION_TTL_MS);

    const joinedExpiry = resolveSessionExpiresAtMs(BASE_NOW_MS + 60_000, FOUR_HOURS_MS, {
      riders: [{ id: "r1" }, { id: "r2" }],
      status: "SYNC_OK",
    });
    expect(joinedExpiry).toBe(BASE_NOW_MS + 60_000 + FOUR_HOURS_MS);

    const leftToSoloExpiry = resolveSessionExpiresAtMs(BASE_NOW_MS + 120_000, FOUR_HOURS_MS, {
      riders: [{ id: "r1" }],
      status: "WAITING",
      expiresAtMs: joinedExpiry,
    });
    expect(leftToSoloExpiry).toBe(BASE_NOW_MS + 120_000 + SOLO_SESSION_TTL_MS);

    const completedExpiry = resolveSessionExpiresAtMs(BASE_NOW_MS + 600_000, FOUR_HOURS_MS, {
      riders: [{ id: "r1" }, { id: "r2" }],
      status: "COMPLETED",
      expiresAtMs: joinedExpiry,
    });
    expect(completedExpiry).toBe(BASE_NOW_MS + 600_000 + COMPLETED_SESSION_TTL_MS);

    // Honors smaller configured sessionTtlMs without lengthening short test TTLs
    expect(
      resolveSessionExpiresAtMs(BASE_NOW_MS, 5_000, {
        riders: [{ id: "r1" }],
        status: "WAITING",
      }),
    ).toBe(BASE_NOW_MS + 5_000);

    // Preserves >4h simulated-clock offsets so solo/completed lifetimes remain positive relative to wall clock
    const shift = 1_000_000_000;
    expect(
      resolveSessionExpiresAtMs(BASE_NOW_MS, FOUR_HOURS_MS + shift, {
        riders: [{ id: "r1" }],
        status: "WAITING",
      }),
    ).toBe(BASE_NOW_MS + SOLO_SESSION_TTL_MS + shift);
  });

  it("round-trips PAUSED status and consecutiveAutoMisses in InMemorySessionStore", () => {
    const now = BASE_NOW_MS;
    const store = new InMemorySessionStore({ nowMs: () => now });
    const created = makeSession({
      status: "PAUSED",
      consecutiveAutoMisses: 2,
      riders: [
        { id: "r1", label: "Alice", origin: "ROCK", joinedAtMs: BASE_NOW_MS },
        { id: "r2", label: "Bob", origin: "19TH", joinedAtMs: BASE_NOW_MS },
      ],
    });
    store.create(created);
    const loaded = store.get("ABC123", now);
    expect(loaded?.status).toBe("PAUSED");
    expect(loaded?.consecutiveAutoMisses).toBe(2);
  });
});
