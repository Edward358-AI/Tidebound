"use client";

import type { StationId } from "@tidebound/bart-data";
import type { Disruption } from "@tidebound/bart-math";
import { useMemo } from "react";

import { LineTag } from "@/components/ui/LineTag";
import { getStationName, lineById } from "@/lib/bart-static";
import { buildLineSchematics } from "@/lib/line-schematic";
import type { TrackedTrain } from "@/lib/types";

import styles from "./LineSchematicStrip.module.css";

interface LineSchematicStripProps {
  trains: readonly TrackedTrain[];
  disruptions: readonly Disruption[];
  activeLineIds?: readonly string[];
  selectedTripId?: string | null;
  selectedStationId?: StationId | null;
  onSelectTrain: (tripId: string) => void;
  onSelectStation: (stationId: StationId) => void;
}

const SLOT_PX = 52;

function xForIndex(idx: number): number {
  return SLOT_PX / 2 + idx * SLOT_PX;
}

function shortStationLabel(stationId: string): string {
  return getStationName(stationId).split("/")[0]?.trim() ?? stationId;
}

export function LineSchematicStrip({
  trains,
  disruptions,
  activeLineIds,
  selectedTripId,
  selectedStationId,
  onSelectTrain,
  onSelectStation,
}: LineSchematicStripProps) {
  const models = useMemo(
    () =>
      buildLineSchematics(trains, disruptions, {
        lineIds: activeLineIds,
      }),
    [activeLineIds, disruptions, trains],
  );

  if (models.length === 0) {
    return null;
  }

  return (
    <div className={styles.root} aria-label="Linear line schematics">
      {models.map((model) => {
        const line = lineById.get(model.lineId);
        const lineName = line?.name ?? model.lineId;
        const lineCssVar = `var(--line-${model.lineId}, ${line?.color ?? "#A0A4AC"})`;
        const firstId = model.stationIds[0]!;
        const lastId = model.stationIds[model.stationIds.length - 1]!;
        const trackWidth = Math.max(260, model.stationIds.length * SLOT_PX);
        const startX = xForIndex(0);
        const endX = xForIndex(model.stationIds.length - 1);

        return (
          <section
            key={model.lineId}
            role="region"
            aria-label={`${lineName} line schematic`}
            className={styles.lineSection}
          >
            <div className={styles.lineHeader}>
              <div className={styles.lineHeaderLeft}>
                <LineTag lineId={model.lineId} variant="full" />
                <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                  {model.trains.length === 1 ? "1 train" : `${model.trains.length} trains`}
                </span>
              </div>
              <span className={`type-micro ${styles.endpointsLabel}`}>
                {shortStationLabel(firstId)} to {shortStationLabel(lastId)}
              </span>
            </div>

            <div className={styles.scrollViewport}>
              <div className={styles.trackCanvas} style={{ width: trackWidth }}>
                {/* Center spine + T-29 disruption spans */}
                <div
                  className={styles.spine}
                  style={{ left: startX, width: Math.max(0, endX - startX), backgroundColor: lineCssVar }}
                  aria-hidden="true"
                />
                {model.disruptions.map((d) => {
                  const left = xForIndex(d.startIndex);
                  const width = Math.max(8, xForIndex(d.endIndex) - left);
                  return (
                    <div
                      key={d.id}
                      aria-hidden="true"
                      className={
                        d.kind === "no-service" ? styles.disruptionClosed : styles.disruptionDelayed
                      }
                      style={{ left, width }}
                    />
                  );
                })}

                {/* Evenly-spaced clickable stations */}
                {model.stationIds.map((stationId, idx) => {
                  const activeStation = selectedStationId === stationId;
                  const fullName = getStationName(stationId);
                  return (
                    <button
                      key={stationId}
                      type="button"
                      aria-label={fullName}
                      title={fullName}
                      className={`${styles.stationBtn} ${activeStation ? styles.stationBtnSelected : ""}`}
                      style={{ left: xForIndex(idx) }}
                      onClick={() => onSelectStation(stationId as StationId)}
                    >
                      <span className={styles.stationDot} aria-hidden="true" />
                      <span className={`type-micro ${styles.stationCode}`}>{stationId}</span>
                    </button>
                  );
                })}

                {/* Direction 0 (-> top) and Direction 1 (<- bottom) train lanes & gap badges */}
                {([0, 1] as const).map((dir) => {
                  const dirGaps = model.gaps.filter((g) => g.direction === dir);
                  const dirTrains = model.trains.filter((t) => t.stripDirection === dir);
                  const isTop = dir === 0;
                  return (
                    <div key={dir} className={styles.laneGroup}>
                      {dirGaps.map((gap) => (
                        <span
                          key={`gap-${dir}-${gap.fromPositionIndex}-${gap.toPositionIndex}`}
                          className={`type-micro tnum ${styles.gapBadge} ${isTop ? styles.gapTop : styles.gapBottom}`}
                          style={{ left: xForIndex(gap.midpointIndex) }}
                        >
                          {gap.stationSpan}-stop gap
                        </span>
                      ))}
                      {dirTrains.map((train) => {
                        const selected = train.tripId === selectedTripId;
                        const statusLabel = train.isHeld
                          ? `Held (${train.heldMinutes}m)`
                          : train.isDelayed
                            ? `${train.delayMinutes}m late`
                            : "On time";
                        const badgeText = train.isHeld
                          ? "Held"
                          : train.isDelayed
                            ? `+${train.delayMinutes}m`
                            : "";
                        return (
                          <button
                            key={train.tripId}
                            type="button"
                            aria-label={`${lineName} toward ${train.headsign}, near ${getStationName(train.nextStationId)}, ${statusLabel}`}
                            title={`Toward ${train.headsign} (${statusLabel})`}
                            className={`${styles.trainBtn} ${isTop ? styles.trainTop : styles.trainBottom} ${selected ? styles.trainBtnSelected : ""} ${
                              train.isHeld
                                ? styles.trainBtnHeld
                                : train.isDelayed
                                  ? styles.trainBtnDelayed
                                  : ""
                            }`}
                            style={{
                              left: xForIndex(train.positionIndex),
                              borderColor:
                                train.isHeld || train.isDelayed || selected ? undefined : lineCssVar,
                            }}
                            onClick={() => onSelectTrain(train.tripId)}
                          >
                            <span aria-hidden="true" style={{ color: lineCssVar }}>
                              {isTop ? "→" : "←"}
                            </span>
                            {badgeText && <span className="tnum">{badgeText}</span>}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}
