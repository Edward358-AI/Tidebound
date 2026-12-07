import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_TIMEOUT_MS,
  fetchAlerts,
  fetchDepartures,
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

describe("HTTP cache and snapshot httpAgeMs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not send unconditional cache: 'no-store' on fetchTrains, fetchDepartures, or fetchAlerts", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            trains: [],
            disruptions: [],
            departures: [],
            alerts: [],
            snapshot: { version: 1, updatedAtMs: 1_700_000_000_000, ageMs: 500, stale: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchTrains();
    await fetchDepartures("DBRK");
    await fetchAlerts();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls) {
      const init = (call as unknown as [string, RequestInit | undefined])[1];
      expect(init?.cache).toBeUndefined();
    }
  });

  it("attaches snapshot.httpAgeMs from Age header without mutating snapshot.ageMs", async () => {
    const updatedAtMs = Date.UTC(2026, 11, 6, 18, 0, 0);
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          alerts: [],
          snapshot: { version: 2, updatedAtMs, ageMs: 1_500, stale: false },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            Age: "4",
          },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchAlerts();
    expect(res.snapshot.ageMs).toBe(1_500);
    expect(res.snapshot.httpAgeMs).toBe(4_000);
  });

  it("computes Date-based revalidation age when ETag + newer Date is present, and ignores distant Date clocks", async () => {
    const updatedAtMs = Date.UTC(2026, 11, 6, 18, 0, 0);
    const bodyAgeMs = 1_000;
    const bodyServerTimeMs = updatedAtMs + bodyAgeMs;
    const revalidatedDateHeader = new Date(bodyServerTimeMs + 8_000).toUTCString();
    const distantDateHeader = new Date(bodyServerTimeMs + 90 * 86_400_000).toUTCString();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            alerts: [],
            snapshot: { version: 3, updatedAtMs, ageMs: bodyAgeMs, stale: false },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              ETag: 'W/"alerts-3"',
              Date: revalidatedDateHeader,
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            departures: [],
            alerts: [],
            snapshot: { version: 4, updatedAtMs, ageMs: bodyAgeMs, stale: false },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              ETag: 'W/"departures-DBRK-4"',
              Date: distantDateHeader,
            },
          },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const alertsRes = await fetchAlerts();
    expect(alertsRes.snapshot.ageMs).toBe(bodyAgeMs);
    expect(alertsRes.snapshot.httpAgeMs).toBe(8_000);

    const depRes = await fetchDepartures("DBRK");
    expect(depRes.snapshot.ageMs).toBe(bodyAgeMs);
    expect(depRes.snapshot.httpAgeMs).toBeUndefined();
  });

  it("computes Date-based httpAgeMs on fetchTrains even without ETag or Age headers", async () => {
    const updatedAtMs = Date.UTC(2026, 11, 6, 18, 0, 0);
    const bodyAgeMs = 1_000;
    const cachedDateHeader = new Date(updatedAtMs + bodyAgeMs + 10_000).toUTCString();

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          trains: [],
          disruptions: [],
          snapshot: { version: 5, updatedAtMs, ageMs: bodyAgeMs, stale: false },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            Date: cachedDateHeader,
          },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchTrains();
    expect(res.snapshot.ageMs).toBe(bodyAgeMs);
    expect(res.snapshot.httpAgeMs).toBe(10_000);
  });
});

describe("fetchDepartures platform overrides (T-36)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("prefers live ETD platformCode over resolved scheduled platform and maps scheduledPlatformCode/platformChanged", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          departures: [
            {
              destinationStationId: "SFIA",
              destinationName: "SF Airport",
              minutes: 4,
              isLeaving: false,
              platformCode: "2",
              direction: "South",
              lineId: "yellow",
              length: 9,
              scheduledPlatformCode: "1",
              platformChanged: true,
              resolved: {
                tripId: "T-SINGLETRACK",
                lineId: "yellow",
                destinationStationId: "SFIA",
                departureSec: 36_000,
                scheduledDepartureSec: 36_000,
                platformCode: "1",
                platformMatched: false,
                realtime: true,
              },
            },
            {
              destinationStationId: "ANTC",
              destinationName: "Antioch",
              minutes: 8,
              isLeaving: false,
              platformCode: "1",
              direction: "North",
              lineId: "yellow",
              resolved: {
                tripId: "T-LEGACY-BACKEND",
                lineId: "yellow",
                destinationStationId: "ANTC",
                departureSec: 36_240,
                scheduledDepartureSec: 36_240,
                platformCode: "2",
                platformMatched: false,
                realtime: true,
              },
            },
            {
              destinationStationId: "DALY",
              destinationName: "Daly City",
              minutes: 10,
              isLeaving: false,
              platformCode: "1",
              direction: "South",
              lineId: "blue",
              scheduledPlatformCode: "1",
              platformChanged: false,
              resolved: {
                tripId: "T-NORMAL",
                lineId: "blue",
                destinationStationId: "DALY",
                departureSec: 36_360,
                scheduledDepartureSec: 36_360,
                platformCode: "1",
                platformMatched: true,
                realtime: true,
              },
            },
          ],
          scheduled: [],
          alerts: [],
          snapshot: { version: 1, updatedAtMs: 1_700_000_000_000, ageMs: 0, stale: false },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchDepartures("EMBR");
    expect(res.departures[0]?.platformCode).toBe("2");
    expect(res.departures[0]?.scheduledPlatformCode).toBe("1");
    expect(res.departures[0]?.platformChanged).toBe(true);
    expect(res.departures[0]?.id).toContain("EMBR-2-T-SINGLETRACK");

    // Falls back cleanly when older backend only sends resolved.platformCode / platformMatched
    expect(res.departures[1]?.platformCode).toBe("1");
    expect(res.departures[1]?.scheduledPlatformCode).toBe("2");
    expect(res.departures[1]?.platformChanged).toBe(true);

    expect(res.departures[2]?.platformCode).toBe("1");
    expect(res.departures[2]?.scheduledPlatformCode).toBe("1");
    expect(res.departures[2]?.platformChanged).toBe(false);
  });
});
