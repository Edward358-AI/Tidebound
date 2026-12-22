import {
  deriveTrainPositions,
  getTransitIndex,
  serviceClockToEpochSec,
} from "@tidebound/bart-math";
import { transit_realtime } from "gtfs-realtime-bindings";
import { describe, expect, it } from "vitest";

import { getStaticData } from "../static-data";
import { findActiveTripOnCorridor, findActiveWeekday } from "../test-helpers";
import {
  carryOverTerminalHops,
  parseAlertsProtobuf,
  parseLegacyElevatorsJson,
  parseLegacyEtdJson,
  parseTripUpdatesProtobuf,
} from "./parsers";

describe("GTFS-RT & BART legacy parsers", () => {
  const staticData = getStaticData();
  const serviceDate = findActiveWeekday(staticData);

  it("decodes TripUpdates protobuf including delays, explicit post-midnight times, skips, and cancellations", () => {
    const sample = findActiveTripOnCorridor(staticData, serviceDate, "ROCK", "EMBR", 8 * 3600);
    const originEpochSec = serviceClockToEpochSec({ serviceDate, timeSec: 0 });
    const postMidnightClockSec = 25 * 3600 + 120; // 25:02:00

    const bytes = transit_realtime.FeedMessage.encode(
      transit_realtime.FeedMessage.create({
        header: { gtfsRealtimeVersion: "2.0", timestamp: Math.floor(originEpochSec + 30_000) },
        entity: [
          {
            id: "e1",
            tripUpdate: {
              trip: { tripId: sample.tripId, startDate: serviceDate },
              delay: 180,
              stopTimeUpdate: [
                {
                  stopSequence: 1,
                  arrival: { delay: 120 },
                  departure: { time: originEpochSec + postMidnightClockSec },
                },
                {
                  stopId: "M16-1",
                  scheduleRelationship:
                    transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SKIPPED,
                },
              ],
            },
          },
          {
            id: "e2",
            tripUpdate: {
              trip: {
                tripId: "CANCELED_TRIP",
                startDate: serviceDate,
                scheduleRelationship: transit_realtime.TripDescriptor.ScheduleRelationship.CANCELED,
              },
            },
          },
        ],
      }),
    ).finish();

    const receivedAtMs = (originEpochSec + 8 * 3600) * 1000;
    const overlay = parseTripUpdatesProtobuf(bytes, staticData, receivedAtMs);

    expect(overlay.updatedAtMs).toBe(receivedAtMs);
    expect(overlay.trips["CANCELED_TRIP"]?.canceled).toBe(true);

    const parsedTrip = overlay.trips[sample.tripId]!;
    expect(parsedTrip.delaySec).toBe(180);
    expect(parsedTrip.stopTimeUpdates).toHaveLength(2);
    expect(parsedTrip.stopTimeUpdates![0]!.stopIndex).toBe(0);
    expect(parsedTrip.stopTimeUpdates![0]!.arrivalDelaySec).toBe(120);
    expect(parsedTrip.stopTimeUpdates![0]!.departureTimeSec).toBe(postMidnightClockSec);
    expect(parsedTrip.stopTimeUpdates![1]!.stopId).toBe("M16-1");
    expect(parsedTrip.stopTimeUpdates![1]!.skipped).toBe(true);
    expect(overlay.unmatchedStopIds).toBeUndefined();
  });

  it("lists platforms reported only under trip IDs missing from the schedule", () => {
    const sample = findActiveTripOnCorridor(staticData, serviceDate, "ROCK", "EMBR", 8 * 3600);
    const bytes = transit_realtime.FeedMessage.encode(
      transit_realtime.FeedMessage.create({
        header: { gtfsRealtimeVersion: "2.0", timestamp: 1_795_000_000 },
        entity: [
          {
            id: "matched",
            tripUpdate: {
              trip: { tripId: sample.tripId, startDate: serviceDate },
              stopTimeUpdate: [{ stopId: "M16-1", arrival: { delay: 0 } }],
            },
          },
          {
            id: "unmatched",
            tripUpdate: {
              trip: { tripId: "NOT_IN_SCHEDULE", startDate: serviceDate },
              stopTimeUpdate: [
                { stopId: "E30-1", arrival: { delay: 0 } },
                { stopId: "M16-1", arrival: { delay: 0 } },
              ],
            },
          },
        ],
      }),
    ).finish();
    const overlay = parseTripUpdatesProtobuf(bytes, staticData, 1_795_000_000_000);
    expect(overlay.unmatchedStopIds).toEqual(["E30-1"]);
  });

  it("decodes ServiceAlerts protobuf and maps informedEntity routes and stops", () => {
    const bytes = transit_realtime.FeedMessage.encode(
      transit_realtime.FeedMessage.create({
        header: { gtfsRealtimeVersion: "2.0", timestamp: 1_795_000_000 },
        entity: [
          {
            id: "alert-1",
            alert: {
              cause: transit_realtime.Alert.Cause.TECHNICAL_PROBLEM,
              effect: transit_realtime.Alert.Effect.SIGNIFICANT_DELAYS,
              activePeriod: [{ start: 1_795_000_000, end: 1_795_003_600 }],
              informedEntity: [{ routeId: "1" }, { stopId: "M16-1" }],
              headerText: {
                translation: [{ language: "en", text: "10-min delay through Transbay Tube" }],
              },
              descriptionText: {
                translation: [{ language: "en", text: "Single tracking near Embarcadero." }],
              },
            },
          },
        ],
      }),
    ).finish();

    const alerts = parseAlertsProtobuf(bytes, staticData);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      id: "alert-1",
      source: "gtfs-rt",
      header: "10-min delay through Transbay Tube",
      description: "Single tracking near Embarcadero.",
      cause: "TECHNICAL_PROBLEM",
      effect: "SIGNIFICANT_DELAYS",
      affectedLineIds: ["yellow"],
      affectedStationIds: ["EMBR"],
    });
  });

  it("parses legacy ETD JSON (object and array forms, Leaving -> 0) and elevator advisories", () => {
    const etdPayload = {
      root: {
        station: {
          abbr: "EMBR",
          etd: [
            {
              destination: "Antioch",
              abbreviation: "ANTC",
              estimate: {
                minutes: "Leaving",
                platform: "2",
                direction: "North",
                color: "YELLOW",
                hexcolor: "#ffff33",
                length: "10",
                delay: "0",
                bikeflag: "1",
              },
            },
            {
              destination: "Daly City",
              abbreviation: "DALY",
              estimate: [
                {
                  minutes: "6",
                  platform: "1",
                  direction: "South",
                  color: "BLUE",
                  delay: "120",
                },
              ],
            },
            {
              destination: "Oakland Airport",
              abbreviation: "OAK",
              estimate: {
                minutes: "4",
                platform: "1",
                direction: "South",
                color: "BEIGE",
                hexcolor: "#afa690",
              },
            },
            {
              destination: "Daly City",
              abbreviation: "DALY",
              estimate: {
                minutes: "12",
                platform: "1",
                direction: "South",
                color: "WHITE",
                hexcolor: "#ffffff",
              },
            },
          ],
        },
      },
    };

    const byStn = parseLegacyEtdJson(etdPayload);
    expect(byStn["EMBR"]).toHaveLength(4);
    expect(byStn["EMBR"]![0]).toMatchObject({
      destinationStationId: "ANTC",
      minutes: 0,
      isLeaving: true,
      platformCode: "2",
      lineId: "yellow",
      bikeFlag: true,
    });
    expect(byStn["EMBR"]![1]).toMatchObject({
      destinationStationId: "DALY",
      minutes: 6,
      isLeaving: false,
      lineId: "blue",
      delaySec: 120,
    });
    expect(byStn["EMBR"]![3]).toMatchObject({
      destinationStationId: "DALY",
      minutes: 12,
      isLeaving: false,
      lineId: undefined,
    });
    expect("lineId" in byStn["EMBR"]![3]!).toBe(true);
    expect(byStn["EMBR"]![3]!.lineId).toBeUndefined();

    const elevPayload = {
      root: {
        bsa: {
          "@id": "elev-42",
          type: "ELEVATOR",
          station: "EMBR",
          description: {
            "#cdata-section": "Embarcadero street-to-concourse elevator out of service.",
          },
        },
      },
    };
    const elevAlerts = parseLegacyElevatorsJson(elevPayload, staticData);
    expect(elevAlerts).toHaveLength(1);
    expect(elevAlerts[0]).toMatchObject({
      id: "elev-42",
      source: "elevator",
      header: "Elevator advisory",
      affectedStationIds: ["EMBR"],
    });

    const allInServicePayload = {
      root: {
        bsa: {
          "@id": "elev-ok",
          type: "ELEVATOR",
          station: "BART",
          description: {
            "#cdata-section": "Attention passengers: All elevators are in service.",
          },
        },
      },
    };
    expect(parseLegacyElevatorsJson(allInServicePayload, staticData)).toHaveLength(0);

    // Whole-word station code matching (#14): "LAKESIDE" and "FORECAST" must not match LAKE/CAST
    const substringPayload = {
      root: {
        bsa: {
          "@id": "elev-word",
          type: "ELEVATOR",
          station: "BART",
          description: {
            "#cdata-section": "FORECAST near LAKESIDE plaza, EMBR only.",
          },
        },
      },
    };
    const [wordMatched] = parseLegacyElevatorsJson(substringPayload, staticData);
    expect(wordMatched!.affectedStationIds).toEqual(["EMBR"]);

    // Structured "<CODE>:" elevator outages with platform-direction labels must not match terminal stations
    const mcarOnlyPayload = {
      root: {
        bsa: [
          {
            "@id": "12060257",
            type: "ELEVATOR",
            station: "BART",
            description: {
              "#cdata-section":
                "There is 1 elevator out of service at this time: MCAR: Station - Richmond/Bay Point",
            },
          },
          {
            "@id": "elev-multi",
            type: "ELEVATOR",
            station: "BART",
            description: {
              "#cdata-section":
                "There are 2 elevators out of service at this time: MCAR: Station - Richmond/Bay Point, POWL: Platform - Daly City/Millbrae",
            },
          },
          {
            "@id": "elev-explicit",
            type: "ELEVATOR",
            station: "MCAR",
            description: {
              "#cdata-section": "Platform elevator to Richmond/Bay Point out of service.",
            },
          },
          {
            "@id": "elev-freeform",
            type: "ELEVATOR",
            station: "BART",
            description: {
              "#cdata-section": "South Hayward platform elevator out of service.",
            },
          },
        ],
      },
    };
    const structuredAlerts = parseLegacyElevatorsJson(mcarOnlyPayload, staticData);
    expect(structuredAlerts.map((a) => a.affectedStationIds)).toEqual([
      ["MCAR"],
      ["MCAR", "POWL"],
      ["MCAR"],
      ["SHAY"],
    ]);
  });

  it("resolves 0-based stopSequence === 0 when matching the first stopId", () => {
    const sample = findActiveTripOnCorridor(staticData, serviceDate, "ROCK", "EMBR", 8 * 3600);
    const trip = staticData.timetable.trips.find((t) => t.id === sample.tripId)!;
    const firstStopId = staticData.timetable.platforms[trip.stopTimes[0]![0]]!;
    const bytes = transit_realtime.FeedMessage.encode(
      transit_realtime.FeedMessage.create({
        header: { gtfsRealtimeVersion: "2.0", timestamp: 1_795_000_000 },
        entity: [
          {
            id: "zero-seq",
            tripUpdate: {
              trip: { tripId: sample.tripId, startDate: serviceDate },
              stopTimeUpdate: [
                {
                  stopSequence: 0,
                  stopId: firstStopId,
                  arrival: { delay: 90 },
                },
              ],
            },
          },
        ],
      }),
    ).finish();

    const overlay = parseTripUpdatesProtobuf(bytes, staticData, 1_795_000_000_000);
    expect(overlay.trips[sample.tripId]!.stopTimeUpdates![0]).toMatchObject({
      stopIndex: 0,
      arrivalDelaySec: 90,
    });
  });

  it("Bug 1: carries over penultimate-stop drops into a synthetic terminal hop until arrival", () => {
    const index = getTransitIndex(staticData);
    const sample = findActiveTripOnCorridor(staticData, serviceDate, "ROCK", "EMBR", 8 * 3600);
    const trip = staticData.timetable.trips.find((t) => t.id === sample.tripId)!;
    const lastIdx = trip.stopTimes.length - 1;
    const penultIdx = lastIdx - 1;
    const [penultPi, penultSchedArr, penultSchedDep] = trip.stopTimes[penultIdx]!;
    const [termPi, termSchedArr] = trip.stopTimes[lastIdx]!;
    const penultStopId = index.platformByIndex[penultPi]!.stopId;
    const termStationId = index.platformByIndex[termPi]!.stationId;
    const schedSpan = Math.max(30, termSchedArr - penultSchedDep);
    const delaySec = 180;
    const originEpochSec = serviceClockToEpochSec({ serviceDate, timeSec: 0 });

    // Penultimate stop dropped right after train arrived (+10s past delayed penultimate arrival)
    const dropSec = penultSchedArr + delaySec + 10;
    const prevMs = (originEpochSec + dropSec - 10) * 1000;
    const dropMs = (originEpochSec + dropSec) * 1000;
    const prevOverlay = {
      updatedAtMs: prevMs,
      trips: {
        [sample.tripId]: {
          tripId: sample.tripId,
          serviceDate,
          delaySec,
          stopTimeUpdates: [
            { stopId: penultStopId, arrivalDelaySec: delaySec, departureDelaySec: delaySec },
          ],
        },
      },
    };
    const nextOverlay = { updatedAtMs: dropMs, trips: {} };

    const carried1 = carryOverTerminalHops(prevOverlay, nextOverlay, staticData, dropMs);
    const synth = carried1.trips[sample.tripId];
    expect(synth).toBeDefined();
    expect(synth!.stopTimeUpdates).toHaveLength(1);
    expect(synth!.stopTimeUpdates![0]!.stopIndex).toBe(lastIdx);

    // Keeps the train alive and IN_TRANSIT toward the terminal under hideUnconfirmedRealtime
    const pos = deriveTrainPositions(staticData, carried1, new Date(dropMs), {
      hideUnconfirmedRealtime: true,
    }).find((t) => t.tripId === sample.tripId);
    expect(pos?.status).toBe("IN_TRANSIT");
    expect(pos?.nextStationId).toBe(termStationId);

    // Mid-hop tick continues carrying forward, then expires 25s after synthetic terminal arrival
    const midMs = dropMs + Math.floor(schedSpan * 500);
    const carriedMid = carryOverTerminalHops(
      carried1,
      { updatedAtMs: midMs, trips: {} },
      staticData,
      midMs,
    );
    expect(carriedMid.trips[sample.tripId]).toBeDefined();

    const postArrivalMs = dropMs + (schedSpan + 25) * 1000;
    const expired = carryOverTerminalHops(
      carriedMid,
      { updatedAtMs: postArrivalMs, trips: {} },
      staticData,
      postArrivalMs,
    );
    expect(expired.trips[sample.tripId]).toBeUndefined();

    // Non-penultimate drops, canceled trips, and stale prevOverlays (>120s) are NOT carried over
    const nonPenult = carryOverTerminalHops(
      {
        updatedAtMs: prevMs,
        trips: {
          [sample.tripId]: {
            tripId: sample.tripId,
            serviceDate,
            stopTimeUpdates: [{ stopIndex: 0, arrivalDelaySec: 0 }],
          },
        },
      },
      nextOverlay,
      staticData,
      dropMs,
    );
    expect(nonPenult.trips[sample.tripId]).toBeUndefined();

    const canceled = carryOverTerminalHops(
      {
        updatedAtMs: prevMs,
        trips: {
          ...prevOverlay.trips,
          [sample.tripId]: { ...prevOverlay.trips[sample.tripId]!, canceled: true },
        },
      },
      nextOverlay,
      staticData,
      dropMs,
    );
    expect(canceled.trips[sample.tripId]).toBeUndefined();

    const stale = carryOverTerminalHops(
      { ...prevOverlay, updatedAtMs: dropMs - 180_000 },
      nextOverlay,
      staticData,
      dropMs,
    );
    expect(stale.trips[sample.tripId]).toBeUndefined();

    // Stale penultimate drop (age = 180s and zombie age = 681s like BART MLBR->SFIA flicker) must NOT spawn a ghost
    for (const staleAgeSec of [180, 681]) {
      const zombieDropSec = penultSchedArr + delaySec + staleAgeSec;
      const zombieMs = (originEpochSec + zombieDropSec) * 1000;
      const zombieCarried = carryOverTerminalHops(
        { ...prevOverlay, updatedAtMs: zombieMs - 10_000 },
        { updatedAtMs: zombieMs, trips: {} },
        staticData,
        zombieMs,
      );
      expect(zombieCarried.trips[sample.tripId]).toBeUndefined();
    }

    // Normal penultimate departure within 150s (age = 100s) still carries over
    const validDropSec = penultSchedArr + delaySec + 100;
    const validMs = (originEpochSec + validDropSec) * 1000;
    const validCarried = carryOverTerminalHops(
      { ...prevOverlay, updatedAtMs: validMs - 10_000 },
      { updatedAtMs: validMs, trips: {} },
      staticData,
      validMs,
    );
    expect(validCarried.trips[sample.tripId]).toBeDefined();
  });

  it("merges repeated entities sharing tripId, marks ADDED trips, and keeps unmatchedStopIds scoped to non-ADDED unknowns", () => {
    const originEpochSec = serviceClockToEpochSec({ serviceDate, timeSec: 0 });
    const baseSec = originEpochSec + 17 * 3600;

    const bytes = transit_realtime.FeedMessage.encode(
      transit_realtime.FeedMessage.create({
        header: { gtfsRealtimeVersion: "2.0", timestamp: baseSec },
        entity: [
          {
            id: "added-part-2",
            tripUpdate: {
              trip: {
                tripId: "117174410",
                startDate: serviceDate,
                scheduleRelationship: transit_realtime.TripDescriptor.ScheduleRelationship.ADDED,
              },
              stopTimeUpdate: [
                {
                  stopId: "A70-2",
                  arrival: { time: baseSec + 900 },
                  departure: { time: baseSec + 920 },
                },
              ],
            },
          },
          {
            id: "added-part-1",
            tripUpdate: {
              trip: {
                tripId: "117174410",
                startDate: serviceDate,
                scheduleRelationship: transit_realtime.TripDescriptor.ScheduleRelationship.ADDED,
              },
              stopTimeUpdate: [
                {
                  stopId: "A10-2",
                  arrival: { time: baseSec + 100 },
                  departure: { time: baseSec + 120 },
                },
                {
                  stopId: "A50-2",
                  arrival: { time: baseSec + 500 },
                  departure: { time: baseSec + 520 },
                },
              ],
            },
          },
          {
            id: "added-part-3",
            tripUpdate: {
              trip: {
                tripId: "117174410",
                startDate: serviceDate,
                scheduleRelationship: transit_realtime.TripDescriptor.ScheduleRelationship.ADDED,
              },
              stopTimeUpdate: [
                {
                  stopId: "A80-2",
                  arrival: { time: baseSec + 1200 },
                  departure: { time: baseSec + 1200 },
                },
              ],
            },
          },
          {
            id: "ebart-unknown",
            tripUpdate: {
              trip: {
                tripId: "683",
                startDate: serviceDate,
                scheduleRelationship:
                  transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
              },
              stopTimeUpdate: [
                { stopId: "E30-2", arrival: { time: baseSec + 200 } },
                { stopId: "E20-2", arrival: { time: baseSec + 600 } },
              ],
            },
          },
        ],
      }),
    ).finish();

    const overlay = parseTripUpdatesProtobuf(bytes, staticData, baseSec * 1000);
    const merged = overlay.trips["117174410"];
    expect(merged).toBeDefined();
    expect(merged!.added).toBe(true);
    expect(merged!.stopTimeUpdates?.map((s) => s.stopId)).toEqual([
      "A10-2",
      "A50-2",
      "A70-2",
      "A80-2",
    ]);

    // ADDED trips do not pollute unmatchedStopIds, whereas non-ADDED unknowns (eBART) still do.
    expect(overlay.unmatchedStopIds).toEqual(["E20-2", "E30-2"]);
    expect(overlay.trips["683"]?.added).toBeUndefined();
  });
});
