import type { ActiveTripSession, Disruption } from "@tidebound/bart-math";
import { DARK_TOKENS, LIGHT_LINE_COLORS, LIGHT_TOKENS } from "@tidebound/bart-ui";
import { describe, expect, it } from "vitest";

import { getOrderedStationsForLine } from "./bart-timetable";
import {
  buildCorridorEtaGeoJson,
  buildMapStyle,
  buildSelectedCorridorGeoJson,
  buildTrainsGeoJson,
  calloutImageId,
  DELAY_BADGE_MIN_ZOOM,
  delayRingImageId,
  deriveMapActiveTripHighlight,
  deriveMapSyncHighlight,
  parseCalloutImageId,
  parseDelayRingImageId,
  parseTrainIconId,
  resolveMapTap,
  resolveMapTrains,
  SYNC_HIGHLIGHT_COLORS,
  trainArrowOffset,
  trainIconId,
  trainIconSize,
  trainsAtPoint,
  visibleTrains,
} from "./map-style";
import type { SyncSession, TrackedTrain } from "./types";

const state = { trains: [], activeLineIds: [], selectedTripId: null, followedTripId: null };
const TRAIN_LAYERS = ["bart-trains", "bart-trains-top"];
/** Symbol layers whose images (arrows, chips, badges) the canvas draws itself. */
const CANVAS_IMAGE_LAYERS = [
  ...TRAIN_LAYERS,
  "bart-corridor-etas",
  "bart-disruption-chips",
  "bart-train-delays",
  "bart-train-delay-rings",
  "bart-elevator-badges",
  "bart-sync-station-labels",
  "bart-sync-train-labels",
];

describe("buildMapStyle", () => {
  for (const theme of ["dark", "light"] as const) {
    const style = buildMapStyle(theme, "http://localhost:3000", state);

    it(`${theme}: needs no sprite and draws every label in sentence-case Manrope`, () => {
      for (const layer of style.layers) {
        if (layer.type !== "symbol") continue;
        if (!CANVAS_IMAGE_LAYERS.includes(layer.id)) {
          expect(layer.layout?.["icon-image"], layer.id).toBeUndefined();
        }
        expect(layer.layout?.["text-transform"], layer.id).toBeUndefined();
        if (layer.layout?.["text-field"] === undefined) continue;
        expect(JSON.stringify(layer.layout?.["text-font"]), layer.id).toContain("Manrope");
      }
    });

    it(`${theme}: keeps the basemap to land, water, roads, and labels`, () => {
      const ids = style.layers.map((l) => l.id);
      expect(ids).toContain("water");
      expect(ids).toContain("roads_major");
      expect(ids.some((id) => /buildings|pois|landuse_park|boundaries|roads_rail/.test(id))).toBe(
        false,
      );
      // BART draws on top of the basemap, and the selected train on top of every other train.
      expect(ids.slice(-2)).toEqual(TRAIN_LAYERS);
    });

    it(`${theme}: never hides a train to make room for another`, () => {
      for (const layer of style.layers.filter((l) => TRAIN_LAYERS.includes(l.id))) {
        if (layer.type !== "symbol") throw new Error(layer.id);
        expect(layer.layout?.["icon-allow-overlap"]).toBe(true);
        expect(layer.layout?.["icon-ignore-placement"]).toBe(true);
      }
    });
  }

  it("omits gray route casing in both themes by using light-calibrated line colors", () => {
    const ids = (theme: "dark" | "light") =>
      buildMapStyle(theme, "http://localhost:3000", state).layers.map((l) => l.id);
    expect(ids("light")).not.toContain("bart-lines-casing");
    expect(ids("dark")).not.toContain("bart-lines-casing");

    const lightTrainIcons = buildTrainsGeoJson("light", {
      trains: [
        {
          tripId: "trip-1",
          routeId: "yellow",
          lineId: "yellow",
          headsign: "Antioch",
          directionId: 0,
          lat: 37.8,
          lng: -122.27,
          bearingDeg: 45,
          status: "IN_TRANSIT",
          previousStationId: "12TH",
          nextStationId: "19TH",
          nextPlatformStopId: "19TH_1",
          nextPlatformCode: "1",
          progress: 0.5,
          delaySec: 0,
          etaNextSec: 60,
          realtime: true,
          approximate: true,
          cars: 8,
          upcomingStops: [],
        },
      ],
      activeLineIds: [],
      selectedTripId: null,
      followedTripId: null,
    });
    expect(lightTrainIcons.features[0]?.properties.icon).toBe(
      `train:${LIGHT_LINE_COLORS.yellow}:${LIGHT_TOKENS.bg}`,
    );
  });

  it("offsets shared route strokes by 1px gaps using a top-level zoom step", () => {
    for (const theme of ["dark", "light"] as const) {
      const style = buildMapStyle(theme, "http://localhost:3000", state);
      const layer = style.layers.find((l) => l.id === "bart-lines");
      if (!layer || layer.type !== "line") throw new Error("bart-lines missing");
      expect(layer.paint?.["line-offset"]).toEqual([
        "step",
        ["zoom"],
        ["*", ["get", "offset"], 3],
        11,
        ["*", ["get", "offset"], 4],
      ]);
    }
  });

  it("names each train arrow by the colors the canvas needs to draw it", () => {
    expect(parseTrainIconId(trainIconId("#FFC20E", "#808080", null))).toEqual({
      fill: "#FFC20E",
      ring: "#808080",
      selectRing: null,
    });
    expect(parseTrainIconId(trainIconId("#FFC20E", "#000000", "#EDEDED"))?.selectRing).toBe(
      "#EDEDED",
    );
    expect(parseTrainIconId("some-basemap-icon")).toBeNull();
  });
});

describe("crowded trains", () => {
  // Screen px = degrees, so test trains can be placed by pixel.
  const project = (t: { lng: number; lat: number }) => ({ x: t.lng, y: t.lat });
  const train = (tripId: string, lng: number, lat: number, bearingDeg: number) => ({
    tripId,
    lng,
    lat,
    bearingDeg,
  });

  it("shrinks arrows when zoomed out, and their lane offset with them", () => {
    expect(trainIconSize(5)).toBe(0.65);
    expect(trainIconSize(16)).toBe(1);
    expect(trainIconSize(11)).toBeCloseTo(0.825);
    expect(Math.hypot(trainArrowOffset(0, 9).x, trainArrowOffset(0, 9).y)).toBeCloseTo(7 * 0.65);
  });

  it("puts each arrow to the right of the way it's heading", () => {
    const east = trainArrowOffset(90, 13);
    expect(east.x).toBeCloseTo(0);
    expect(east.y).toBeCloseTo(7); // heading east, the right-hand side is south (screen down)
    const north = trainArrowOffset(0, 13);
    expect(north.x).toBeCloseTo(7);
    expect(north.y).toBeCloseTo(0);
  });

  it("tells apart two trains passing on one track by their lanes", () => {
    const north = train("north", 100, 100, 0);
    const south = train("south", 100, 100, 180);
    const both = [north, south];
    // At zoom 13 the northbound arrow is drawn at x 107, the southbound one at x 93.
    expect(trainsAtPoint(both, project, 13, { x: 107, y: 100 })).toEqual([north]);
    expect(trainsAtPoint(both, project, 13, { x: 93, y: 101 })).toEqual([south]);
    // Between the lanes, both are in reach, so the rider picks.
    expect(trainsAtPoint(both, project, 13, { x: 100, y: 100 })).toHaveLength(2);
  });

  it("lists every train stacked under a tap, nearest first, and ignores ones out of reach", () => {
    const a = train("a", 100, 100, 0);
    const b = train("b", 101, 100, 0);
    const far = train("far", 200, 200, 0);
    expect(
      trainsAtPoint([far, b, a], project, 13, { x: 107, y: 100 }).map((t) => t.tripId),
    ).toEqual(["a", "b"]);
    expect(trainsAtPoint([far], project, 13, { x: 107, y: 100 })).toEqual([]);
  });

  it("prioritizes direct train hits, then station labels, then train reach, then station circles", () => {
    const t = train("t1", 100, 100, 0);
    expect(
      resolveMapTap({
        directTrainHits: [t],
        reachTrainHits: [t],
        labelStationId: "EMBR",
        circleStationId: "EMBR",
      }),
    ).toEqual({ kind: "trains", trains: [t] });
    expect(
      resolveMapTap({
        directTrainHits: [],
        reachTrainHits: [t],
        labelStationId: "PHIL",
        circleStationId: null,
      }),
    ).toEqual({ kind: "station", stationId: "PHIL" });
    expect(
      resolveMapTap({
        directTrainHits: [],
        reachTrainHits: [t],
        labelStationId: null,
        circleStationId: "PHIL",
      }),
    ).toEqual({ kind: "trains", trains: [t] });
    expect(
      resolveMapTap({
        directTrainHits: [],
        reachTrainHits: [],
        labelStationId: null,
        circleStationId: "PHIL",
      }),
    ).toEqual({ kind: "station", stationId: "PHIL" });
    expect(
      resolveMapTap({
        directTrainHits: [],
        reachTrainHits: [],
        labelStationId: null,
        circleStationId: null,
      }),
    ).toEqual({ kind: "empty" });
  });

  it("puts disruption chips after labels and marked stretches last, and trains still win", () => {
    const t = train("t1", 100, 100, 0);
    const none = {
      directTrainHits: [],
      reachTrainHits: [],
      labelStationId: null,
      circleStationId: null,
    };
    const chip = { kind: "disruption", disruptionId: "chip" };
    expect(resolveMapTap({ ...none, directTrainHits: [t], chipDisruptionId: "chip" })).toEqual({
      kind: "trains",
      trains: [t],
    });
    expect(resolveMapTap({ ...none, labelStationId: "PHIL", chipDisruptionId: "chip" })).toEqual({
      kind: "station",
      stationId: "PHIL",
    });
    expect(
      resolveMapTap({
        ...none,
        reachTrainHits: [t],
        chipDisruptionId: "chip",
        circleStationId: "PHIL",
      }),
    ).toEqual(chip);
    expect(resolveMapTap({ ...none, reachTrainHits: [t], stretchDisruptionId: "stretch" })).toEqual(
      { kind: "trains", trains: [t] },
    );
    expect(
      resolveMapTap({ ...none, circleStationId: "PHIL", stretchDisruptionId: "stretch" }),
    ).toEqual({ kind: "station", stationId: "PHIL" });
    expect(resolveMapTap({ ...none, stretchDisruptionId: "stretch" })).toEqual({
      kind: "disruption",
      disruptionId: "stretch",
    });
  });

  it("adds a station selection ring layer only when selectedStationId is set", () => {
    const unselected = buildMapStyle("dark", "http://localhost:3000", state);
    expect(unselected.layers.some((l) => l.id === "bart-station-selected")).toBe(false);

    const selected = buildMapStyle("dark", "http://localhost:3000", {
      ...state,
      selectedStationId: "PHIL",
    });
    expect(selected.layers.some((l) => l.id === "bart-station-selected")).toBe(true);
  });
});

describe("disruptions on the map", () => {
  const origin = "http://localhost:3000";
  const red = getOrderedStationsForLine("red").stations.map((s) => s.id);
  const closure: Disruption = {
    id: "closed|red",
    kind: "no-service",
    cause: "schedule",
    lineId: "red",
    directionId: null,
    stationIds: red.slice(-3),
    alertIds: [],
    sinceMs: 0,
  };
  const delay: Disruption = {
    ...closure,
    id: "delayed|red",
    kind: "delayed",
    cause: "late-trains",
    stationIds: red.slice(0, 3),
    delaySec: 600,
  };
  const layer = (style: ReturnType<typeof buildMapStyle>, id: string) => {
    const found = style.layers.find((l) => l.id === id);
    if (!found) throw new Error(`${id} missing`);
    return found;
  };

  it("glows under the lines, ghosts and chips over them, and badges under the trains", () => {
    const ids = buildMapStyle("dark", origin, state).layers.map((l) => l.id);
    const at = (id: string) => ids.indexOf(id);
    for (const id of [
      "bart-disruption-glow",
      "bart-disruption-ghost",
      "bart-disruption-chips",
      "bart-train-delays",
      "bart-train-delay-rings",
      "bart-elevator-badges",
    ]) {
      expect(at(id), id).toBeGreaterThan(-1);
    }
    expect(at("bart-disruption-glow")).toBeLessThan(at("bart-lines"));
    expect(at("bart-disruption-ghost")).toBeGreaterThan(at("bart-lines"));
    expect(at("bart-disruption-chips")).toBeGreaterThan(at("bart-disruption-ghost"));
    expect(at("bart-disruption-chips")).toBeGreaterThan(at("bart-station-labels"));
    expect(at("bart-disruption-chips")).toBeLessThan(at("bart-trains"));
    expect(at("bart-elevator-badges")).toBeGreaterThan(at("bart-stations"));
    expect(at("bart-train-delays")).toBeLessThan(at("bart-trains"));
    expect(at("bart-train-delay-rings")).toBeLessThan(at("bart-trains"));
  });

  it("cuts a closed stretch out of the solid line and draws it as the ghost", () => {
    const style = buildMapStyle("dark", origin, { ...state, disruptions: [closure, delay] });
    const lines = style.sources["bart-lines"];
    if (lines?.type !== "geojson" || typeof lines.data !== "object") throw new Error("bart-lines");
    const features = (lines.data as { features: Array<{ properties: { closedBy?: string } }> })
      .features;
    expect(features.some((f) => f.properties.closedBy === closure.id)).toBe(true);
    expect(features.some((f) => f.properties.closedBy === delay.id)).toBe(false);
    const solidLines = layer(style, "bart-lines");
    if (solidLines.type !== "line") throw new Error("bart-lines");
    expect(JSON.stringify(solidLines.filter)).toContain("closedBy");
    const ghost = layer(style, "bart-disruption-ghost");
    if (ghost.type !== "line") throw new Error("ghost");
    expect(JSON.stringify(ghost.filter)).toContain("closedBy");
    expect(ghost.paint?.["line-dasharray"]).toBeDefined();
  });

  it("hides chips on lines a filter leaves out", () => {
    const chips = (activeLineIds: string[]) => {
      const l = layer(
        buildMapStyle("dark", origin, { ...state, activeLineIds, disruptions: [delay] }),
        "bart-disruption-chips",
      );
      if (l.type !== "symbol") throw new Error("chips");
      return l;
    };
    expect(JSON.stringify(chips([]).filter)).not.toContain("yellow");
    expect(JSON.stringify(chips(["yellow"]).filter)).toContain('["literal",["yellow"]]');
  });

  it("puts elevator badges only on stations with an elevator alert, and never hides them", () => {
    const style = buildMapStyle("dark", origin, { ...state, elevatorStationIds: ["12TH"] });
    const badges = layer(style, "bart-elevator-badges");
    if (badges.type !== "symbol") throw new Error("badges");
    expect(JSON.stringify(badges.filter)).toContain("12TH");
    expect(badges.layout?.["icon-allow-overlap"]).toBe(true);
  });

  it("gives minutes badges only to live trains running 3 or more minutes late", () => {
    const base = {
      routeId: "yellow",
      lineId: "yellow",
      headsign: "Antioch",
      directionId: 0 as const,
      lat: 37.8,
      lng: -122.27,
      bearingDeg: 45,
      status: "IN_TRANSIT" as const,
      previousStationId: "12TH",
      nextStationId: "19TH",
      nextPlatformStopId: "19TH_1",
      nextPlatformCode: "1",
      progress: 0.5,
      etaNextSec: 60,
      approximate: true as const,
      cars: 8,
      upcomingStops: [],
    };
    const data = buildTrainsGeoJson("dark", {
      ...state,
      trains: [
        { ...base, tripId: "late", delaySec: 720, realtime: true },
        { ...base, tripId: "ontime", delaySec: 60, realtime: true },
        { ...base, tripId: "scheduled", delaySec: 720, realtime: false },
      ],
    });
    const delays = Object.fromEntries(
      data.features.map((f) => [f.properties.tripId, (f.properties as { delay?: string }).delay]),
    );
    expect(delays).toEqual({ late: "+12", ontime: undefined, scheduled: undefined });
  });

  it("keeps tiered delay rings at all zooms, unveils sorted 4-way +N badges at DELAY_BADGE_MIN_ZOOM, and sorts disruption chips", () => {
    const style = buildMapStyle("dark", origin, state);
    const delaysLayer = layer(style, "bart-train-delays");
    if (delaysLayer.type !== "symbol") throw new Error("delays");
    expect(delaysLayer.minzoom).toBe(DELAY_BADGE_MIN_ZOOM);
    expect(delaysLayer.layout?.["text-variable-anchor"]).toEqual([
      "left",
      "right",
      "top",
      "bottom",
    ]);
    expect(JSON.stringify(delaysLayer.layout?.["symbol-sort-key"])).toContain("delaySortKey");

    const ringsLayer = layer(style, "bart-train-delay-rings");
    if (ringsLayer.type !== "symbol") throw new Error("rings");
    expect(ringsLayer.maxzoom).toBeUndefined();
    expect(ringsLayer.paint?.["icon-opacity"]).toBeDefined();

    const chipsLayer = layer(style, "bart-disruption-chips");
    if (chipsLayer.type !== "symbol") throw new Error("chips");
    expect(JSON.stringify(chipsLayer.layout?.["symbol-sort-key"])).toContain("sortKey");

    expect(parseCalloutImageId(calloutImageId("#161A20", "#38414E", "top-left"))).toEqual({
      fill: "#161A20",
      stroke: "#38414E",
      corner: "top-left",
    });
    expect(parseCalloutImageId("callout:#161A20:#38414E:invalid")).toBeNull();
    expect(parseDelayRingImageId(delayRingImageId("#A88BFF", 2))).toEqual({
      color: "#A88BFF",
      tier: 2,
    });
    expect(parseDelayRingImageId("delay-ring:#A88BFF:9")).toBeNull();

    const base = {
      routeId: "yellow",
      lineId: "yellow",
      headsign: "Antioch",
      directionId: 0 as const,
      lat: 37.8,
      lng: -122.27,
      bearingDeg: 45,
      status: "IN_TRANSIT" as const,
      previousStationId: "12TH",
      nextStationId: "19TH",
      nextPlatformStopId: "19TH_1",
      nextPlatformCode: "1",
      progress: 0.5,
      etaNextSec: 60,
      approximate: true as const,
      cars: 8,
      upcomingStops: [],
    };
    const data = buildTrainsGeoJson("dark", {
      ...state,
      trains: [
        { ...base, tripId: "t1", delaySec: 240, realtime: true },
        { ...base, tripId: "t2", delaySec: 420, realtime: true },
        { ...base, tripId: "t3", delaySec: 720, realtime: true },
        { ...base, tripId: "ok", delaySec: 60, realtime: true },
      ],
    });
    const tiers = Object.fromEntries(
      data.features.map((f) => [
        f.properties.tripId,
        parseDelayRingImageId((f.properties as { delayRing?: string }).delayRing ?? "")?.tier,
      ]),
    );
    expect(tiers).toEqual({ t1: 1, t2: 2, t3: 3, ok: undefined });

    const sortKeys = Object.fromEntries(
      data.features.map((f) => [
        f.properties.tripId,
        (f.properties as { delaySortKey?: number }).delaySortKey,
      ]),
    );
    expect(sortKeys).toEqual({ t1: -240, t2: -420, t3: -720, ok: undefined });
    expect(sortKeys.t3!).toBeLessThan(sortKeys.t2!);
    expect(sortKeys.t2!).toBeLessThan(sortKeys.t1!);
  });

  it("badges held trains with Held (+Nm), critical tier-3 ring, and top sort priority", () => {
    const base = {
      routeId: "yellow",
      lineId: "yellow",
      headsign: "Antioch",
      directionId: 0 as const,
      lat: 37.8,
      lng: -122.27,
      bearingDeg: 45,
      status: "IN_TRANSIT" as const,
      previousStationId: "12TH",
      nextStationId: "19TH",
      nextPlatformStopId: "19TH_1",
      nextPlatformCode: "1",
      progress: 0.5,
      etaNextSec: 60,
      approximate: true as const,
      cars: 8,
      upcomingStops: [],
    };
    const data = buildTrainsGeoJson("dark", {
      ...state,
      trains: [
        { ...base, tripId: "held", delaySec: 120, heldSec: 300, realtime: true },
        { ...base, tripId: "late", delaySec: 720, realtime: true },
      ],
    });
    const heldFeat = data.features.find((f) => f.properties.tripId === "held")!;
    const lateFeat = data.features.find((f) => f.properties.tripId === "late")!;
    expect(heldFeat.properties).toMatchObject({
      delay: "Held (+5m)",
      held: true,
      delayRing: delayRingImageId(DARK_TOKENS.signalCritical, 3),
    });
    expect((heldFeat.properties as { delaySortKey: number }).delaySortKey).toBeLessThan(
      (lateFeat.properties as { delaySortKey: number }).delaySortKey,
    );

    const style = buildMapStyle("dark", origin, state);
    const delaysLayer = layer(style, "bart-train-delays");
    if (delaysLayer.type !== "symbol") throw new Error("delays");
    expect(JSON.stringify(delaysLayer.layout?.["icon-image"])).toContain(
      DARK_TOKENS.signalCritical,
    );
    expect(JSON.stringify(delaysLayer.paint?.["text-color"])).toContain(DARK_TOKENS.signalCritical);
  });

  it("derives physical station/train placement, target-only arrows, missing-train fallback, early arrivals, and line-filter bypass", () => {
    const makeTrain = (tripId: string, lineId = "blue"): TrackedTrain => ({
      tripId,
      routeId: lineId,
      lineId,
      headsign: "Daly City",
      directionId: 0,
      lat: 37.7,
      lng: -122.1,
      bearingDeg: 270,
      status: "IN_TRANSIT",
      previousStationId: "DUBL",
      nextStationId: "WDUB",
      nextPlatformStopId: "WDUB_2",
      nextPlatformCode: "2",
      progress: 0.4,
      delaySec: 0,
      etaNextSec: 90,
      realtime: true,
      approximate: true,
      cars: 6,
      upcomingStops: [],
    });

    const mapTrains: TrackedTrain[] = [
      makeTrain("trip-self-dep", "blue"),
      makeTrain("trip-early", "blue"),
      makeTrain("trip-wait", "green"),
      makeTrain("trip-transfer-leg1", "red"),
      makeTrain("trip-friend-shared", "yellow"),
      makeTrain("trip-missed", "orange"),
    ];

    const makeLeg = (
      tripId: string,
      originStationId: SyncSession["riders"][number]["origin"],
      destinationStationId: SyncSession["riders"][number]["origin"],
    ) => ({
      tripId,
      routeId: "blue",
      lineId: "blue",
      headsign: "Test",
      directionId: 0 as const,
      originStationId,
      originPlatformStopId: `${originStationId}_1`,
      originPlatformCode: "1",
      originStopIndex: 0,
      destinationStationId,
      destinationPlatformStopId: `${destinationStationId}_1`,
      destinationPlatformCode: "1",
      destinationStopIndex: 4,
      departureSec: 36_000,
      arrivalSec: 37_200,
      scheduledDepartureSec: 36_000,
      scheduledArrivalSec: 37_200,
      departureDelaySec: 0,
      arrivalDelaySec: 0,
      stopCount: 5,
      delaySec: 0,
      realtime: true,
    });

    const syncSession: SyncSession = {
      code: "AB12CD",
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
      expiresAtMs: 15_000_000,
      hostRiderId: "rider-1",
      isLocked: false,
      revision: 3,
      destination: "EMBR",
      padding: { minMinutes: 5, maxMinutes: 8 },
      status: "SYNC_OK",
      lastSnapshotVersion: 1,
      lastBreakReasons: [],
      itinerary: {
        kind: "nexus-meet",
        serviceDate: "20261204",
        meetStationId: "MCAR",
        meetTimeSec: 37_200,
        sharedTripId: null,
        sharedLineId: null,
        destination: "EMBR",
        withinPadding: true,
        arrivalSpreadSec: 0,
        totalWaitSec: 0,
        scoreSec: 100,
        request: {
          riders: [],
          padding: { minMinutes: 5, maxMinutes: 8 },
          serviceDate: "20261204",
          timeSec: 35_400,
          maxTransfersPerRider: 1,
          searchWindowSec: 3600,
          fareCategory: "clipper",
          allowRelaxedPadding: true,
          includeBus: false,
        },
        riders: [
          {
            riderId: "rider-1",
            origin: "DUBL",
            departureSec: 36_000,
            arrivalAtMeetSec: 37_200,
            finalArrivalSec: 37_800,
            meetWaitSec: 0,
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: null,
            legs: [makeLeg("trip-self-dep", "DUBL", "MCAR"), makeLeg("trip-transfer-leg1", "MCAR", "EMBR")],
            transfers: [],
            instructions: [],
          },
          {
            riderId: "rider-2",
            origin: "WDUB",
            departureSec: 36_120,
            arrivalAtMeetSec: 37_200,
            finalArrivalSec: 37_800,
            meetWaitSec: 0,
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: null,
            legs: [makeLeg("trip-early", "WDUB", "MCAR")],
            transfers: [],
            instructions: [],
          },
          {
            riderId: "rider-3",
            origin: "FRMT",
            departureSec: 36_300,
            arrivalAtMeetSec: 37_200,
            finalArrivalSec: 37_800,
            meetWaitSec: 0,
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: null,
            legs: [makeLeg("trip-wait", "FRMT", "MCAR")],
            transfers: [],
            instructions: [],
          },
          {
            riderId: "rider-4",
            origin: "RICH",
            departureSec: 36_000,
            arrivalAtMeetSec: 37_200,
            finalArrivalSec: 37_800,
            meetWaitSec: 0,
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: null,
            legs: [makeLeg("trip-missing-not-spawned", "RICH", "MCAR")],
            transfers: [],
            instructions: [],
          },
          {
            riderId: "rider-5",
            origin: "19TH",
            departureSec: 36_400,
            arrivalAtMeetSec: 37_200,
            finalArrivalSec: 37_800,
            meetWaitSec: 0,
            approachLegs: [],
            approachTransfers: [],
            sharedLeg: null,
            legs: [makeLeg("trip-missed", "19TH", "EMBR")],
            transfers: [],
            instructions: [],
          },
        ],
      },
      riders: [
        // 1. Self physically aboard leg0 (departed) with leg1 upcoming transfer target also highlighted
        {
          id: "rider-1",
          label: "Edward",
          origin: "DUBL",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "trip-self-dep",
          departedLegTripId: "trip-self-dep",
        },
        // 2. Early BOARDED pre-Leaving -> stays pinned to WDUB station while trip-early is highlighted with NO pill
        {
          id: "rider-2",
          label: "John",
          origin: "WDUB",
          joinedAtMs: 1_100,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "trip-early",
          departedLegTripId: null,
        },
        // 3. WAITING at FRMT -> pinned to FRMT while trip-wait highlighted with NO pill
        {
          id: "rider-3",
          label: "Maya",
          origin: "FRMT",
          joinedAtMs: 1_200,
          activeLegIndex: 0,
          progress: "WAITING",
        },
        // 4. Departed train NOT in mapTrains -> fallback pin stays at RICH (never vanishes)
        {
          id: "rider-4",
          label: "Zoe",
          origin: "RICH",
          joinedAtMs: 1_250,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "trip-missing-not-spawned",
          departedLegTripId: "trip-missing-not-spawned",
        },
        // 5. ASSUMED_MISSED -> stays pinned to 19TH and does NOT highlight trip-missed
        {
          id: "rider-5",
          label: "Ben",
          origin: "19TH",
          joinedAtMs: 1_300,
          activeLegIndex: 0,
          progress: "ASSUMED_MISSED",
        },
        // 6. ARRIVED early while others still riding -> pinned to EMBR
        {
          id: "rider-6",
          label: "Sam",
          origin: "MONT",
          joinedAtMs: 1_350,
          progress: "ARRIVED",
        },
      ],
    };

    const highlight = deriveMapSyncHighlight(syncSession, "rider-1", mapTrains)!;
    expect(highlight).not.toBeNull();

    expect(highlight.trains).toEqual([
      {
        tripId: "trip-self-dep",
        role: "self",
        label: "You",
        occupiedRiderIds: ["rider-1"],
        waitingRiderIds: [],
      },
      {
        tripId: "trip-transfer-leg1",
        role: "self",
        occupiedRiderIds: [],
        waitingRiderIds: ["rider-1"],
      },
      {
        tripId: "trip-early",
        role: "friend",
        occupiedRiderIds: [],
        waitingRiderIds: ["rider-2"],
      },
      {
        tripId: "trip-wait",
        role: "friend",
        occupiedRiderIds: [],
        waitingRiderIds: ["rider-3"],
      },
    ]);
    // Missed train & unspawned train must NOT be in highlight.trains
    expect(highlight.trains.map((t) => t.tripId)).not.toContain("trip-missed");
    expect(highlight.trains.map((t) => t.tripId)).not.toContain("trip-missing-not-spawned");

    expect(highlight.stations).toEqual([
      { stationId: "WDUB", role: "friend", label: "John", riderIds: ["rider-2"] },
      { stationId: "FRMT", role: "friend", label: "Maya", riderIds: ["rider-3"] },
      { stationId: "RICH", role: "friend", label: "Zoe", riderIds: ["rider-4"] },
      { stationId: "19TH", role: "friend", label: "Ben", riderIds: ["rider-5"] },
      { stationId: "EMBR", role: "friend", label: "Sam", riderIds: ["rider-6"] },
    ]);

    // GeoJSON gives occupied train a pill, approaching target train colored arrow with NO pill
    const trainsGeo = buildTrainsGeoJson("dark", {
      ...state,
      syncHighlight: highlight,
      trains: mapTrains,
    });
    const selfFeature = trainsGeo.features.find((f) => f.properties.tripId === "trip-self-dep")!;
    const earlyTargetFeature = trainsGeo.features.find((f) => f.properties.tripId === "trip-early")!;
    expect(selfFeature.properties.top).toBe(true);
    expect(selfFeature.properties.syncLabel).toBe("You");
    expect(selfFeature.properties.icon).toBe(
      `train:${SYNC_HIGHLIGHT_COLORS.dark.self}:${DARK_TOKENS.bg}`,
    );
    expect(earlyTargetFeature.properties.top).toBe(true);
    expect((earlyTargetFeature.properties as { syncLabel?: string }).syncLabel).toBeUndefined();
    expect(earlyTargetFeature.properties.icon).toBe(
      `train:${SYNC_HIGHLIGHT_COLORS.dark.friend}:${DARK_TOKENS.bg}`,
    );

    // Line filter bypass keeps Sync trains visible when filtering to another line (e.g., "orange")
    const filteredTrains = buildTrainsGeoJson("dark", {
      ...state,
      activeLineIds: ["orange"],
      syncHighlight: highlight,
      trains: mapTrains,
    });
    const shownIds = filteredTrains.features.map((f) => f.properties.tripId);
    expect(shownIds).toContain("trip-self-dep");
    expect(shownIds).toContain("trip-early");
    expect(shownIds).toContain("trip-wait");
    expect(shownIds).toContain("trip-transfer-leg1");
    expect(shownIds).not.toContain("trip-friend-shared");
    expect(visibleTrains(mapTrains, ["orange"], ["trip-early"]).map((t) => t.tripId)).toContain(
      "trip-early",
    );

    // Same-train conflict rule + COMPLETED clearing
    const sharedTrainSession: SyncSession = {
      ...syncSession,
      riders: [
        {
          id: "rider-1",
          label: "Edward",
          origin: "WDUB",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "BOARDING_PROMPT",
        },
        {
          id: "rider-2",
          label: "John",
          origin: "DUBL",
          joinedAtMs: 1_000,
          activeLegIndex: 0,
          progress: "BOARDED",
          boardedTripId: "trip-friend-shared",
          departedLegTripId: "trip-friend-shared",
        },
      ],
      itinerary: {
        ...syncSession.itinerary!,
        riders: [
          {
            ...syncSession.itinerary!.riders[0]!,
            riderId: "rider-1",
            origin: "WDUB",
            legs: [makeLeg("trip-friend-shared", "WDUB", "MCAR")],
          },
          {
            ...syncSession.itinerary!.riders[1]!,
            riderId: "rider-2",
            origin: "DUBL",
            legs: [makeLeg("trip-friend-shared", "DUBL", "MCAR")],
          },
        ],
      },
    };
    const sharedBeforeSelfBoards = deriveMapSyncHighlight(
      sharedTrainSession,
      "rider-1",
      mapTrains,
    )!;
    expect(sharedBeforeSelfBoards.trains).toEqual([
      {
        tripId: "trip-friend-shared",
        role: "friend",
        label: "John",
        occupiedRiderIds: ["rider-2"],
        waitingRiderIds: ["rider-1"],
      },
    ]);
    expect(sharedBeforeSelfBoards.stations).toEqual([
      { stationId: "WDUB", role: "self", label: "You", riderIds: ["rider-1"] },
    ]);

    expect(
      deriveMapSyncHighlight({ ...syncSession, status: "COMPLETED" }, "rider-1", mapTrains),
    ).toBeNull();

    const styled = buildMapStyle("dark", "http://localhost:3000", {
      ...state,
      syncHighlight: highlight,
      trains: mapTrains,
    });
    const layerIds = styled.layers.map((l) => l.id);
    expect(layerIds).toContain("bart-sync-stations-ring");
    expect(layerIds).toContain("bart-sync-station-labels");
    expect(layerIds).toContain("bart-sync-train-labels");
    expect(layerIds.slice(-2)).toEqual(TRAIN_LAYERS);
  });
});

describe("resolveMapTrains", () => {
  const baseTrain: TrackedTrain = {
    tripId: "trip-1",
    routeId: "orange",
    lineId: "orange",
    headsign: "Richmond",
    directionId: 0,
    lat: 37.68,
    lng: -122.1,
    bearingDeg: 317,
    status: "IN_TRANSIT",
    previousStationId: "HAYW",
    nextStationId: "BAYF",
    nextPlatformStopId: "BAYF_2",
    nextPlatformCode: "2",
    progress: 0.4,
    delaySec: 60,
    etaNextSec: 180,
    realtime: true,
    approximate: true,
    upcomingStops: [],
  };

  it("keeps allTrains position on plain click (!liveSocket) so deselecting never rewinds the train", () => {
    const detailed = { ...baseTrain, lat: 37.685, lng: -122.108, progress: 0.65 };
    expect(resolveMapTrains([baseTrain], detailed, false)).toEqual([baseTrain]);
  });

  it("overrides with detailedTrain when liveSocket is active (Follow / Stop Alarm)", () => {
    const detailed = { ...baseTrain, lat: 37.685, lng: -122.108, progress: 0.65 };
    expect(resolveMapTrains([baseTrain], detailed, true)).toEqual([detailed]);
  });

  it("appends detailedTrain when missing from allTrains", () => {
    const other = { ...baseTrain, tripId: "trip-2" };
    expect(resolveMapTrains([baseTrain], other, false)).toEqual([baseTrain, other]);
    expect(resolveMapTrains([baseTrain], null, false)).toEqual([baseTrain]);
  });
});

describe("buildTrainsGeoJson overlapping train fan-out", () => {
  const trainA: TrackedTrain = {
    tripId: "trip-a",
    routeId: "R",
    lineId: "RED",
    directionId: 0,
    headsign: "Richmond",
    lat: 37.616,
    lng: -122.392,
    bearingDeg: 90,
    status: "IN_TRANSIT",
    previousStationId: "SBRN",
    nextStationId: "SFIA",
    nextPlatformStopId: "SFIA_1",
    nextPlatformCode: "1",
    progress: 0.9,
    delaySec: 0,
    etaNextSec: 60,
    realtime: true,
    approximate: true,
    upcomingStops: [],
  };

  it("offsets and angles the second train when two same-direction trains overlap", () => {
    const trainB: TrackedTrain = {
      ...trainA,
      tripId: "trip-b",
      lineId: "YELLOW",
      headsign: "Antioch",
    };
    const fc = buildTrainsGeoJson("dark", {
      trains: [trainA, trainB],
      activeLineIds: [],
      selectedTripId: null,
      followedTripId: null,
    });
    expect(fc.features).toHaveLength(2);
    const [fA, fB] = fc.features;
    expect(fA!.properties.bearing).toBe(90);
    expect(fB!.properties.bearing).not.toBe(90);
    expect(fB!.properties.iconOffset).not.toEqual(fA!.properties.iconOffset);
  });

  it("does not fan out opposite-direction trains or trains at different locations", () => {
    const opposite: TrackedTrain = {
      ...trainA,
      tripId: "trip-opp",
      bearingDeg: 270,
    };
    const farAway: TrackedTrain = {
      ...trainA,
      tripId: "trip-far",
      lat: 37.78,
      lng: -122.41,
    };
    const fc = buildTrainsGeoJson("dark", {
      trains: [trainA, opposite, farAway],
      activeLineIds: [],
      selectedTripId: null,
      followedTripId: null,
    });
    expect(fc.features.map((f) => f.properties.bearing)).toEqual([90, 270, 90]);
  });

  it("keeps the highlight ring on followedTripId even when another train or nothing is selected", () => {
    const trainB: TrackedTrain = {
      ...trainA,
      tripId: "trip-b",
      lineId: "YELLOW",
      headsign: "Antioch",
    };
    const fcUnselected = buildTrainsGeoJson("dark", {
      trains: [trainA, trainB],
      activeLineIds: [],
      selectedTripId: null,
      followedTripId: "trip-a",
    });
    const fAUnselected = fcUnselected.features.find((f) => f.properties.tripId === "trip-a");
    const fBUnselected = fcUnselected.features.find((f) => f.properties.tripId === "trip-b");
    expect(fAUnselected?.properties.top).toBe(true);
    expect(parseTrainIconId(fAUnselected!.properties.icon)?.selectRing).not.toBeNull();
    expect(parseTrainIconId(fBUnselected!.properties.icon)?.selectRing).toBeNull();

    const fcOtherSelected = buildTrainsGeoJson("dark", {
      trains: [trainA, trainB],
      activeLineIds: [],
      selectedTripId: "trip-b",
      followedTripId: "trip-a",
    });
    const fAOth = fcOtherSelected.features.find((f) => f.properties.tripId === "trip-a");
    const fBOth = fcOtherSelected.features.find((f) => f.properties.tripId === "trip-b");
    expect(fAOth?.properties.top).toBe(true);
    expect(parseTrainIconId(fAOth!.properties.icon)?.selectRing).not.toBeNull();
    expect(parseTrainIconId(fBOth!.properties.icon)?.selectRing).not.toBeNull();
  });
});

describe("T-33 buildSelectedCorridorGeoJson & buildMapStyle corridor isolation", () => {
  const sampleYellow: TrackedTrain = {
    tripId: "trip-corridor-1",
    routeId: "1",
    lineId: "yellow",
    headsign: "Antioch",
    directionId: 0,
    lat: 37.8045,
    lng: -122.271,
    bearingDeg: 18,
    status: "IN_TRANSIT",
    previousStationId: "12TH",
    nextStationId: "19TH",
    nextPlatformStopId: "19TH_1",
    nextPlatformCode: "1",
    progress: 0.4,
    delaySec: 0,
    etaNextSec: 60,
    realtime: true,
    approximate: true,
    upcomingStops: [
      {
        stationId: "19TH",
        arrivalSec: 36_060,
        scheduledArrivalSec: 36_060,
        delaySec: 0,
        platformCode: "1",
        skipped: false,
      },
      {
        stationId: "MCAR",
        arrivalSec: 36_180,
        scheduledArrivalSec: 36_180,
        delaySec: 0,
        platformCode: "1",
        skipped: false,
      },
      {
        stationId: "ROCK",
        arrivalSec: 36_360,
        scheduledArrivalSec: 36_360,
        delaySec: 0,
        platformCode: "1",
        skipped: false,
      },
      {
        stationId: "ORIN",
        arrivalSec: 36_600,
        scheduledArrivalSec: 36_600,
        delaySec: 0,
        platformCode: "1",
        skipped: true,
      },
    ],
  };

  it("clips the selected train's remaining corridor from current position through final non-skipped stop", () => {
    expect(buildSelectedCorridorGeoJson(null).features).toHaveLength(0);

    const fc = buildSelectedCorridorGeoJson(sampleYellow);
    expect(fc.features.length).toBeGreaterThan(0);
    for (const f of fc.features) {
      expect(f.geometry.type).toBe("LineString");
      expect(f.properties.id).toBe("yellow");
      expect(typeof f.properties.offset).toBe("number");
    }
    const allCoords = fc.features.flatMap((f) => f.geometry.coordinates);
    // Should span roughly 12TH..ROCK (~37.80..37.85), NOT all the way to SFO (~37.61) or Antioch (~-121.78)
    expect(Math.min(...allCoords.map((c) => c[1]))).toBeGreaterThan(37.79);
    expect(Math.max(...allCoords.map((c) => c[1]))).toBeLessThan(37.88);
  });

  it("adds bart-selected-corridor, dims unrelated lines subtly, and preserves Sync highlight visibility", () => {
    const redSyncTrain: TrackedTrain = {
      ...sampleYellow,
      tripId: "trip-sync-red",
      lineId: "red",
      headsign: "Richmond",
      lat: 37.83,
      lng: -122.29,
      upcomingStops: [],
    };
    const style = buildMapStyle("dark", "http://localhost:3000", {
      trains: [sampleYellow, redSyncTrain],
      activeLineIds: [],
      selectedTripId: sampleYellow.tripId,
      selectedTrain: sampleYellow,
      followedTripId: null,
      syncHighlight: {
        trains: [
          {
            tripId: redSyncTrain.tripId,
            role: "friend",
            label: "Alex",
            occupiedRiderIds: ["r-2"],
            waitingRiderIds: [],
          },
        ],
        stations: [
          {
            stationId: "EMBR",
            role: "self",
            label: "You",
            riderIds: ["r-1"],
          },
        ],
      },
    });

    const ids = style.layers.map((l) => l.id);
    const linesIdx = ids.indexOf("bart-lines");
    const corridorIdx = ids.indexOf("bart-selected-corridor");
    const stationsIdx = ids.indexOf("bart-stations");
    expect(linesIdx).toBeGreaterThan(-1);
    expect(corridorIdx).toBeGreaterThan(linesIdx);
    expect(stationsIdx).toBeGreaterThan(corridorIdx);
    expect(ids.slice(-2)).toEqual(TRAIN_LAYERS);

    // Sync highlight layers remain present
    expect(ids).toContain("bart-sync-stations-ring");
    expect(ids).toContain("bart-sync-station-labels");
    expect(ids).toContain("bart-sync-train-labels");

    const linesLayer = style.layers.find((l) => l.id === "bart-lines");
    expect(linesLayer?.type).toBe("line");
    const opacityExpr = linesLayer?.type === "line" ? linesLayer.paint?.["line-opacity"] : undefined;
    expect(Array.isArray(opacityExpr)).toBe(true);
    expect(JSON.stringify(opacityExpr)).toContain('["==",["get","id"],"yellow"],0.42');
    expect(JSON.stringify(opacityExpr)).toContain('"red"');
    expect(JSON.stringify(opacityExpr)).toContain("0.85");
    expect(JSON.stringify(opacityExpr)).toContain("0.24");

    // Unselected state omits bart-selected-corridor and keeps bart-lines opacity = 1
    const baseStyle = buildMapStyle("dark", "http://localhost:3000", state);
    expect(baseStyle.layers.map((l) => l.id)).not.toContain("bart-selected-corridor");
    const baseLines = baseStyle.layers.find((l) => l.id === "bart-lines");
    expect(baseLines?.type === "line" ? baseLines.paint?.["line-opacity"] : undefined).toBe(1);
    expect(baseStyle.layers.map((l) => l.id)).not.toContain("bart-corridor-etas");
  });

  it("projects non-overlapping corridor ETA labels for remaining non-skipped stops and omits when unselected", () => {
    expect(buildCorridorEtaGeoJson(null).features).toHaveLength(0);

    const trainWithEtas: TrackedTrain = {
      ...sampleYellow,
      nextStationId: "MCAR",
      upcomingStops: [
        {
          stationId: "19TH",
          arrivalSec: 36_060,
          scheduledArrivalSec: 36_060,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "MCAR",
          arrivalSec: 36_180,
          scheduledArrivalSec: 36_060,
          delaySec: 120,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "ROCK",
          arrivalSec: 36_360,
          scheduledArrivalSec: 36_360,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "ORIN",
          arrivalSec: 86_700, // post-midnight >= 86400 (12:05 am)
          scheduledArrivalSec: 86_700,
          delaySec: 0,
          platformCode: "1",
          skipped: false,
        },
        {
          stationId: "LAFY",
          arrivalSec: 87_000,
          scheduledArrivalSec: 87_000,
          delaySec: 0,
          platformCode: "1",
          skipped: true,
        },
      ],
    };

    const etaFc = buildCorridorEtaGeoJson(trainWithEtas);
    // Passed 19TH sliced off; skipped LAFY omitted => MCAR, ROCK, ORIN
    expect(etaFc.features.map((f) => f.properties.stationId)).toEqual(["MCAR", "ROCK", "ORIN"]);
    expect(etaFc.features.map((f) => f.properties.label)).toEqual([
      "10:03 am +2m",
      "10:06 am",
      "12:05 am",
    ]);
    expect(etaFc.features[0]?.properties.delayed).toBe(true);
    expect(etaFc.features[1]?.properties.delayed).toBe(false);

    const estFc = buildCorridorEtaGeoJson(trainWithEtas, { estimated: true });
    expect(estFc.features[1]?.properties.label).toBe("~10:06 am");

    const style = buildMapStyle("dark", "http://localhost:3000", {
      trains: [trainWithEtas],
      activeLineIds: [],
      selectedTripId: trainWithEtas.tripId,
      selectedTrain: trainWithEtas,
      followedTripId: null,
    });
    const ids = style.layers.map((l) => l.id);
    const etaIdx = ids.indexOf("bart-corridor-etas");
    const stationLabelIdx = ids.indexOf("bart-station-labels");
    expect(etaIdx).toBeGreaterThan(-1);
    expect(etaIdx).toBeLessThan(stationLabelIdx);
    expect(ids.slice(-2)).toEqual(TRAIN_LAYERS);

    const etaLayer = style.layers[etaIdx];
    if (!etaLayer || etaLayer.type !== "symbol") throw new Error("expected symbol layer");
    expect(etaLayer.layout?.["text-allow-overlap"]).toBe(false);
    expect(etaLayer.layout?.["icon-allow-overlap"]).toBe(false);
  });
});

function makeActiveTripFixture(overrides: Partial<ActiveTripSession> = {}): ActiveTripSession {
  const leg0 = {
    lineId: "yellow",
    routeId: "R-Y",
    tripId: "TRIP-LEG-0",
    headsign: "Antioch",
    directionId: 0 as const,
    originStationId: "EMBR",
    originPlatformStopId: "EMBR_2",
    originPlatformCode: "2",
    originStopIndex: 0,
    destinationStationId: "MCAR",
    destinationPlatformStopId: "MCAR_1",
    destinationPlatformCode: "1",
    destinationStopIndex: 4,
    scheduledDepartureSec: 36_000,
    departureSec: 36_000,
    scheduledArrivalSec: 36_900,
    arrivalSec: 36_900,
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    stopCount: 4,
    realtime: true,
  };
  const leg1 = {
    lineId: "orange",
    routeId: "R-O",
    tripId: "TRIP-LEG-1",
    headsign: "Richmond",
    directionId: 0 as const,
    originStationId: "MCAR",
    originPlatformStopId: "MCAR_3",
    originPlatformCode: "3",
    originStopIndex: 0,
    destinationStationId: "DBRK",
    destinationPlatformStopId: "DBRK_1",
    destinationPlatformCode: "1",
    destinationStopIndex: 2,
    scheduledDepartureSec: 37_200,
    departureSec: 37_200,
    scheduledArrivalSec: 37_680,
    arrivalSec: 37_680,
    departureDelaySec: 0,
    arrivalDelaySec: 0,
    stopCount: 2,
    realtime: true,
  };
  return {
    id: "trip-1",
    version: 1,
    serviceDate: "20261206",
    startedAtMs: 1_796_580_000_000,
    originStationId: "EMBR",
    destinationStationId: "DBRK",
    fareCategory: "clipper",
    itinerary: {
      origin: "EMBR",
      destination: "DBRK",
      serviceDate: "20261206",
      departureSec: 36_000,
      arrivalSec: 37_680,
      durationSec: 1_680,
      transferCount: 1,
      fareCents: 445,
      fareCategory: "clipper",
      legs: [leg0, leg1],
      transfers: [
        {
          stationId: "MCAR",
          fromPlatformStopId: "MCAR_1",
          fromPlatformCode: "1",
          toPlatformStopId: "MCAR_3",
          toPlatformCode: "3",
          fromRouteId: "R-Y",
          toRouteId: "R-O",
          minTransferSec: 60,
          waitSec: 300,
          marginSec: 240,
          isTimedTransfer: true,
          isCrossPlatform: true,
        },
      ],
    },
    planStatus: "ON_TRACK",
    autoAlarmEnabled: true,
    progress: "WAITING",
    activeLegIndex: 0,
    boardedTripId: null,
    departedLegTripId: null,
    previousBoardedTripId: null,
    progressUpdatedAtMs: 1_796_580_000_000,
    assumedMissedAtMs: null,
    assumedMissedTripId: null,
    undoDeadlineMs: null,
    quietArrivalSuppressedUntilMs: null,
    skippedTripId: null,
    skippedOriginStationId: null,
    skippedDepartureSec: null,
    missedStopRecovery: null,
    liveTrainStatus: null,
    completedLegs: [],
    ...overrides,
  };
}

describe("deriveMapActiveTripHighlight (ACTIVE-TRIP §3)", () => {
  const liveTrains = [{ tripId: "TRIP-LEG-0" }, { tripId: "TRIP-LEG-1" }];

  it("returns null for null or COMPLETED sessions", () => {
    expect(deriveMapActiveTripHighlight(null, liveTrains)).toBeNull();
    expect(
      deriveMapActiveTripHighlight(makeActiveTripFixture({ planStatus: "COMPLETED" }), liveTrains),
    ).toBeNull();
  });

  it("pins You at leg.originStationId and highlights active + downstream transfer trains without text chips while unboarded or pre-Leaving", () => {
    for (const progress of ["WAITING", "BOARDING_PROMPT", "ASSUMED_MISSED", "MISSED"] as const) {
      const h = deriveMapActiveTripHighlight(makeActiveTripFixture({ progress }), liveTrains);
      expect(h?.stations).toEqual([
        { stationId: "EMBR", role: "self", label: "You", riderIds: ["self"] },
      ]);
      expect(h?.trains).toEqual([
        { tripId: "TRIP-LEG-0", role: "self", occupiedRiderIds: [], waitingRiderIds: ["self"] },
        { tripId: "TRIP-LEG-1", role: "self", occupiedRiderIds: [], waitingRiderIds: ["self"] },
      ]);
      expect(h?.trains.every((t) => t.label === undefined)).toBe(true);
    }

    // BOARDED / ARRIVAL_PROMPT before departedLegTripId latches stays pinned at origin station
    for (const progress of ["BOARDED", "ARRIVAL_PROMPT"] as const) {
      const preLeaving = deriveMapActiveTripHighlight(
        makeActiveTripFixture({
          progress,
          boardedTripId: "TRIP-LEG-0",
          departedLegTripId: null,
        }),
        liveTrains,
      );
      expect(preLeaving?.stations).toEqual([
        { stationId: "EMBR", role: "self", label: "You", riderIds: ["self"] },
      ]);
      expect(preLeaving?.trains.map((t) => t.tripId)).toEqual(["TRIP-LEG-0", "TRIP-LEG-1"]);
      expect(preLeaving?.trains.every((t) => t.label === undefined)).toBe(true);
    }

    // Filters out trains not present in live trains[]
    const partial = deriveMapActiveTripHighlight(makeActiveTripFixture({ progress: "WAITING" }), [
      { tripId: "TRIP-LEG-1" },
    ]);
    expect(partial?.trains.map((t) => t.tripId)).toEqual(["TRIP-LEG-1"]);
  });

  it("rides the You pin on the boarded train after departedLegTripId latches, highlights transfer train without a chip, and bypasses line filter", () => {
    const boarded = makeActiveTripFixture({
      progress: "BOARDED",
      boardedTripId: "TRIP-LEG-0",
      departedLegTripId: "TRIP-LEG-0",
    });
    const h = deriveMapActiveTripHighlight(boarded, liveTrains);
    expect(h).toEqual({
      trains: [
        {
          tripId: "TRIP-LEG-0",
          role: "self",
          label: "You",
          occupiedRiderIds: ["self"],
          waitingRiderIds: [],
        },
        {
          tripId: "TRIP-LEG-1",
          role: "self",
          occupiedRiderIds: [],
          waitingRiderIds: ["self"],
        },
      ],
      stations: [],
    });

    const leg0Train: TrackedTrain = {
      tripId: "TRIP-LEG-0",
      routeId: "R-Y",
      lineId: "yellow",
      headsign: "Antioch",
      directionId: 0,
      lat: 37.804,
      lng: -122.295,
      bearingDeg: 45,
      status: "IN_TRANSIT",
      previousStationId: "EMBR",
      nextStationId: "WOAK",
      nextPlatformStopId: "WOAK_2",
      nextPlatformCode: "2",
      progress: 0.5,
      delaySec: 0,
      etaNextSec: 120,
      realtime: true,
      approximate: true,
      upcomingStops: [],
    };
    const leg1Train: TrackedTrain = {
      ...leg0Train,
      tripId: "TRIP-LEG-1",
      routeId: "R-O",
      lineId: "orange",
      headsign: "Richmond",
      lat: 37.828,
      lng: -122.267,
    };
    const otherBlueTrain: TrackedTrain = {
      ...leg0Train,
      tripId: "TRIP-BLUE",
      lineId: "blue",
      headsign: "Dublin/Pleasanton",
    };

    // Filtering to blue line keeps active yellow + transfer orange trains visible
    const shown = visibleTrains(
      [leg0Train, leg1Train, otherBlueTrain],
      ["blue"],
      h?.trains.map((t) => t.tripId),
    );
    expect(shown.map((t) => t.tripId)).toEqual(["TRIP-LEG-0", "TRIP-LEG-1", "TRIP-BLUE"]);

    const fc = buildTrainsGeoJson("dark", {
      trains: [leg0Train, leg1Train, otherBlueTrain],
      activeLineIds: ["blue"],
      selectedTripId: null,
      followedTripId: null,
      syncHighlight: h,
    });
    const f0 = fc.features.find((f) => f.properties.tripId === "TRIP-LEG-0");
    const f1 = fc.features.find((f) => f.properties.tripId === "TRIP-LEG-1");
    expect(f0?.properties.syncLabel).toBe("You");
    expect(f0?.properties.syncColor).toBe(SYNC_HIGHLIGHT_COLORS.dark.self);
    expect(f1?.properties.syncLabel).toBeUndefined();
    expect(f1?.properties.syncColor).toBe(SYNC_HIGHLIGHT_COLORS.dark.self);
  });

  it("keeps You on the overshot train during MISSED_STOP and falls back to overshoot station when train disappears", () => {
    const missedOnTrain = deriveMapActiveTripHighlight(
      makeActiveTripFixture({
        progress: "MISSED_STOP",
        boardedTripId: null,
        previousBoardedTripId: "TRIP-LEG-0",
        missedStopRecovery: {
          overshootStationId: "ROCK",
          targetStationId: "MCAR",
          returnLineId: "yellow",
          returnHeadsign: "SF Airport",
          returnPlatformCode: "1",
          departureSec: 37_320,
          arrivalSec: 37_500,
        },
      }),
      liveTrains,
    );
    expect(missedOnTrain?.stations).toEqual([]);
    expect(missedOnTrain?.trains[0]).toEqual({
      tripId: "TRIP-LEG-0",
      role: "self",
      label: "You",
      occupiedRiderIds: ["self"],
      waitingRiderIds: [],
    });

    const missedTrainGone = deriveMapActiveTripHighlight(
      makeActiveTripFixture({
        progress: "MISSED_STOP",
        boardedTripId: "TRIP-LEG-0",
        missedStopRecovery: {
          overshootStationId: "ROCK",
          targetStationId: "MCAR",
          returnLineId: "yellow",
          returnHeadsign: "SF Airport",
          returnPlatformCode: "1",
          departureSec: 37_320,
          arrivalSec: 37_500,
        },
      }),
      [{ tripId: "TRIP-LEG-1" }],
    );
    expect(missedTrainGone?.stations).toEqual([
      { stationId: "ROCK", role: "self", label: "You", riderIds: ["self"] },
    ]);
  });
});
