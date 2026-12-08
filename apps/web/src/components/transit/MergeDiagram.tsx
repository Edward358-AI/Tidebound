"use client";

import type { SyncItinerary } from "@tidebound/bart-math";
import { getLineCssColor } from "@tidebound/bart-ui";
import { useEffect, useState } from "react";

import { ChangedValue } from "@/components/ui/ChangedValue";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { getStationName, lineById } from "@/lib/bart-static";
import { formatClockTime, formatSyncInstructionText, formatTransferCue } from "@/lib/format";
import { pickLocalRiderPlan } from "@/lib/sync-perspective";
import type { SyncChangedFields, SyncSessionRider } from "@/lib/types";

type RiderProgress = SyncSessionRider["progress"];

import styles from "./MergeDiagram.module.css";

export interface MergeDiagramProps {
  itinerary: SyncItinerary;
  riderNames?: readonly string[];
  localRiderId?: string | null;
  localProgress?: RiderProgress;
  localActiveLegIndex?: number;
  localDepartedLegTripId?: string | null;
  changedFields?: SyncChangedFields;
  changeTriggerKey?: string | number;
  showInstructions?: boolean;
  collapsibleInstructions?: boolean;
}

function resolveInstructionStepState(
  idx: number,
  total: number,
  progress: RiderProgress,
  activeLegIndex: number,
  localDepartedLegTripId?: string | null,
): "done" | "current" | "upcoming" | null {
  if (!progress) return null;
  if (progress === "ARRIVED" || progress === "LIKELY_ARRIVED") return "done";
  if (progress === "ARRIVAL_PROMPT") return idx < total - 1 ? "done" : "current";
  if (progress === "BOARDED") {
    if (localDepartedLegTripId === null) {
      return idx < activeLegIndex ? "done" : idx === activeLegIndex ? "current" : "upcoming";
    }
    return idx <= activeLegIndex ? "done" : idx === activeLegIndex + 1 ? "current" : "upcoming";
  }
  if (progress === "WAITING" || progress === "BOARDING_PROMPT" || progress === "ASSUMED_MISSED") {
    return idx < activeLegIndex ? "done" : idx === activeLegIndex ? "current" : "upcoming";
  }
  return null;
}

export function computeMergeDiagramLayout(riderCount: number, isMobile: boolean) {
  const trackGap = isMobile
    ? riderCount <= 3
      ? 16
      : 12
    : riderCount <= 2
      ? 52
      : riderCount === 3
        ? 36
        : 26;
  const xFirst = 14;
  const trackXs = Array.from({ length: riderCount }, (_, idx) => xFirst + idx * trackGap);
  const xLast = trackXs[riderCount - 1] ?? xFirst;
  const xMerge = (xFirst + xLast) / 2;
  const labelsX = xLast + 48;
  const bendSize = Math.max(8, Math.round((xLast - xFirst) / 2));
  const svgWidth = isMobile ? 384 : 530;
  return { trackXs, xFirst, xLast, xMerge, labelsX, bendSize, svgWidth };
}

export function MergeDiagram({
  itinerary,
  riderNames = ["You", "Your friend"],
  localRiderId,
  localProgress,
  localActiveLegIndex = 0,
  localDepartedLegTripId,
  changedFields,
  changeTriggerKey,
  showInstructions = true,
  collapsibleInstructions = false,
}: MergeDiagramProps) {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const riders = itinerary.riders;
  if (riders.length < 2) return null;
  const localRider = pickLocalRiderPlan(itinerary, localRiderId) ?? riders[0]!;

  const lineShared = lineById.get(itinerary.sharedLineId ?? "");
  const firstColor = (() => {
    const l = lineById.get(
      riders[0]!.approachLegs[0]?.lineId ?? riders[0]!.sharedLeg?.lineId ?? "",
    );
    return l ? getLineCssColor(l.id, l.color) : "var(--text-1)";
  })();
  const sharedColor = lineShared ? getLineCssColor(lineShared.id, lineShared.color) : firstColor;

  // Responsive track separation across 2..5 riders (docs/sync-rework.md §5.1).
  const n = riders.length;
  const { trackXs, xMerge, labelsX, bendSize, svgWidth } = computeMergeDiagramLayout(n, isMobile);

  const rowStep = n <= 2 ? 56 : 60;
  const yStartByIdx = riders.map((_, idx) => 30 + idx * rowStep);
  const yMeetPre = yStartByIdx[n - 1]! + 42;
  const yMeet = yMeetPre + bendSize;
  const hasSharedLeg =
    itinerary.kind !== "nexus-meet" &&
    itinerary.destination !== null &&
    itinerary.sharedLineId !== null;
  const sharedLegs = hasSharedLeg ? localRider.legs.slice(localRider.approachLegs.length) : [];
  const sharedCount = hasSharedLeg ? Math.max(1, sharedLegs.length) : 0;
  const sharedStep = 46;
  const yDest =
    sharedCount > 1 ? yMeet + sharedCount * sharedStep : hasSharedLeg ? yMeet + 56 : yMeet + 16;
  const svgHeight = yDest + 28;

  const meetName = getStationName(itinerary.meetStationId);
  const destName = itinerary.destination ? getStationName(itinerary.destination) : null;
  const displayNames = riders.map((r, idx) => riderNames[idx] || r.riderId);
  const waitingSummary = (() => {
    const waiters = riders
      .map((r, idx) => ({ name: displayNames[idx]!, min: Math.round(r.meetWaitSec / 60) }))
      .filter((w) => w.min > 0);
    if (waiters.length === 0) return n > 2 ? "All arrive together" : "Both arrive together";
    return waiters.map((w) => `${w.name} waits ${w.min} min`).join(" · ");
  })();

  return (
    <div className={styles.wrap}>
      <svg
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        className={styles.svg}
        role="img"
        aria-label={`Train Sync route diagram merging ${displayNames.join(", ")} at ${meetName}`}
      >
        {riders.map((riderPlan, idx) => {
          const x = trackXs[idx]!;
          const yStart = yStartByIdx[idx]!;
          const isLocal = localRider.riderId === riderPlan.riderId;
          const line = lineById.get(
            riderPlan.approachLegs[0]?.lineId ?? riderPlan.sharedLeg?.lineId ?? "",
          );
          const color = line ? getLineCssColor(line.id, line.color) : "var(--text-1)";
          return (
            <g key={riderPlan.riderId}>
              <text
                x={x - 4}
                y={yStart - 16}
                className={styles.riderLabel}
                style={isLocal ? { fill: "var(--text-1)", fontWeight: 600 } : undefined}
              >
                {displayNames[idx]}
              </text>
              <path
                d={`M ${x} ${yStart} L ${x} ${yMeetPre} L ${xMerge} ${yMeet}`}
                stroke={color}
                strokeWidth={isLocal ? 3.25 : 2.5}
                strokeDasharray={itinerary.kind === "same-train" && idx > 0 ? "2 5" : undefined}
                strokeLinecap="round"
                strokeLinejoin="round"
                fill="none"
              />
              <circle cx={x} cy={yStart} r={isLocal ? 5 : 4} fill="var(--text-1)" />
            </g>
          );
        })}

        {/* Shared leg(s) after convergence */}
        {hasSharedLeg &&
          (sharedLegs.length > 1 ? (
            sharedLegs.map((sLeg, sIdx) => {
              const segLine = lineById.get(sLeg.lineId);
              const segColor = segLine
                ? getLineCssColor(segLine.id, segLine.color)
                : sharedColor;
              const y1 = yMeet + sIdx * sharedStep;
              const y2 = yMeet + (sIdx + 1) * sharedStep;
              return (
                <g key={`${sLeg.tripId}-${sIdx}`}>
                  <line
                    x1={xMerge}
                    y1={y1}
                    x2={xMerge}
                    y2={y2}
                    stroke={segColor}
                    strokeWidth={3}
                    strokeLinecap="round"
                  />
                  {sIdx > 0 && (
                    <>
                      <circle
                        cx={xMerge}
                        cy={y1}
                        r={4.5}
                        fill="var(--bg)"
                        stroke="var(--text-1)"
                        strokeWidth={2}
                      />
                      <foreignObject
                        x={labelsX}
                        y={y1 - 12}
                        width={svgWidth - labelsX}
                        height={36}
                      >
                        <div className={styles.nodeLabelRow}>
                          <span className={`${styles.nodeTime} tnum`}>
                            {formatClockTime(sLeg.departureSec)}
                          </span>
                          <span>{getStationName(sLeg.originStationId)}</span>
                          {sLeg.originPlatformCode && (
                            <span
                              className={`type-small tnum ${styles.inlineMeta}`}
                              style={{ color: "var(--text-2)" }}
                            >
                              · Pl. {sLeg.originPlatformCode}
                            </span>
                          )}
                        </div>
                      </foreignObject>
                    </>
                  )}
                </g>
              );
            })
          ) : (
            <line
              x1={xMerge}
              y1={yMeet}
              x2={xMerge}
              y2={yDest}
              stroke={sharedColor}
              strokeWidth={3}
              strokeLinecap="round"
            />
          ))}

        {/* Meeting station 12px ring */}
        <circle
          cx={xMerge}
          cy={yMeet}
          r={6}
          fill="var(--bg)"
          stroke="var(--text-1)"
          strokeWidth={2}
        />

        {/* Shared destination filled node */}
        {hasSharedLeg && <circle cx={xMerge} cy={yDest} r={4.5} fill="var(--text-1)" />}

        {/* HTML labels positioned cleanly beside nodes for ChangedValue support */}
        {riders.map((riderPlan, idx) => {
          const yStart = yStartByIdx[idx]!;
          const isLocal = localRider.riderId === riderPlan.riderId;
          const platform = riderPlan.legs[0]?.originPlatformCode;
          const hasBus = riderPlan.legs.some((l) => lineById.get(l.lineId)?.kind === "bus");
          return (
            <foreignObject
              key={`${riderPlan.riderId}-label`}
              x={labelsX}
              y={yStart - 12}
              width={svgWidth - labelsX}
              height={46}
            >
              <div className={styles.nodeLabelBlock}>
                <div className={styles.nodeLabelRow}>
                  <ChangedValue
                    changed={isLocal && changedFields?.departureTime}
                    triggerKey={changeTriggerKey}
                    className={`${styles.nodeTime} tnum`}
                  >
                    {formatClockTime(riderPlan.departureSec)}
                  </ChangedValue>
                  <span>
                    {getStationName(riderPlan.legs[0]?.originStationId ?? riderPlan.origin)}
                  </span>
                  {hasBus ? (
                    <span
                      className={`type-small ${styles.inlineMeta}`}
                      style={{ color: "var(--signal-attention)" }}
                    >
                      · Bus bridge
                    </span>
                  ) : (
                    platform && (
                      <span
                        className={`type-small tnum ${styles.inlineMeta}`}
                        style={{ color: "var(--text-2)" }}
                      >
                        · Pl. {platform}
                      </span>
                    )
                  )}
                </div>
              </div>
            </foreignObject>
          );
        })}

        <foreignObject x={labelsX} y={yMeet - 14} width={svgWidth - labelsX} height={48}>
          <div className={styles.meetLabelBlock}>
            <div className={styles.nodeLabelRow}>
              <ChangedValue
                changed={changedFields?.meetTime}
                triggerKey={changeTriggerKey}
                className={`${styles.nodeTime} tnum`}
              >
                {formatClockTime(itinerary.meetTimeSec)}
              </ChangedValue>
              <span>
                {meetName}
                {itinerary.kind !== "nexus-meet" ? " (together)" : ""}
              </span>
            </div>
            {itinerary.kind === "nexus-meet" && (
              <span className="type-small" style={{ color: "var(--text-2)" }}>
                {waitingSummary}
              </span>
            )}
          </div>
        </foreignObject>

        {hasSharedLeg && destName && (
          <foreignObject x={labelsX} y={yDest - 12} width={svgWidth - labelsX} height={36}>
            <div className={styles.nodeLabelRow}>
              <ChangedValue
                changed={changedFields?.arrivalTime}
                triggerKey={changeTriggerKey}
                className={`${styles.nodeTime} tnum`}
              >
                {formatClockTime(localRider.finalArrivalSec)}
              </ChangedValue>
              <span>{destName}</span>
            </div>
          </foreignObject>
        )}
      </svg>

      {(localRider.legs.some((l) => l.isLastTrain) ||
        localRider.transfers.some((t) => formatTransferCue(t) !== null) ||
        itinerary.nextBackupMeetTimeSec != null) && (
        <div className={styles.cuesRow}>
          {localRider.legs.some((l) => l.isLastTrain) && (
            <span className={styles.lastTrainBadge}>Last train tonight</span>
          )}
          {localRider.transfers.map((xfer, idx) => {
            const cue = formatTransferCue(xfer);
            if (!cue) return null;
            return (
              <span
                key={`${xfer.stationId}-${idx}`}
                className={`type-small ${styles.transferCue}`}
                style={{
                  color:
                    cue.tone === "critical"
                      ? "var(--signal-critical)"
                      : cue.tone === "attention"
                        ? "var(--signal-attention)"
                        : "var(--text-2)",
                }}
              >
                {cue.tone !== "muted" && <SignalGlyph tone={cue.tone} size={9} />}
                <span>
                  {getStationName(xfer.stationId)}: {cue.text}
                </span>
              </span>
            );
          })}
          {itinerary.nextBackupMeetTimeSec != null && (
            <span className={`type-small tnum ${styles.backupCue}`}>
              Next backup sync: {formatClockTime(itinerary.nextBackupMeetTimeSec)}
            </span>
          )}
        </div>
      )}

      {showInstructions &&
        localRider.instructions.length > 0 &&
        (() => {
          const list = (
            <ol className={styles.instructions}>
              {localRider.instructions.map((step, idx) => {
                const stepState = resolveInstructionStepState(
                  idx,
                  localRider.instructions.length,
                  localProgress,
                  Math.max(0, localActiveLegIndex),
                  localDepartedLegTripId,
                );
                const cls =
                  stepState === "done"
                    ? `type-body ${styles.stepDone}`
                    : stepState === "current"
                      ? `type-body ${styles.stepCurrent}`
                      : "type-body";
                return (
                  <li key={idx} className={cls}>
                    {stepState === "done"
                      ? `✓ ${formatSyncInstructionText(step, getStationName)}`
                      : formatSyncInstructionText(step, getStationName)}
                  </li>
                );
              })}
            </ol>
          );
          if (!collapsibleInstructions) return list;
          return (
            <details className={styles.stepsDetails}>
              <summary className={`type-small-strong ${styles.stepsSummary}`}>
                Step-by-step ({localRider.instructions.length})
              </summary>
              {list}
            </details>
          );
        })()}
    </div>
  );
}
