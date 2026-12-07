import { EMPTY_OVERLAY, type RealtimeOverlay } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import {
  OVERLAY_MAX_AGE_MS,
  resolveOfflineOverlay,
  writeStoredOverlay,
  type StoredOverlayRecord,
} from "./offline-store";

describe("offline overlay aging", () => {
  const overlay: RealtimeOverlay = {
    updatedAtMs: 1_796_000_000_000,
    trips: {
      t1: { tripId: "t1", delaySec: 240 },
    },
  };

  it("uses stored delays within 30 minutes regardless of clock skew vs server timestamp", () => {
    // Even though deviceNowMs is 12 hours ahead of server's updatedAtMs, elapsed arrival time is 4 min.
    const receivedAtMs = overlay.updatedAtMs! + 12 * 3_600_000;
    const stored: StoredOverlayRecord = {
      overlay,
      receivedAtMs,
      serverAgeMs: 60_000,
    };
    const resolved = resolveOfflineOverlay(stored, receivedAtMs + 3 * 60_000);
    expect(resolved.mode).toBe("estimated");
    expect(resolved.overlay).toBe(overlay);
    expect(resolved.ageMs).toBe(4 * 60_000);
  });

  it("drops cached delays to schedule-only after 30 minutes", () => {
    const receivedAtMs = 1_796_100_000_000;
    const stored: StoredOverlayRecord = {
      overlay,
      receivedAtMs,
      serverAgeMs: 5 * 60_000,
    };
    expect(resolveOfflineOverlay(stored, receivedAtMs + OVERLAY_MAX_AGE_MS - 5 * 60_000).mode).toBe(
      "estimated",
    );
    const expired = resolveOfflineOverlay(stored, receivedAtMs + 26 * 60_000);
    expect(expired.mode).toBe("schedule-only");
    expect(expired.overlay).toBe(EMPTY_OVERLAY);
    expect(expired.ageMs).toBeNull();
  });

  it("returns schedule-only when no overlay has been saved", () => {
    expect(resolveOfflineOverlay(null, 1_796_100_000_000)).toEqual({
      overlay: EMPTY_OVERLAY,
      mode: "schedule-only",
      ageMs: null,
    });
  });

  it("includes positive finite snapshot.httpAgeMs in writeStoredOverlay serverAgeMs", () => {
    const receivedAtMs = 1_796_100_000_000;
    const saved = writeStoredOverlay(
      overlay,
      { version: 1, updatedAtMs: 1_796_099_995_000, ageMs: 2_000, httpAgeMs: 6_000, stale: false },
      receivedAtMs,
    );
    expect(saved.serverAgeMs).toBe(8_000);

    const ignoredInvalid = writeStoredOverlay(
      overlay,
      {
        version: 2,
        updatedAtMs: 1_796_099_995_000,
        ageMs: 2_000,
        httpAgeMs: -1_000,
        stale: false,
      },
      receivedAtMs,
    );
    expect(ignoredInvalid.serverAgeMs).toBe(2_000);
  });
});
