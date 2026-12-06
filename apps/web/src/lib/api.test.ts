import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_TIMEOUT_MS,
  fetchTrainDetail,
  fetchTrains,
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

  it("preserves optional speedMps and computedAtMs on fetchTrains and fetchTrainDetail", async () => {
    const trainPayload = {
      tripId: "T-1",
      routeId: "R-1",
      lineId: "yellow",
      headsign: "SFO",
      directionId: 0,
      lat: 37.79,
      lng: -122.39,
      bearingDeg: 180,
      status: "IN_TRANSIT",
      previousStationId: "WOAK",
      nextStationId: "EMBR",
      nextPlatformStopId: "EMBR_2",
      nextPlatformCode: "2",
      progress: 0.5,
      speedMps: 28.4,
      computedAtMs: 1_700_000_000_000,
      delaySec: 0,
      etaNextSec: 120,
      realtime: true,
      approximate: true,
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            trains: [trainPayload],
            disruptions: [],
            snapshot: { version: 1, updatedAtMs: 1_700_000_000_000, ageMs: 0, stale: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            train: { ...trainPayload, upcomingStops: [] },
            snapshot: { version: 1, updatedAtMs: 1_700_000_000_000, ageMs: 0, stale: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const listRes = await fetchTrains();
    expect(listRes.trains[0]?.speedMps).toBe(28.4);
    expect(listRes.trains[0]?.computedAtMs).toBe(1_700_000_000_000);

    const detailRes = await fetchTrainDetail("T-1");
    expect(detailRes.train.speedMps).toBe(28.4);
    expect(detailRes.train.computedAtMs).toBe(1_700_000_000_000);
  });
});
