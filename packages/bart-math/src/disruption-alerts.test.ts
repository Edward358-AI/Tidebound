import { describe, expect, it } from "vitest";

import { matchDisruptionAlerts } from "./disruption-alerts";
import type { Disruption } from "./disruptions";
import { createSyntheticData, getRealBartStaticData } from "./test-fixtures";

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

  it("matches 'no Red Line service' without bleeding onto concurrent closures via detour sentences", () => {
    const realData = getRealBartStaticData();
    const ds = matchDisruptionAlerts(
      realData,
      [
        mark({
          id: "closed-red",
          kind: "no-service",
          cause: "schedule",
          lineId: "red",
          directionId: null,
          stationIds: ["RICH", "MCAR", "EMBR", "SFIA", "MLBR"],
        }),
        mark({
          id: "closed-green",
          kind: "no-service",
          cause: "schedule",
          lineId: "green",
          directionId: null,
          stationIds: ["BERY", "BAYF", "DALY"],
        }),
        mark({
          id: "closed-orange",
          kind: "no-service",
          cause: "schedule",
          lineId: "orange",
          directionId: null,
          stationIds: ["RICH", "MCAR", "BERY"],
        }),
        mark({
          id: "closed-yellow",
          kind: "no-service",
          cause: "schedule",
          lineId: "yellow",
          directionId: null,
          stationIds: ["ANTC", "MCAR", "EMBR", "SFIA"],
        }),
      ],
      [
        alert(
          "a1",
          "There is currently no Red Line service. For Millbrae take the shuttle train between SFO and Millbrae and transfer to/from the Yellow line (Antioch-SFO). Millbrae riders from Richmond take the Orange/Berryessa train and transfer at MacArthur to the Yellow/SFO train.",
        ),
      ],
    );

    expect(ds.find((d) => d.id === "closed-red")!.alertIds).toEqual(["a1"]);
    expect(ds.find((d) => d.id === "closed-green")!.alertIds).toEqual([]);
    expect(ds.find((d) => d.id === "closed-orange")!.alertIds).toEqual([]);
    expect(ds.find((d) => d.id === "closed-yellow")!.alertIds).toEqual([]);
  });

  it("matches 'no <Line> Line service', 'no BART service', and 'no rail service' as closures, while ignoring 'no elevator service'", () => {
    const realData = getRealBartStaticData();
    const ds = matchDisruptionAlerts(
      realData,
      [
        mark({
          id: "closed-green",
          kind: "no-service",
          cause: "schedule",
          lineId: "green",
          directionId: null,
          stationIds: ["BERY", "BAYF", "DALY"],
        }),
        mark({
          id: "closed-blue",
          kind: "no-service",
          cause: "schedule",
          lineId: "blue",
          directionId: null,
          stationIds: ["BAYF", "CAST", "WDUB", "DUBL"],
        }),
        mark({
          id: "closed-orange",
          kind: "no-service",
          cause: "schedule",
          lineId: "orange",
          directionId: null,
          stationIds: ["RICH", "MCAR", "BERY"],
        }),
      ],
      [
        alert("a-green", "There is currently no Green Line service today."),
        alert(
          "a-rail",
          "There is no rail service on the Blue line between Castro Valley and Dublin/Pleasanton.",
        ),
        alert("a-bart", "There is no BART service at Richmond or MacArthur."),
        alert("a-elev", "There is no elevator service on the Green Line at Bay Fair today."),
      ],
    );

    expect(ds.find((d) => d.id === "closed-green")!.alertIds).toEqual(["a-green"]);
    expect(ds.find((d) => d.id === "closed-blue")!.alertIds).toEqual(["a-rail"]);
    expect(ds.find((d) => d.id === "closed-orange")!.alertIds).toEqual(["a-bart"]);
  });

  it("falls back to full alert text when closure sentences name neither a line nor stations", () => {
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
          id: "closed-yellow",
          kind: "no-service",
          cause: "schedule",
          lineId: "yellow",
          directionId: null,
          stationIds: ["ROCK", "EMBR", "DALY"],
        }),
      ],
      [alert("a1", "Service is suspended until further notice. The Orange line is affected.")],
    );

    expect(ds.find((d) => d.id === "closed-orange")!.alertIds).toEqual(["a1"]);
    expect(ds.find((d) => d.id === "closed-yellow")!.alertIds).toEqual([]);
  });

  it("matches abbreviated station names (St., Int'l, slash variants) and bus-replacement / skip-stop closures", () => {
    const realData = getRealBartStaticData();
    const ds = matchDisruptionAlerts(
      realData,
      [
        mark({
          id: "delay-oakland",
          kind: "delayed",
          cause: "late-trains",
          lineId: "yellow",
          directionId: 1,
          stationIds: ["MCAR", "19TH", "12TH"],
        }),
        mark({
          id: "delay-sf-south",
          kind: "delayed",
          cause: "late-trains",
          lineId: "yellow",
          directionId: 1,
          stationIds: ["DALY", "COLM", "SSAN", "SBRN", "SFIA"],
        }),
        mark({
          id: "delay-powl",
          kind: "delayed",
          cause: "late-trains",
          lineId: "red",
          directionId: 1,
          stationIds: ["MONT", "POWL"],
        }),
        mark({
          id: "delay-16th",
          kind: "delayed",
          cause: "late-trains",
          lineId: "red",
          directionId: 1,
          stationIds: ["CIVC", "16TH"],
        }),
        mark({
          id: "closed-glen-daly",
          kind: "no-service",
          cause: "schedule",
          lineId: "yellow",
          directionId: null,
          stationIds: ["GLEN", "BALB", "DALY"],
        }),
        mark({
          id: "delay-glen-daly",
          kind: "delayed",
          cause: "late-trains",
          lineId: "yellow",
          directionId: 1,
          stationIds: ["GLEN", "BALB", "DALY"],
        }),
        mark({
          id: "closed-plza",
          kind: "no-service",
          cause: "schedule",
          lineId: "orange",
          directionId: null,
          stationIds: ["DELN", "PLZA", "NBRK"],
        }),
        mark({
          id: "delay-plza",
          kind: "delayed",
          cause: "late-trains",
          lineId: "orange",
          directionId: 0,
          stationIds: ["DELN", "PLZA", "NBRK"],
        }),
      ],
      [
        alert("a-19th", "10-minute delay on the Yellow line at 19th St. Oakland due to equipment."),
        alert("a-16th", "10-minute delay on the Red line at 16th St. Mission due to track work."),
        alert("a-powl", "Red line trains delayed at Powell St."),
        alert(
          "a-sfia",
          "10-minute delay on the Yellow line at San Francisco Int'l Airport due to police activity.",
        ),
        alert(
          "a-bus-replace",
          "Free buses will replace trains between Glen Park and Daly City stations due to track maintenance.",
        ),
        alert("a-skip-plza", "Trains are not stopping at El Cerrito Plaza due to police activity."),
      ],
    );

    expect(ds.find((d) => d.id === "delay-oakland")!.alertIds).toEqual(["a-19th"]);
    expect(ds.find((d) => d.id === "delay-sf-south")!.alertIds).toEqual(["a-sfia"]);
    expect(ds.find((d) => d.id === "delay-powl")!.alertIds).toEqual(["a-powl"]);
    expect(ds.find((d) => d.id === "delay-16th")!.alertIds).toEqual(["a-16th"]);
    expect(ds.find((d) => d.id === "closed-glen-daly")!.alertIds).toEqual(["a-bus-replace"]);
    expect(ds.find((d) => d.id === "delay-glen-daly")!.alertIds).toEqual([]);
    expect(ds.find((d) => d.id === "closed-plza")!.alertIds).toEqual(["a-skip-plza"]);
    expect(ds.find((d) => d.id === "delay-plza")!.alertIds).toEqual([]);
  });
});
