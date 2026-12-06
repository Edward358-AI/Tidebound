import { describe, expect, it } from "vitest";

import { matchDisruptionAlerts } from "./disruption-alerts";
import type { Disruption } from "./disruptions";
import { createSyntheticData } from "./test-fixtures";

// Sentences written for these tests in the style of BART's alerts, using the synthetic network.
const data = createSyntheticData();

function mark(partial: Partial<Disruption>): Disruption {
  return {
    id: "x",
    kind: "delayed",
    cause: "late-trains",
    lineId: "yellow",
    directionId: 1,
    stationIds: ["WOAK", "EMBR", "DALY"],
    alertIds: [],
    sinceMs: 0,
    ...partial,
  };
}

const alert = (id: string, description: string) => ({ id, header: "BART.gov Alert", description });

describe("matchDisruptionAlerts", () => {
  it("links a delay alert that names the line and direction", () => {
    const [d] = matchDisruptionAlerts(
      data,
      [mark({})],
      [
        alert(
          "a1",
          "There is a 10-minute delay on the Rockridge line in the Daly City direction due to an equipment problem.",
        ),
      ],
    );
    expect(d!.alertIds).toEqual(["a1"]);
  });

  it("never links a delay alert to a closure, or a closure alert to a delay", () => {
    const delay = alert("a1", "There is a 10-minute delay on the Yellow line.");
    const closure = alert(
      "a2",
      "No train service on the Yellow line between West Oakland and Daly City.",
    );
    const [shut] = matchDisruptionAlerts(
      data,
      [mark({ kind: "no-service", cause: "schedule" })],
      [delay],
    );
    expect(shut!.alertIds).toEqual([]);
    const [late] = matchDisruptionAlerts(data, [mark({})], [closure]);
    expect(late!.alertIds).toEqual([]);
  });

  it("links a systemwide delay to every delayed line", () => {
    const ds = matchDisruptionAlerts(
      data,
      [mark({ id: "y" }), mark({ id: "o", lineId: "orange", stationIds: ["RICH", "MCAR"] })],
      [alert("a1", "Major delays systemwide due to a power problem.")],
    );
    expect(ds.map((d) => d.alertIds)).toEqual([["a1"], ["a1"]]);
  });

  it("prefers the stretch that includes the stations an alert names", () => {
    const ds = matchDisruptionAlerts(
      data,
      [
        mark({ id: "north", stationIds: ["MCAR", "19TH"] }),
        mark({ id: "south", stationIds: ["EMBR", "DALY"] }),
      ],
      [
        alert(
          "a1",
          "10-minute delay on the Yellow line due to a medical emergency at Embarcadero.",
        ),
      ],
    );
    expect(ds.find((d) => d.id === "south")!.alertIds).toEqual(["a1"]);
    expect(ds.find((d) => d.id === "north")!.alertIds).toEqual([]);
  });

  it("links a closure alert that names two of its stations without naming a line", () => {
    const [d] = matchDisruptionAlerts(
      data,
      [mark({ kind: "no-service", cause: "schedule" })],
      [
        alert(
          "a1",
          "No train service between West Oakland and Daly City. A bus bridge is in place.",
        ),
      ],
    );
    expect(d!.alertIds).toEqual(["a1"]);
  });

  it("ignores alerts about other lines", () => {
    const [d] = matchDisruptionAlerts(
      data,
      [mark({})],
      [alert("a1", "There is a 15-minute delay on the Orange line in the Richmond direction.")],
    );
    expect(d!.alertIds).toEqual([]);
  });

  it("ignores elevator alerts and alerts for the opposite direction on the same line", () => {
    const [d] = matchDisruptionAlerts(
      data,
      [mark({ directionId: 1 })],
      [
        {
          id: "e1",
          header: "Elevator outage",
          description: "Yellow line delay at Embarcadero elevator.",
          source: "elevator",
        },
        alert("a2", "There is a 10-minute delay on the Yellow line toward Rockridge."),
      ],
    );
    expect(d!.alertIds).toEqual([]);
  });

  it("attaches mixed systemwide reduced-service + named-line closure alerts accurately", () => {
    const ds = matchDisruptionAlerts(
      data,
      [
        mark({
          id: "closed-orange",
          kind: "no-service",
          cause: "schedule",
          lineId: "orange",
          directionId: null,
          stationIds: ["RICH", "MCAR"],
        }),
        mark({
          id: "closed-blue",
          kind: "no-service",
          cause: "schedule",
          lineId: "blue",
          directionId: null,
          stationIds: ["DUBL", "BAYF", "DALY"],
        }),
        mark({
          id: "closed-yellow",
          kind: "no-service",
          cause: "schedule",
          lineId: "yellow",
          directionId: null,
          stationIds: ["ROCK", "EMBR", "DALY"],
        }),
        mark({
          id: "delayed-yellow",
          kind: "delayed",
          cause: "late-trains",
          lineId: "yellow",
          directionId: 0,
          stationIds: ["WOAK", "19TH", "MCAR"],
        }),
      ],
      [
        alert(
          "a1",
          "Service is reduced all day today systemwide for planned work in the Transbay Tube. Trains will run every 30 minutes and will share one track through the tube. The Orange and Blue lines will not run, requiring transfers for some riders.",
        ),
      ],
    );
    expect(ds.find((d) => d.id === "closed-orange")!.alertIds).toEqual(["a1"]);
    expect(ds.find((d) => d.id === "closed-blue")!.alertIds).toEqual(["a1"]);
    expect(ds.find((d) => d.id === "closed-yellow")!.alertIds).toEqual([]);
    expect(ds.find((d) => d.id === "delayed-yellow")!.alertIds).toEqual(["a1"]);
  });

  it("matches 'not running'/'won't run' as closures and 'sharing one track'/'reduced service' as delays", () => {
    const ds = matchDisruptionAlerts(
      data,
      [
        mark({
          id: "closed-orange",
          kind: "no-service",
          cause: "schedule",
          lineId: "orange",
          directionId: null,
          stationIds: ["RICH", "MCAR"],
        }),
        mark({
          id: "delayed-orange",
          kind: "delayed",
          cause: "late-trains",
          lineId: "orange",
          directionId: 0,
          stationIds: ["RICH", "MCAR"],
        }),
        mark({
          id: "closed-yellow",
          kind: "no-service",
          cause: "schedule",
          lineId: "yellow",
          directionId: null,
          stationIds: ["ROCK", "EMBR", "DALY"],
        }),
        mark({
          id: "delayed-yellow",
          kind: "delayed",
          cause: "late-trains",
          lineId: "yellow",
          directionId: 1,
          stationIds: ["WOAK", "EMBR", "DALY"],
        }),
      ],
      [
        alert("a-closed", "The Orange line is not running today."),
        alert("a-delayed", "Yellow line trains are sharing one track with reduced service."),
      ],
    );
    expect(ds.find((d) => d.id === "closed-orange")!.alertIds).toEqual(["a-closed"]);
    expect(ds.find((d) => d.id === "delayed-orange")!.alertIds).toEqual([]);
    expect(ds.find((d) => d.id === "closed-yellow")!.alertIds).toEqual([]);
    expect(ds.find((d) => d.id === "delayed-yellow")!.alertIds).toEqual(["a-delayed"]);
  });
});
