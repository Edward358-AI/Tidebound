import { STORAGE_KEYS } from "@tidebound/bart-ui";
import { describe, expect, it, vi } from "vitest";

import { noteServerTime, resetServerClockForTest } from "./server-clock";
import {
  clearStoredRiderCredentials,
  readActiveSync,
  readStoredRiderId,
  readStoredRiderToken,
  writeActiveSync,
  writeStoredRiderCredentials,
} from "./sync-storage";

describe("sync-storage credentials", () => {
  it("stores and clears rider IDs alongside ephemeral riderTokens in localStorage", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    try {
      writeStoredRiderCredentials("k7p4m2", "rider-1", "tok-abc");
      expect(readStoredRiderId("K7P4M2")).toBe("rider-1");
      expect(readStoredRiderToken("k7p4m2")).toBe("tok-abc");
      expect(JSON.parse(store.get(STORAGE_KEYS.syncRiders)!)).toEqual({ K7P4M2: "rider-1" });
      expect(JSON.parse(store.get(STORAGE_KEYS.syncTokens)!)).toEqual({ K7P4M2: "tok-abc" });

      clearStoredRiderCredentials("K7P4M2");
      expect(readStoredRiderId("K7P4M2")).toBeNull();
      expect(readStoredRiderToken("K7P4M2")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aligns active sync and rider credential expiry to serverNowMs() when server clock lags device clock", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    const simServerNowMs = Date.UTC(2026, 7, 11, 15, 30, 0);
    const futureDeviceNowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(futureDeviceNowMs);
    resetServerClockForTest();
    try {
      noteServerTime(
        { version: 1, updatedAtMs: simServerNowMs, ageMs: 0, stale: false },
        futureDeviceNowMs,
      );
      const roomExpMs = simServerNowMs + 35 * 60_000;
      writeActiveSync("ABC123", roomExpMs);
      writeStoredRiderCredentials("ABC123", "rider-1", "tok-1", roomExpMs);

      expect(readActiveSync()).toEqual({ code: "ABC123", expiresAtMs: roomExpMs });
      expect(readStoredRiderId("ABC123")).toBe("rider-1");
      expect(readStoredRiderToken("ABC123")).toBe("tok-1");
    } finally {
      resetServerClockForTest();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
