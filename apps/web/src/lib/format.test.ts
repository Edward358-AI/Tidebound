import { describe, expect, it } from "vitest";

import {
  filterRelevantItineraryWarnings,
  formatAlertHeadline,
  formatClockTime,
  formatDelay,
  formatDuration,
  formatFreshness,
  formatOfflineEstimateNote,
  formatShareCode,
  formatSyncInstructionText,
  isGenericAlertHeader,
  normalizeShareCodeInput,
  shouldAcceptSnapshot,
  snapshotAgeMs,
  splitAdvisoryTitle,
} from "./format";
import { getPickerStations, mostConnectedStation } from "./bart-static";

describe("web formatters and static lookups", () => {
  it("formats service times including post-midnight trips cleanly", () => {
    expect(formatClockTime(17 * 3600 + 42 * 60)).toBe("5:42 pm");
    expect(formatClockTime(0)).toBe("12:00 am");
    expect(formatClockTime(25 * 3600 + 5 * 60)).toBe("1:05 am");
  });

  it("formats durations and delays according to DESIGN.md §9 & §10.6", () => {
    expect(formatDuration(35 * 60)).toBe("35 min");
    expect(formatDuration(72 * 60)).toBe("1 hr 12 min");
    expect(formatDelay(45)).toBeNull();
    expect(formatDelay(180)).toBe("3 min late");
  });

  it("groups and normalizes 6-char share codes from text or URLs", () => {
    expect(formatShareCode("k7p4m2")).toBe("K7P 4M2");
    expect(normalizeShareCodeInput("k7p 4m2")).toBe("K7P4M2");
    expect(normalizeShareCodeInput("k7p-4m2")).toBe("K7P4M2");
    expect(normalizeShareCodeInput("https://tidebound.app/sync/k7p4m2")).toBe("K7P4M2");
  });

  it("formats freshness pill states accurately", () => {
    expect(formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 4000, stale: false })).toEqual({
      tone: "fine",
      label: "Live",
      tooltip: "Updated 4s ago",
    });

    expect(formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 22000, stale: false })).toEqual({
      tone: "fine",
      label: "Updated 22s ago",
      tooltip: "Updated 22s ago",
    });

    expect(formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 45000, stale: false })).toEqual({
      tone: "fine",
      label: "Updated 45s ago",
      tooltip: "Updated 45s ago",
    });

    expect(formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 60000, stale: false })).toEqual({
      tone: "stale",
      label: "Data 1 min old",
      tooltip: "Live data is 1 min old",
    });

    expect(formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 75000, stale: true })).toEqual({
      tone: "stale",
      label: "Data 1 min old",
      tooltip: "Live data is 1 min old",
    });

    expect(
      formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 4000, stale: false }, true).label,
    ).toBe("Offline");

    expect(
      formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 4000, stale: false }, true, {
        mode: "estimated",
        ageMs: 4 * 60_000,
      }),
    ).toEqual({
      tone: "stale",
      label: "Estimated",
      tooltip: "No connection. Using delays from 4 min ago.",
    });

    expect(
      formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 4000, stale: false }, true, {
        mode: "schedule-only",
        ageMs: null,
      }),
    ).toEqual({
      tone: "stale",
      label: "Schedule only",
      tooltip: "No connection. Times come from the timetable.",
    });

    expect(formatOfflineEstimateNote("estimated", 4 * 60_000)).toBe(
      "No connection. Times are estimates from 4 min ago.",
    );
    expect(formatOfflineEstimateNote("schedule-only", null, "Trips")).toBe(
      "No connection. Trips come from the timetable.",
    );

    // Alerts-only pages poll every 60s and only go stale at the 3-minute server threshold.
    expect(
      formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 75_000, stale: false, source: "alerts" }),
    ).toEqual({
      tone: "fine",
      label: "Live",
      tooltip: "Updated 1 min ago",
    });
    expect(
      formatFreshness({ version: 1, updatedAtMs: 0, ageMs: 180_000, stale: false, source: "alerts" }),
    ).toEqual({
      tone: "stale",
      label: "Data 3 min old",
      tooltip: "Live data is 3 min old",
    });
  });

  it("keeps live-feed staleness separate from the 60s alerts poll", () => {
    const t0 = 1_796_353_345_000;
    const staleTrains = {
      version: 675,
      updatedAtMs: t0,
      ageMs: 40_000,
      stale: true,
      source: "live" as const,
      receivedAtMs: t0 + 40_000,
    };
    const healthyAlertsSoon = {
      version: 676,
      updatedAtMs: t0 + 50_000,
      ageMs: 0,
      stale: false,
      source: "alerts" as const,
      receivedAtMs: t0 + 50_000,
    };
    const healthyAlertsLater = {
      ...healthyAlertsSoon,
      receivedAtMs: t0 + 75_000,
    };

    // Healthy alerts within 30s of an active live poll must not mask a stale train feed.
    expect(shouldAcceptSnapshot(staleTrains, healthyAlertsSoon)).toBe(false);
    // After 30s without a live poll (e.g. navigated to /plan), alerts can take over.
    expect(shouldAcceptSnapshot(staleTrains, healthyAlertsLater)).toBe(true);
    // Returning to /map immediately switches back to live, even if live is older and stale.
    expect(shouldAcceptSnapshot(healthyAlertsLater, staleTrains)).toBe(true);

    // Same-source rules: steady/stale updates refresh receivedAtMs, late non-stale doesn't clear stale.
    expect(
      shouldAcceptSnapshot(staleTrains, {
        ...staleTrains,
        version: 677,
        receivedAtMs: t0 + 50_000,
      }),
    ).toBe(true);
    expect(
      shouldAcceptSnapshot(staleTrains, {
        ...staleTrains,
        stale: false,
        receivedAtMs: t0 + 50_000,
      }),
    ).toBe(false);
    expect(
      shouldAcceptSnapshot(
        { ...staleTrains, stale: false },
        { ...staleTrains, updatedAtMs: t0 - 5_000, stale: false },
      ),
    ).toBe(false);
  });

  it("ages a snapshot on the device's own clock, so a clock set hours off doesn't matter", () => {
    const serverUpdatedAtMs = 1_796_288_938_974;
    const deviceArrivalMs = serverUpdatedAtMs + 4_000 + 12 * 3_600_000; // device runs 12 h ahead
    const snapshot = {
      version: 7,
      updatedAtMs: serverUpdatedAtMs,
      ageMs: 4_000,
      stale: false,
      receivedAtMs: deviceArrivalMs,
    };
    expect(snapshotAgeMs(snapshot, deviceArrivalMs + 10_000)).toBe(14_000);
    // Before the browser stamps a snapshot (or before the clock ticks), fall back to the server's age.
    expect(snapshotAgeMs({ ...snapshot, receivedAtMs: undefined }, deviceArrivalMs)).toBe(4_000);
    expect(snapshotAgeMs(snapshot, 0)).toBe(4_000);

    // HTTP cache/revalidation age (httpAgeMs) adds to server ageMs in all cases; negative/NaN ignored.
    expect(snapshotAgeMs({ ...snapshot, httpAgeMs: 8_000 }, deviceArrivalMs + 10_000)).toBe(22_000);
    expect(
      snapshotAgeMs({ ...snapshot, receivedAtMs: undefined, httpAgeMs: 8_000 }, deviceArrivalMs),
    ).toBe(12_000);
    expect(snapshotAgeMs({ ...snapshot, httpAgeMs: 8_000 }, 0)).toBe(12_000);
    expect(snapshotAgeMs({ ...snapshot, httpAgeMs: -5_000 }, deviceArrivalMs + 10_000)).toBe(14_000);
    expect(snapshotAgeMs({ ...snapshot, httpAgeMs: Number.NaN }, deviceArrivalMs)).toBe(4_000);
  });

  it("derives station matches and mostConnectedStation dynamically from data", () => {
    expect(mostConnectedStation.lines.length).toBeGreaterThanOrEqual(4);
    const matches = getPickerStations({
      savedIds: ["EMBR"],
      recentIds: ["FRMT"],
      query: "embr",
    });
    expect(matches.saved.map((s) => s.id)).toEqual(["EMBR"]);
    expect(matches.recent).toHaveLength(0);
  });

  it("formats Train Sync instructions with human station names and 12-hour times", () => {
    const names: Record<string, string> = {
      FRMT: "Fremont",
      EMBR: "Embarcadero",
      "16TH": "16th Street / Mission",
    };
    const resolve = (code: string) => names[code] ?? code;
    expect(
      formatSyncInstructionText(
        "Board Green (OAK Airport / SF / Daly City) at FRMT Platform 2 at 09:19",
        resolve,
      ),
    ).toBe("Board Green (OAK Airport / SF / Daly City) at Fremont Platform 2 at 9:19 am");
    expect(formatSyncInstructionText("Exit at 16TH at 17:05", resolve)).toBe(
      "Exit at 16th Street / Mission at 5:05 pm",
    );
  });

  it("replaces generic alert headers with concise description summaries", () => {
    expect(isGenericAlertHeader("BART.gov Alert")).toBe(true);
    expect(isGenericAlertHeader("10-min delay through Transbay Tube")).toBe(false);
    expect(
      formatAlertHeadline({
        header: "BART.gov Alert",
        description:
          "Expect 30-minute delays starting at 9pm each night between Millbrae, SFO, and Daly City. Extra shuttle service applies.",
      }),
    ).toBe(
      "Expect 30-minute delays starting at 9pm each night between Millbrae, SFO, and Daly City.",
    );
    expect(
      formatAlertHeadline({
        header: "Single tracking near Embarcadero",
        description: "More details.",
      }),
    ).toBe("Single tracking near Embarcadero");
  });

  it("drops untargeted system-wide notices from itinerary warnings", () => {
    const base = {
      effect: "UNKNOWN_EFFECT" as const,
      header: "BART.gov Alert",
      description: "Night delays.",
      activePeriods: [],
      source: "gtfs-rt" as const,
    };
    const targetedLine = { ...base, id: "l1", affectedLineIds: ["red"], affectedStationIds: [] };
    const targetedStation = {
      ...base,
      id: "s1",
      affectedLineIds: [],
      affectedStationIds: ["EMBR"],
    };
    const systemWide = { ...base, id: "sys", affectedLineIds: [], affectedStationIds: [] };

    expect(
      filterRelevantItineraryWarnings([systemWide, targetedLine, targetedStation]).map((w) => w.id),
    ).toEqual(["l1", "s1"]);
  });

  it("splits leading advisory category labels ending with a colon", () => {
    expect(
      splitAdvisoryTitle(
        "Single Tracking Alert: Late night rail work on the Yellow Line in Contra Costa County",
      ),
    ).toEqual({
      prefix: "Single Tracking Alert:",
      rest: "Late night rail work on the Yellow Line in Contra Costa County",
    });
    expect(
      splitAdvisoryTitle(
        "Reduced service alert: Expect 9-minute average waits for BART to OAK service",
      ),
    ).toEqual({
      prefix: "Reduced service alert:",
      rest: "Expect 9-minute average waits for BART to OAK service",
    });
    expect(splitAdvisoryTitle("Planned elevator maintenance at Embarcadero")).toEqual({
      prefix: null,
      rest: "Planned elevator maintenance at Embarcadero",
    });
    expect(splitAdvisoryTitle("https://www.bart.gov advisory details")).toEqual({
      prefix: null,
      rest: "https://www.bart.gov advisory details",
    });
    expect(
      splitAdvisoryTitle(
        "This sentence is way too long to be a short category label before a colon: actual body text",
      ),
    ).toEqual({
      prefix: null,
      rest: "This sentence is way too long to be a short category label before a colon: actual body text",
    });
  });
});
