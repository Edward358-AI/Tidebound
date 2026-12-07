import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { serviceClockToEpochSec } from "@tidebound/bart-math";
import { transit_realtime } from "gtfs-realtime-bindings";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../config";
import { getStaticData } from "../static-data";
import { buildSnapshotMeta, InMemorySnapshotStore } from "../stores/snapshot-store";
import { findActiveTripOnCorridor, findActiveWeekday } from "../test-helpers";
import { BartPoller, computeBackoffMs } from "./bart-poller";
import { FileRawFeedLogger, type RawFeedLogger } from "./raw-logger";

describe("BartPoller", () => {
  const staticData = getStaticData();
  const serviceDate = findActiveWeekday(staticData);

  it("logs raw payloads before parsing, populates SnapshotStore, and preserves stale snapshot on outage", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "tidebound-poller-"));
    try {
      const sample = findActiveTripOnCorridor(staticData, serviceDate, "ROCK", "EMBR", 8 * 3600);
      let currentMs = serviceClockToEpochSec({ serviceDate, timeSec: 8 * 3600 }) * 1000;

      const tuBytes = transit_realtime.FeedMessage.encode(
        transit_realtime.FeedMessage.create({
          header: { gtfsRealtimeVersion: "2.0", timestamp: Math.floor(currentMs / 1000) },
          entity: [
            {
              id: "tu-1",
              tripUpdate: { trip: { tripId: sample.tripId, startDate: serviceDate }, delay: 90 },
            },
          ],
        }),
      ).finish();

      const alertBytes = transit_realtime.FeedMessage.encode(
        transit_realtime.FeedMessage.create({
          header: { gtfsRealtimeVersion: "2.0", timestamp: Math.floor(currentMs / 1000) },
          entity: [
            {
              id: "al-1",
              alert: {
                informedEntity: [{ routeId: sample.routeId }],
                headerText: { translation: [{ language: "en", text: "Minor delay" }] },
              },
            },
          ],
        }),
      ).finish();

      const etdJson = JSON.stringify({
        root: {
          station: {
            abbr: "EMBR",
            etd: {
              destination: "Daly City",
              abbreviation: "DALY",
              estimate: { minutes: "4", platform: "1", color: "YELLOW" },
            },
          },
        },
      });
      const elevJson = JSON.stringify({
        root: {
          bsa: {
            "@id": "el-1",
            station: "POWL",
            description: "Powell elevator outage",
          },
        },
      });

      let failAll = false;
      const mockFetch: typeof fetch = async (input) => {
        if (failAll) {
          throw new Error("Simulated network outage");
        }
        const url = String(input);
        if (url.includes("tripupdate")) {
          return new Response(Buffer.from(tuBytes), { status: 200 });
        }
        if (url.includes("alerts")) {
          return new Response(Buffer.from(alertBytes), { status: 200 });
        }
        if (url.includes("etd.aspx")) {
          return new Response(etdJson, { status: 200 });
        }
        if (url.includes("bsa.aspx")) {
          return new Response(elevJson, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const snapshotStore = new InMemorySnapshotStore();
      const rawLogger = new FileRawFeedLogger(tempDir);
      const config = loadConfig({ PORT: "4000", BART_API_KEY: "TEST" });

      const poller = new BartPoller({
        staticData,
        snapshotStore,
        rawLogger,
        config,
        fetchFn: mockFetch,
        nowMs: () => currentMs,
      });

      expect(await poller.pollFastOnce()).toBe(true);
      expect(await poller.pollSlowOnce()).toBe(true);

      const snap1 = snapshotStore.get();
      expect(snap1.version).toBe(4);
      expect(snap1.overlay.trips[sample.tripId]?.delaySec).toBe(90);
      expect(snap1.etdByStation["EMBR"]?.[0]?.minutes).toBe(4);
      expect(snap1.alerts).toHaveLength(2);
      expect(buildSnapshotMeta(snap1, currentMs)).toMatchObject({
        version: 4,
        ageMs: 0,
        stale: false,
      });

      // Verify raw NDJSON files were written
      const logFiles = await readdir(tempDir);
      expect(logFiles.some((f) => f.endsWith("-tripUpdates.ndjson"))).toBe(true);
      expect(logFiles.some((f) => f.endsWith("-etd.ndjson"))).toBe(true);
      const etdLogContent = await readFile(
        path.join(
          tempDir,
          logFiles.find((f) => f.endsWith("-etd.ndjson"))!,
        ),
        "utf8",
      );
      expect(etdLogContent).toContain('"feed":"etd"');

      // Cut network and advance clock 45s -> last good snapshot preserved with growing ageMs
      failAll = true;
      currentMs += 45_000;
      expect(await poller.pollFastOnce()).toBe(false);

      const snapAfterOutage = snapshotStore.get();
      expect(snapAfterOutage.version).toBe(4);
      expect(snapAfterOutage.overlay.trips[sample.tripId]?.delaySec).toBe(90);
      expect(snapAfterOutage.etdByStation["EMBR"]?.[0]?.minutes).toBe(4);
      expect(snapAfterOutage.lastErrors.tripUpdates?.message).toContain("network outage");
      expect(buildSnapshotMeta(snapAfterOutage, currentMs)).toMatchObject({
        version: 4,
        ageMs: 45_000,
        stale: true,
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("logs raw payload even when parser throws on malformed response", async () => {
    const logged: Array<{ feed: string; payload: string | Uint8Array }> = [];
    const spyLogger: RawFeedLogger = {
      async append(feed, _ts, payload) {
        logged.push({ feed, payload });
      },
    };
    const snapshotStore = new InMemorySnapshotStore();
    const poller = new BartPoller({
      staticData,
      snapshotStore,
      rawLogger: spyLogger,
      config: loadConfig({ BART_API_KEY: "TEST", RAW_LOG_DIR: "off" }),
      fetchFn: async () => new Response("{bad-json", { status: 200 }),
      nowMs: () => 1_795_000_000_000,
    });

    expect(await poller.pollEtd()).toBe(false);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.payload).toBe("{bad-json");
    expect(snapshotStore.get().lastErrors.etd).toBeDefined();
  });

  it("strips query params (including BART_API_KEY) from HTTP error messages", async () => {
    const snapshotStore = new InMemorySnapshotStore();
    const poller = new BartPoller({
      staticData,
      snapshotStore,
      rawLogger: { async append() {} },
      config: loadConfig({ BART_API_KEY: "SUPER-SECRET-KEY", RAW_LOG_DIR: "off" }),
      fetchFn: async () => new Response("error", { status: 502 }),
      nowMs: () => 1_795_000_000_000,
    });

    expect(await poller.pollEtd()).toBe(false);
    const errMsg = snapshotStore.get().lastErrors.etd?.message ?? "";
    expect(errMsg).toContain("HTTP 502");
    expect(errMsg).not.toContain("SUPER-SECRET-KEY");
    expect(errMsg).not.toContain("key=");
  });

  it("computes bounded jittered exponential backoff", () => {
    expect(computeBackoffMs(10_000, 0, 120_000, () => 0)).toBe(8_000);
    expect(computeBackoffMs(10_000, 0, 120_000, () => 1)).toBe(12_000);
    expect(computeBackoffMs(10_000, 2, 120_000, () => 0.5)).toBe(40_000);
    expect(computeBackoffMs(10_000, 10, 120_000, () => 0.5)).toBe(120_000);
  });

  it("discards in-flight poll results if stop() is called while awaiting network", async () => {
    const snapshotStore = new InMemorySnapshotStore();
    let releaseFetch!: (res: Response) => void;
    const poller = new BartPoller({
      staticData,
      snapshotStore,
      rawLogger: { async append() {} },
      config: loadConfig({ BART_API_KEY: "TEST", RAW_LOG_DIR: "off" }),
      fetchFn: () =>
        new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        }),
      nowMs: () => 1_795_000_000_000,
    });

    const pending = poller.pollEtd();
    poller.stop();
    releaseFetch(
      new Response(JSON.stringify({ root: { station: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    expect(await pending).toBe(false);
    expect(snapshotStore.get().version).toBe(0);
    expect(snapshotStore.get().etdUpdatedAtMs).toBeNull();
  });

  it("reports running state cleanly across start() and stop()", () => {
    const snapshotStore = new InMemorySnapshotStore();
    const poller = new BartPoller({
      staticData,
      snapshotStore,
      rawLogger: { async append() {} },
      config: loadConfig({ BART_API_KEY: "TEST", RAW_LOG_DIR: "off" }),
      fetchFn: async () => new Response("", { status: 503 }),
      nowMs: () => 1_795_000_000_000,
    });
    expect(poller.isRunning()).toBe(false);
    poller.start();
    expect(poller.isRunning()).toBe(true);
    poller.stop();
    expect(poller.isRunning()).toBe(false);
  });
});
