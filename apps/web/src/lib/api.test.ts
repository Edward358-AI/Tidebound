import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_TIMEOUT_MS,
  getSyncSession,
  joinSyncSession,
  SYNC_MUTATION_TIMEOUT_MS,
} from "./api";

describe("API timeouts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("allows joinSyncSession past DEFAULT_TIMEOUT_MS using SYNC_MUTATION_TIMEOUT_MS", async () => {
    expect(SYNC_MUTATION_TIMEOUT_MS).toBeGreaterThan(DEFAULT_TIMEOUT_MS);

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(
            new Response(
              JSON.stringify({
                session: { code: "W8T2N9", riders: [] },
                riderId: "rider-2",
                riderToken: "tok-2",
                snapshot: { version: 1, updatedAtMs: 1, ageMs: 0, stale: false },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }, 7_000);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const promise = joinSyncSession("W8T2N9", { origin: "DBRK", label: "leon" });
    await vi.advanceTimersByTimeAsync(7_100);
    const res = await promise;
    expect(res.riderId).toBe("rider-2");
  });

  it("aborts read requests like getSyncSession at DEFAULT_TIMEOUT_MS", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const promise = getSyncSession("W8T2N9");
    const rejection = expect(promise).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS + 50);
    await rejection;
  });
});
