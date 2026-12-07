import type { Disruption } from "@tidebound/bart-math";
import { describe, expect, it } from "vitest";

import { MAP_LINE_STATION_ORDERS, MAP_LINES, MAP_STATIONS } from "../generated/map-geo";
import { railLines } from "./bart-static";
import { getOrderedStationsForLine } from "./bart-timetable";
import {
  buildDisruptionsGeoJson,
  disruptionLabel,
  disruptionSeverityRank,
  formatDisruptionSummary,
  isTrainHeld,
  sliceLineBetween,
  sortDisruptionsBySeverity,
  splitLinesForClosures,
  trainDelayText,
  trainDelayTier,
  trainHeldText,
} from "./map-disruptions";
import { getStitchedTracks, projectOntoTrack } from "./track-snap";

const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((37.75 * Math.PI) / 180);

function distM(a: readonly [number, number], b: readonly [number, number]): number {
  return Math.hypot((a[0] - b[0]) * M_PER_DEG_LNG, (a[1] - b[1]) * M_PER_DEG_LAT);
}

function lengthM(coords: readonly (readonly [number, number])[]): number {
  let sum = 0;
  for (let i = 1; i < coords.length; i++) sum += distM(coords[i - 1]!, coords[i]!);
  return sum;
}

function stationPoint(id: string): [number, number] {
  const f = MAP_STATIONS.features.find((s) => s.properties.id === id);
  if (!f) throw new Error(id);
  return f.geometry.coordinates as [number, number];
}

function label(id: string): string {
  return MAP_STATIONS.features.find((s) => s.properties.id === id)!.properties.label;
}

const order = (lineId: string) => getOrderedStationsForLine(lineId).stations.map((s) => s.id);

function disruption(overrides: Partial<Disruption>): Disruption {
  return {
    id: "d1",
    kind: "no-service",
    cause: "schedule",
    lineId: "red",
    directionId: null,
    stationIds: [],
    alertIds: [],
    sinceMs: 0,
    ...overrides,
  };
}

describe("sliceLineBetween", () => {
  it("cuts a stretch between two neighboring stations that ends at each station", () => {
    // Every line, since some lines' pieces run against the stitched track (Orange's do).
    for (const lineId of ["red", "orange", "yellow", "blue", "green"]) {
      const stations = order(lineId);
      const track = getStitchedTracks().get(lineId)!;
      for (let i = 0; i + 1 < stations.length; i++) {
        const [a, b] = [stations[i]!, stations[i + 1]!];
        const pieces = sliceLineBetween(lineId, a, b);
        expect(pieces.length, `${lineId} ${a}-${b}`).toBeGreaterThan(0);
        const ends = pieces.flatMap((p) => [p.coordinates[0]!, p.coordinates.at(-1)!]);
        const nearest = (id: string) => Math.min(...ends.map((e) => distM(e, stationPoint(id))));
        // A few dots sit off the drawn line (SFIA by ~42 m); a slice can't end closer than that.
        const offLine = (id: string) =>
          projectOntoTrack(track, stationPoint(id)[1], stationPoint(id)[0])!.perpDistM;
        expect(nearest(a), `${lineId} ${a}-${b} at ${a}`).toBeLessThan(
          Math.max(30, offLine(a) + 1),
        );
        expect(nearest(b), `${lineId} ${a}-${b} at ${b}`).toBeLessThan(
          Math.max(30, offLine(b) + 1),
        );
        // And it's only that stretch, not a longer way round.
        const sliced = pieces.reduce((sum, p) => sum + lengthM(p.coordinates), 0);
        expect(sliced, `${lineId} ${a}-${b} length`).toBeLessThan(
          distM(stationPoint(a), stationPoint(b)) * 3 + 100,
        );
      }
    }
  });

  it("covers the whole line, across its shared-track pieces, from terminal to terminal", () => {
    for (const lineId of ["red", "orange", "yellow", "blue", "green"]) {
      const stations = order(lineId);
      const pieces = sliceLineBetween(lineId, stations[0]!, stations.at(-1)!);
      const sliced = pieces.reduce((sum, p) => sum + lengthM(p.coordinates), 0);
      const full = MAP_LINES.features
        .filter((f) => f.properties.id === lineId)
        .reduce((sum, f) => sum + lengthM(f.geometry.coordinates), 0);
      expect(Math.abs(sliced - full) / full, lineId).toBeLessThan(0.01);
    }
  });

  it("keeps each piece's shared-track offset and sharedCount so glow scales cleanly across trunks", () => {
    const offsets = new Set(
      MAP_LINES.features.filter((f) => f.properties.id === "red").map((f) => f.properties.offset),
    );
    const red = order("red");
    for (const p of sliceLineBetween("red", red[0]!, red.at(-1)!)) {
      expect(offsets.has(p.offset)).toBe(true);
    }
    expect(sliceLineBetween("yellow", "DALY", "BALB")[0]?.sharedCount).toBe(4);
    expect(sliceLineBetween("blue", "CAST", "WDUB")[0]?.sharedCount).toBe(1);
  });

  it("gives nothing for a station that isn't on the map or on the line", () => {
    expect(sliceLineBetween("red", "NOPE", "DALY")).toEqual([]);
    expect(sliceLineBetween("nope", "DALY", "BALB")).toEqual([]);
    // Antioch is nowhere near the Red line.
    expect(sliceLineBetween("red", "ANTC", "DALY")).toEqual([]);
  });
});

describe("splitLinesForClosures", () => {
  it("returns the plain lines when nothing is closed", () => {
    expect(splitLinesForClosures([])).toBe(MAP_LINES);
    expect(
      splitLinesForClosures([
        disruption({ kind: "delayed", cause: "late-trains", stationIds: order("red") }),
      ]),
    ).toBe(MAP_LINES);
  });

  it("marks a closed stretch so the solid line is cut there and the rest stays whole", () => {
    const red = order("red");
    const closed = red.slice(-4);
    const lines = splitLinesForClosures([disruption({ id: "x", stationIds: closed })]);
    const redFeatures = lines.features.filter((f) => f.properties.id === "red");
    const ghost = redFeatures.filter((f) => f.properties.closedBy === "x");
    const solid = redFeatures.filter((f) => f.properties.closedBy === undefined);
    const len = (fs: typeof redFeatures) =>
      fs.reduce((sum, f) => sum + lengthM(f.geometry.coordinates), 0);
    const expected = sliceLineBetween("red", closed[0]!, closed.at(-1)!).reduce(
      (sum, p) => sum + lengthM(p.coordinates),
      0,
    );
    expect(Math.abs(len(ghost) - expected)).toBeLessThan(5);
    const full = len(MAP_LINES.features.filter((f) => f.properties.id === "red"));
    expect(Math.abs(len(ghost) + len(solid) - full) / full).toBeLessThan(0.001);
    // Other lines are untouched.
    expect(lines.features.filter((f) => f.properties.id !== "red")).toEqual(
      MAP_LINES.features.filter((f) => f.properties.id !== "red"),
    );
  });
});

describe("buildDisruptionsGeoJson", () => {
  it("draws a glow under delayed stretches and one chip per disruption", () => {
    const red = order("red");
    const data = buildDisruptionsGeoJson([
      disruption({
        id: "late",
        kind: "delayed",
        cause: "late-trains",
        stationIds: red.slice(0, 3),
        delaySec: 600,
      }),
      disruption({ id: "off", stationIds: red.slice(-3) }),
    ]);
    const glow = data.features.filter((f) => f.geometry.type === "LineString");
    const chips = data.features.filter((f) => f.geometry.type === "Point");
    expect(new Set(glow.map((f) => f.properties.disruptionId))).toEqual(new Set(["late"]));
    expect(chips.map((f) => f.properties.disruptionId).sort()).toEqual(["late", "off"]);
    expect(chips.every((f) => f.properties.id === "red" && f.properties.label.length > 0)).toBe(
      true,
    );
  });

  it("places Blue stretch chip anchors on solo eastbound track when spanning Bay Fair trunk and West Dublin", () => {
    const data = buildDisruptionsGeoJson([
      disruption({
        id: "blue-delay",
        kind: "delayed",
        cause: "late-trains",
        lineId: "blue",
        directionId: 0,
        stationIds: ["LAKE", "FTVL", "COLS", "SANL", "BAYF", "CAST", "WDUB"],
        delaySec: 300,
      }),
    ]);
    const chip = data.features.find((f) => f.geometry.type === "Point");
    expect(chip).toBeDefined();
    if (!chip || chip.geometry.type !== "Point") throw new Error("chip missing");
    // Must land east of Bay Fair (-122.114) on the solo Blue branch and carry a valid callout corner.
    expect(chip.geometry.coordinates[0]).toBeGreaterThan(-122.114);
    expect(["bottom-left", "bottom-right", "top-left", "top-right"]).toContain(
      chip.properties.anchor,
    );
  });

  it("flows callouts into empty map space away from bends, neighboring lines, and sibling callouts", () => {
    const yellowBend = buildDisruptionsGeoJson([
      disruption({
        id: "yellow-delay",
        kind: "delayed",
        cause: "late-trains",
        lineId: "yellow",
        directionId: 1,
        stationIds: ["CONC", "WCRK", "LAFY", "ORIN"],
        delaySec: 300,
      }),
    ]);
    const yellowChip = yellowBend.features.find((f) => f.geometry.type === "Point");
    expect(yellowChip?.properties.anchor).not.toBe("bottom-left");

    const redWest = buildDisruptionsGeoJson([
      disruption({
        id: "red-delay",
        kind: "delayed",
        cause: "late-trains",
        lineId: "red",
        directionId: 0,
        stationIds: ["WOAK", "12TH", "19TH", "MCAR", "ASHB", "DBRK"],
        delaySec: 420,
      }),
    ]);
    const redChip = redWest.features.find((f) => f.geometry.type === "Point");
    expect(["bottom-right", "top-right"]).toContain(redChip?.properties.anchor);

    const concurrent = buildDisruptionsGeoJson([
      disruption({
        id: "red-corridor",
        kind: "delayed",
        cause: "late-trains",
        lineId: "red",
        directionId: 0,
        stationIds: ["MCAR", "ASHB", "DBRK", "NBRK", "PLZA", "DELN", "RICH"],
        delaySec: 360,
      }),
      disruption({
        id: "orange-corridor",
        kind: "delayed",
        cause: "late-trains",
        lineId: "orange",
        directionId: 0,
        stationIds: ["MCAR", "ASHB", "DBRK", "NBRK", "PLZA", "DELN", "RICH"],
        delaySec: 420,
      }),
    ]);
    const chips = concurrent.features.filter((f) => f.geometry.type === "Point");
    expect(chips).toHaveLength(2);
    const sameSpot =
      chips[0]!.geometry.coordinates[0] === chips[1]!.geometry.coordinates[0] &&
      chips[0]!.geometry.coordinates[1] === chips[1]!.geometry.coordinates[1] &&
      chips[0]!.properties.anchor === chips[1]!.properties.anchor;
    expect(sameSpot).toBe(false);
  });

  it("ranks closures ahead of worst delays, assigns chip sortKey, and formats summaries", () => {
    const red = order("red");
    const mild = disruption({
      id: "mild",
      kind: "delayed",
      cause: "late-trains",
      stationIds: red.slice(0, 3),
      delaySec: 300,
    });
    const severe = disruption({
      id: "severe",
      kind: "delayed",
      cause: "late-trains",
      stationIds: red.slice(3, 6),
      delaySec: 900,
    });
    const closed = disruption({
      id: "closed",
      kind: "no-service",
      cause: "schedule",
      stationIds: red.slice(-3),
    });

    expect(disruptionSeverityRank(closed)).toBeLessThan(disruptionSeverityRank(severe));
    expect(disruptionSeverityRank(severe)).toBeLessThan(disruptionSeverityRank(mild));
    expect(sortDisruptionsBySeverity([mild, closed, severe]).map((d) => d.id)).toEqual([
      "closed",
      "severe",
      "mild",
    ]);

    const data = buildDisruptionsGeoJson([mild, closed, severe]);
    const chipSortById = Object.fromEntries(
      data.features
        .filter((f) => f.geometry.type === "Point")
        .map((f) => [f.properties.disruptionId, f.properties.sortKey]),
    );
    expect(chipSortById.closed!).toBeLessThan(chipSortById.severe!);
    expect(chipSortById.severe!).toBeLessThan(chipSortById.mild!);

    expect(formatDisruptionSummary([])).toBe("");
    expect(formatDisruptionSummary([closed])).toBe("1 closure");
    expect(formatDisruptionSummary([closed, { ...closed, id: "c2" }])).toBe("2 closures");
    expect(formatDisruptionSummary([mild])).toBe("1 delay");
    expect(formatDisruptionSummary([mild, severe])).toBe("2 delays");
    expect(formatDisruptionSummary([closed, mild, severe])).toBe("1 closure, 2 delays");
  });

  it("skips a disruption whose stations aren't on the map", () => {
    expect(
      buildDisruptionsGeoJson([disruption({ stationIds: ["NOPE", "ALSO"] })]).features,
    ).toEqual([]);
  });
});

describe("disruptionLabel", () => {
  it("names a whole line off for the day", () => {
    expect(disruptionLabel(disruption({ stationIds: order("red") }))).toBe("No Red trains today");
  });

  it("names a closed stretch, and when trains come back", () => {
    const s = ["DALY", "BALB", "GLEN", "24TH"];
    const stretch = `${label("DALY")}–${label("24TH")}`;
    expect(disruptionLabel(disruption({ stationIds: s, untilSec: 7 * 3600 + 12 * 60 }))).toBe(
      `No trains ${stretch} until 7:12 am`,
    );
    expect(disruptionLabel(disruption({ stationIds: s }))).toBe(`No trains ${stretch} today`);
    expect(disruptionLabel(disruption({ stationIds: s, busBridge: true }))).toBe(
      `No trains ${stretch} today, bus bridge`,
    );
    // Canceled trains say nothing about how long it lasts.
    expect(disruptionLabel(disruption({ cause: "canceled", stationIds: s }))).toBe(
      `No trains ${stretch}`,
    );
  });

  it("names a delay, with its direction when it has one", () => {
    const yellow = order("yellow");
    const late = {
      kind: "delayed",
      cause: "late-trains",
      lineId: "yellow",
      delaySec: 590,
    } as const;
    expect(
      disruptionLabel(disruption({ ...late, directionId: 0, stationIds: yellow.slice(2, 5) })),
    ).toBe(`Yellow to ${label(yellow.at(-1)!)}, ~10 min late`);
    expect(
      disruptionLabel(
        disruption({ ...late, directionId: 1, stationIds: yellow.slice(2, 5).reverse() }),
      ),
    ).toBe(`Yellow to ${label(yellow[0]!)}, ~10 min late`);
    expect(
      disruptionLabel(disruption({ ...late, directionId: null, stationIds: yellow.slice(2, 5) })),
    ).toBe("Yellow, ~10 min late");
  });

  it("names a held train by the station it left", () => {
    const held = disruption({
      kind: "delayed",
      cause: "held-train",
      lineId: "yellow",
      directionId: 0,
      stationIds: ["CONC", "NCON"],
      delaySec: 400,
    });
    expect(disruptionLabel(held)).toBe(`Yellow train held near ${label("CONC")}`);
  });
});

describe("trainDelayText", () => {
  const train = (delaySec: number, realtime = true) => ({ delaySec, realtime });

  it("shows minutes late for live trains 3 or more minutes late", () => {
    expect(trainDelayText(train(179))).toBeNull();
    expect(trainDelayText(train(180))).toBe("+3");
    expect(trainDelayText(train(725))).toBe("+12");
    expect(trainDelayText(train(10_800))).toBe("+180");
  });

  it("shows nothing for scheduled trains or delays too big to be real", () => {
    expect(trainDelayText(train(600, false))).toBeNull();
    expect(trainDelayText(train(10_801))).toBeNull();
    expect(trainDelayText(train(-300))).toBeNull();
  });
});

describe("trainDelayTier", () => {
  const train = (delaySec: number, realtime = true) => ({ delaySec, realtime });

  it("assigns tiers 1 (3-5m), 2 (6-9m), and 3 (10+m) for live late trains", () => {
    expect(trainDelayTier(train(179))).toBeNull();
    expect(trainDelayTier(train(180))).toBe(1);
    expect(trainDelayTier(train(320))).toBe(1);
    expect(trainDelayTier(train(360))).toBe(2);
    expect(trainDelayTier(train(540))).toBe(2);
    expect(trainDelayTier(train(600))).toBe(3);
    expect(trainDelayTier(train(1800))).toBe(3);
    expect(trainDelayTier(train(600, false))).toBeNull();
    expect(trainDelayTier(train(10_801))).toBeNull();
  });
});

describe("trainHeldText", () => {
  const train = (heldSec: number | undefined, realtime = true) => ({ heldSec, realtime });

  it("formats Held (+Nm) for live trains held 4+ minutes and omits others", () => {
    expect(isTrainHeld(train(undefined))).toBe(false);
    expect(isTrainHeld(train(239))).toBe(false);
    expect(trainHeldText(train(239))).toBeNull();
    expect(isTrainHeld(train(240))).toBe(true);
    expect(trainHeldText(train(240))).toBe("Held (+4m)");
    expect(trainHeldText(train(330))).toBe("Held (+6m)");
    expect(trainHeldText(train(300, false))).toBeNull();
    expect(trainHeldText(train(10_801))).toBeNull();
  });

  it("precomputes MAP_LINE_STATION_ORDERS identically to getOrderedStationsForLine", () => {
    for (const line of railLines) {
      expect(MAP_LINE_STATION_ORDERS[line.id]).toEqual(order(line.id));
    }
  });
});
