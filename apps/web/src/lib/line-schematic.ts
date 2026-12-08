import { DISRUPTION_THRESHOLDS, isPlausibleDelay, type Disruption } from "@tidebound/bart-math";

import { MAP_LINE_STATION_ORDERS } from "../generated/map-geo";
import { railLines } from "./bart-static";
import type { TrackedTrain } from "./types";

/** Inter-train station gaps of at least this many stations are called out on the strip. */
export const SCHEMATIC_GAP_MIN_STATIONS = 4;

export interface SchematicTrainMarker {
  tripId: string;
  lineId: string;
  headsign: string;
  stripDirection: 0 | 1;
  positionIndex: number;
  status: TrackedTrain["status"];
  previousStationId: string;
  nextStationId: string;
  nextPlatformCode: string;
  etaNextSec: number;
  realtime: boolean;
  isDelayed: boolean;
  delayMinutes: number;
  isHeld: boolean;
  heldMinutes: number;
}

export interface SchematicGap {
  direction: 0 | 1;
  fromPositionIndex: number;
  toPositionIndex: number;
  midpointIndex: number;
  stationSpan: number;
}

export interface SchematicDisruptionSpan {
  id: string;
  kind: Disruption["kind"];
  directionId: 0 | 1 | null;
  startIndex: number;
  endIndex: number;
  delaySec?: number;
}

export interface LineSchematicModel {
  lineId: string;
  stationIds: readonly string[];
  trains: readonly SchematicTrainMarker[];
  gaps: readonly SchematicGap[];
  disruptions: readonly SchematicDisruptionSpan[];
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Project live trains, headway gaps, and T-29 disruptions onto evenly-spaced linear per-line
 * station sequences without pulling `@tidebound/bart-data/timetable` into `/map`.
 */
export function buildLineSchematics(
  trains: readonly TrackedTrain[],
  disruptions: readonly Disruption[],
  opts?: {
    lineIds?: readonly string[];
    stationOrders?: Readonly<Record<string, readonly string[]>>;
  },
): LineSchematicModel[] {
  const stationOrders = opts?.stationOrders ?? MAP_LINE_STATION_ORDERS;
  const lineIds = opts?.lineIds ?? railLines.map((l) => l.id);

  return lineIds
    .map((lineId): LineSchematicModel | null => {
      const stationIds = stationOrders[lineId];
      if (!stationIds || stationIds.length < 2) return null;

      const indexByStationId = new Map<string, number>();
      stationIds.forEach((stId, idx) => indexByStationId.set(stId, idx));

      const projectedTrains: SchematicTrainMarker[] = [];
      for (const train of trains) {
        if (train.lineId !== lineId) continue;
        const prevIdx = indexByStationId.get(train.previousStationId);
        const nextIdx = indexByStationId.get(train.nextStationId);
        if (prevIdx === undefined || nextIdx === undefined) continue;

        const progress = clamp01(train.progress);
        const positionIndex =
          train.status === "AT_STATION" ? nextIdx : prevIdx + (nextIdx - prevIdx) * progress;
        const stripDirection: 0 | 1 =
          nextIdx !== prevIdx ? (nextIdx > prevIdx ? 0 : 1) : train.directionId;

        const isHeld = Boolean(
          train.heldSec !== undefined && train.heldSec >= DISRUPTION_THRESHOLDS.heldSlipSec,
        );
        const isDelayed = Boolean(
          train.realtime &&
            isPlausibleDelay(train.delaySec) &&
            train.delaySec >= DISRUPTION_THRESHOLDS.badgeDelaySec,
        );

        projectedTrains.push({
          tripId: train.tripId,
          lineId: train.lineId,
          headsign: train.headsign,
          stripDirection,
          positionIndex,
          status: train.status,
          previousStationId: train.previousStationId,
          nextStationId: train.nextStationId,
          nextPlatformCode: train.nextPlatformCode,
          etaNextSec: train.etaNextSec,
          realtime: train.realtime,
          isDelayed,
          delayMinutes: isDelayed ? Math.max(1, Math.floor(train.delaySec / 60)) : 0,
          isHeld,
          heldMinutes: isHeld ? Math.max(1, Math.floor((train.heldSec ?? 0) / 60)) : 0,
        });
      }

      const gaps: SchematicGap[] = [];
      for (const dir of [0, 1] as const) {
        const dirTrains = projectedTrains
          .filter((t) => t.stripDirection === dir)
          .sort((a, b) => a.positionIndex - b.positionIndex);
        for (let i = 1; i < dirTrains.length; i++) {
          const prev = dirTrains[i - 1]!;
          const curr = dirTrains[i]!;
          const stationSpan = Math.round(curr.positionIndex - prev.positionIndex);
          if (stationSpan >= SCHEMATIC_GAP_MIN_STATIONS) {
            gaps.push({
              direction: dir,
              fromPositionIndex: prev.positionIndex,
              toPositionIndex: curr.positionIndex,
              midpointIndex: (prev.positionIndex + curr.positionIndex) / 2,
              stationSpan,
            });
          }
        }
      }

      const disruptionSpans: SchematicDisruptionSpan[] = [];
      for (const d of disruptions) {
        if (d.lineId !== lineId) continue;
        const indices = d.stationIds
          .map((id) => indexByStationId.get(id))
          .filter((idx): idx is number => idx !== undefined);
        if (indices.length < 2) continue;
        const startIndex = Math.min(...indices);
        const endIndex = Math.max(...indices);
        if (endIndex <= startIndex) continue;
        disruptionSpans.push({
          id: d.id,
          kind: d.kind,
          directionId: d.directionId,
          startIndex,
          endIndex,
          ...(d.delaySec !== undefined ? { delaySec: d.delaySec } : {}),
        });
      }

      return {
        lineId,
        stationIds,
        trains: projectedTrains,
        gaps,
        disruptions: disruptionSpans,
      };
    })
    .filter((m): m is LineSchematicModel => m !== null);
}
