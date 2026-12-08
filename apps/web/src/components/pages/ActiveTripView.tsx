"use client";

import type { StationId } from "@tidebound/bart-data";
import { toServiceClock, type RideLogEntry } from "@tidebound/bart-math";
import { ChevronDown, ChevronUp, MapPin } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";

import { RideReceiptCard } from "@/components/transit/RideReceiptCard";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { Button, ButtonLink } from "@/components/ui/Button";
import { ChangedValue } from "@/components/ui/ChangedValue";
import { LineTag } from "@/components/ui/LineTag";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { StationPicker } from "@/components/ui/StationPicker";
import { useActiveTrip } from "@/lib/active-trip";
import { getStationName, lineById } from "@/lib/bart-static";
import { formatClockTime, formatDelay, formatTransferCue } from "@/lib/format";
import { useClockNowMs, usePreferences } from "@/lib/preferences";
import {
  readRideLogbook,
  removeRideLogEntry,
  subscribeRideLogbook,
  upsertRideLogEntry,
} from "@/lib/ride-log-storage";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";

import styles from "./ActiveTripView.module.css";

function formatCountdownMin(deltaSec: number): string {
  const min = Math.round(deltaSec / 60);
  if (min <= 0) return "Now";
  if (min === 1) return "In 1 min";
  return `In ${min} min`;
}

export function ActiveTripView() {
  const router = useRouter();
  const alarmSwitchId = useId();
  const {
    hydrated,
    activeTrip,
    changedFields,
    changeTriggerKey,
    upcomingStops,
    isEstimated,
    activeDisruption,
    markBoarded,
    undoBoarded,
    markMissed,
    undoMissed,
    skipTrain,
    undoTransfer,
    markArrived,
    markMissedStop,
    changeDestination,
    replanAroundDisruption,
    toggleAutoAlarm,
    endTrip,
    dismissCompleted,
  } = useActiveTrip();
  const { defaultAlarmLeadMin, notificationPrefs, showToast } = usePreferences();
  const nowMs = useClockNowMs();

  const [stopsExpanded, setStopsExpanded] = useState(false);
  const [changeDestOpen, setChangeDestOpen] = useState(false);
  const [pickedDest, setPickedDest] = useState<StationId | null>(null);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedReceipt, setSavedReceipt] = useState<RideLogEntry | null>(null);

  const savedReceiptId = activeTrip?.savedReceiptId ?? null;
  useEffect(() => {
    if (!savedReceiptId) {
      setSavedReceipt(null);
      return;
    }
    const sync = () => {
      const found = readRideLogbook().find((e) => e.id === savedReceiptId) ?? null;
      setSavedReceipt(found);
    };
    sync();
    return subscribeRideLogbook(sync);
  }, [savedReceiptId]);

  if (!hydrated) {
    return (
      <div className={`container ${styles.page}`}>
        <p className="type-body" style={{ color: "var(--text-2)" }}>
          Loading active trip...
        </p>
      </div>
    );
  }

  if (!activeTrip) {
    return (
      <div className={`container ${styles.page}`}>
        <div className={styles.emptyBox}>
          <h1 className="type-title">No active trip</h1>
          <p className="type-body" style={{ color: "var(--text-2)" }}>
            Pick a route in Plan and tap Start trip for live leg check-ins, automatic delay
            replanning, and exit alarms.
          </p>
          <div className={styles.emptyActions}>
            <ButtonLink href="/plan" variant="primary">
              Plan a trip
            </ButtonLink>
            <ButtonLink href="/plan/logbook" variant="secondary">
              View logbook
            </ButtonLink>
          </div>
        </div>
      </div>
    );
  }

  const nowSec = SAMPLE_DATA_ONLY
    ? MOCK_NOW_SEC
    : nowMs > 0
      ? toServiceClock(new Date(nowMs)).timeSec
      : null;
  const effectiveNowMs = nowMs > 0 ? nowMs : Date.now();
  const prefix = isEstimated ? "~" : "";

  const originName = getStationName(activeTrip.originStationId);
  const destName = getStationName(activeTrip.destinationStationId);
  const legIdx = Math.min(
    Math.max(0, activeTrip.activeLegIndex),
    Math.max(0, activeTrip.itinerary.legs.length - 1),
  );
  const activeLeg = activeTrip.itinerary.legs[legIdx];
  const isFinalLeg = legIdx >= activeTrip.itinerary.legs.length - 1;
  const activeLine = activeLeg ? lineById.get(activeLeg.lineId) : undefined;
  const isBusLeg = activeLine?.kind === "bus";

  const canUndoWindow =
    activeTrip.undoDeadlineMs != null && effectiveNowMs <= activeTrip.undoDeadlineMs;
  const hasBoardedAnyLeg =
    activeTrip.completedLegs.length > 0 ||
    activeTrip.progress === "BOARDED" ||
    activeTrip.progress === "ARRIVAL_PROMPT" ||
    activeTrip.progress === "ARRIVED" ||
    activeTrip.progress === "LIKELY_ARRIVED";

  if (activeTrip.planStatus === "COMPLETED") {
    const isLikely = activeTrip.progress === "LIKELY_ARRIVED";
    const fallbackLegs =
      activeTrip.completedLegs.length > 0
        ? activeTrip.completedLegs
        : activeTrip.itinerary.legs.map((leg) => ({
            lineId: leg.lineId,
            routeId: leg.routeId,
            tripId: leg.tripId,
            headsign: leg.headsign,
            originStationId: leg.originStationId,
            destinationStationId: leg.destinationStationId,
            scheduledDepartureSec: leg.scheduledDepartureSec,
            actualDepartureSec: leg.departureSec,
            scheduledArrivalSec: leg.scheduledArrivalSec,
            actualArrivalSec: leg.arrivalSec,
            departureDelaySec: leg.departureDelaySec,
            arrivalDelaySec: leg.arrivalDelaySec,
            stopCount: leg.stopCount,
            intermediateStationIds: [],
            distanceM: 0,
          }));
    const firstLeg = fallbackLegs[0];
    const lastLeg = fallbackLegs[fallbackLegs.length - 1];
    const fallbackDuration =
      firstLeg && lastLeg
        ? Math.max(0, lastLeg.actualArrivalSec - firstLeg.actualDepartureSec)
        : activeTrip.itinerary.durationSec;
    const fallbackDistanceM = fallbackLegs.reduce((sum, l) => sum + l.distanceM, 0);
    const baselineSchedArr =
      activeTrip.initialScheduledArrivalSec ?? lastLeg?.scheduledArrivalSec ?? 0;
    const fallbackDelaySec = lastLeg ? lastLeg.actualArrivalSec - baselineSchedArr : 0;

    const receiptEntry: RideLogEntry = savedReceipt ?? {
      id: activeTrip.savedReceiptId ?? `solo:${activeTrip.id}`,
      version: 1,
      mode: "solo",
      serviceDate: activeTrip.serviceDate,
      startedAtMs: activeTrip.startedAtMs,
      completedAtMs: activeTrip.progressUpdatedAtMs,
      originStationId: firstLeg?.originStationId ?? activeTrip.originStationId,
      destinationStationId: lastLeg?.destinationStationId ?? activeTrip.destinationStationId,
      legs: fallbackLegs,
      totalDistanceM: fallbackDistanceM,
      totalDurationSec: fallbackDuration,
      totalDelaySec: fallbackDelaySec,
      transferCount: Math.max(0, fallbackLegs.length - 1),
      fareCents: activeTrip.itinerary.fareCents,
      fareCategory: activeTrip.fareCategory,
      completionKind: isLikely ? "likely-arrived" : "arrived",
      source: "web-manual",
    };

    const handleRemoveReceipt = () => {
      if (!savedReceipt) return;
      const snapshot = savedReceipt;
      removeRideLogEntry(snapshot.id);
      setSavedReceipt(null);
      showToast("Removed from logbook", {
        actionLabel: "Undo",
        onAction: () => {
          upsertRideLogEntry(snapshot);
          setSavedReceipt(snapshot);
        },
      });
    };

    return (
      <div className={`container ${styles.page}`}>
        <RideReceiptCard
          entry={receiptEntry}
          variant="completed"
          savedToLogbook={Boolean(savedReceipt)}
          canMissedStopUndo={canUndoWindow}
          busy={busy}
          onPlanReturn={() => {
            const href = `/plan?from=${activeTrip.destinationStationId}&to=${activeTrip.originStationId}&mode=now`;
            dismissCompleted();
            router.push(href);
          }}
          onDone={dismissCompleted}
          onRemove={savedReceipt ? handleRemoveReceipt : undefined}
          onMissedStop={async () => {
            setBusy(true);
            try {
              await markMissedStop();
            } finally {
              setBusy(false);
            }
          }}
        />
      </div>
    );
  }

  const statusTone =
    activeTrip.planStatus === "NO_SERVICE_REMAINING" ||
    activeTrip.planStatus === "BROKEN" ||
    activeTrip.progress === "MISSED_STOP"
      ? "critical"
      : activeTrip.planStatus === "ADJUSTED" || activeTrip.progress === "ASSUMED_MISSED"
        ? "attention"
        : "fine";

  const statusLabel =
    activeTrip.planStatus === "NO_SERVICE_REMAINING"
      ? "No service remaining"
      : activeTrip.planStatus === "BROKEN"
        ? "Plan broken"
        : activeTrip.progress === "MISSED_STOP"
          ? "Missed stop"
          : activeTrip.progress === "ASSUMED_MISSED"
            ? "Check boarding"
            : activeTrip.planStatus === "ADJUSTED"
              ? "Adjusted"
              : "On track";

  const filteredUpcomingStops = activeLeg
    ? upcomingStops.filter((s) => {
        if (s.stopIndex !== undefined) {
          return s.stopIndex <= activeLeg.destinationStopIndex;
        }
        return true;
      })
    : upcomingStops;

  const canRollbackAfterMiss =
    activeTrip.assumedMissedTripId != null &&
    activeTrip.rollbackItinerary != null &&
    canUndoWindow;

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <h1 className="type-title">
            {originName} → {destName}
          </h1>
          <span className={`type-small-strong ${styles.statusPill}`}>
            <SignalGlyph tone={statusTone} size={8} />
            <span>{statusLabel}</span>
          </span>
        </div>
        {(activeTrip.lastChangeSummary || isEstimated) && (
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            {activeTrip.lastChangeSummary}
            {activeTrip.lastChangeSummary && isEstimated ? " · " : ""}
            {isEstimated ? "Offline estimate (~)" : ""}
          </p>
        )}
      </header>

      {/* Emergency no-service disruption banner (§5 #3) */}
      {activeDisruption && activeTrip.progress !== "BOARDED" && (
        <section
          className={`${styles.banner} ${styles.bannerCritical}`}
          role="alert"
          aria-label="Service disruption"
        >
          <div className={styles.bannerTitle}>
            <SignalGlyph tone="critical" shape="triangle" size={11} />
            <span className="type-small-strong">
              No service reported on {lineById.get(activeDisruption.lineId)?.name ?? activeDisruption.lineId}
            </span>
          </div>
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            {activeDisruption.busBridge
              ? "A bus bridge is operating on this closed stretch."
              : "A line closure affects your planned route."}
          </p>
          <div className={styles.bannerActions}>
            <Button
              variant="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await replanAroundDisruption();
                } finally {
                  setBusy(false);
                }
              }}
            >
              Replan around closure
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setPickedDest(activeTrip.destinationStationId);
                setChangeDestOpen(true);
              }}
            >
              Change destination
            </Button>
          </div>
        </section>
      )}

      {/* ASSUMED_MISSED 75s grace banner (§2.4) */}
      {activeTrip.progress === "ASSUMED_MISSED" && activeLeg && (
        <section
          className={`${styles.banner} ${styles.bannerAttention}`}
          role="alert"
          aria-label="Did you miss your train"
        >
          <div className={styles.bannerTitle}>
            <SignalGlyph tone="attention" size={9} />
            <span className="type-small-strong">
              Did you miss the {formatClockTime(activeLeg.departureSec)} train? Assuming missed —
              next train ready.
            </span>
          </div>
          <div className={styles.bannerActions}>
            <Button variant="primary" onClick={undoMissed}>
              I actually made it
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await markMissed();
                } finally {
                  setBusy(false);
                }
              }}
            >
              Switch to next train
            </Button>
          </div>
        </section>
      )}

      {/* Post-switch 5-min "I actually made it" undo bar */}
      {activeTrip.progress !== "ASSUMED_MISSED" && canRollbackAfterMiss && (
        <section className={styles.banner} role="status">
          <div className={styles.bannerActions}>
            <span className="type-small" style={{ color: "var(--text-2)" }}>
              Switched to the next train.
            </span>
            <Button variant="quiet" onClick={undoMissed}>
              I actually made it
            </Button>
          </div>
        </section>
      )}

      {/* MISSED_STOP recovery card (§2.4) */}
      {activeTrip.progress === "MISSED_STOP" && (
        <section
          className={`${styles.banner} ${styles.bannerCritical}`}
          role="alert"
          aria-label="Missed stop recovery"
        >
          <div className={styles.bannerTitle}>
            <SignalGlyph tone="critical" size={9} />
            <span className="type-small-strong">Missed your stop</span>
          </div>
          {activeTrip.missedStopRecovery ? (
            <p className="type-body">
              Get off at{" "}
              <strong>{getStationName(activeTrip.missedStopRecovery.overshootStationId)}</strong>{" "}
              &amp; catch{" "}
              <strong>
                {lineById.get(activeTrip.missedStopRecovery.returnLineId)?.name ??
                  activeTrip.missedStopRecovery.returnLineId}
              </strong>{" "}
              (Platform {activeTrip.missedStopRecovery.returnPlatformCode}) at{" "}
              <span className="tnum">
                {prefix}
                {formatClockTime(activeTrip.missedStopRecovery.departureSec)}
              </span>{" "}
              back to{" "}
              <strong>{getStationName(activeTrip.missedStopRecovery.targetStationId)}</strong>.
            </p>
          ) : (
            <p className="type-body" style={{ color: "var(--text-2)" }}>
              Exit at the next stop and board a return train back to {destName}.
            </p>
          )}
          <div className={styles.bannerActions}>
            <Button
              variant="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await markArrived();
                } finally {
                  setBusy(false);
                }
              }}
            >
              Arrived at {destName}
            </Button>
          </div>
        </section>
      )}

      {/* NO_SERVICE_REMAINING card (§2.3) */}
      {activeTrip.planStatus === "NO_SERVICE_REMAINING" && (
        <section className={`${styles.banner} ${styles.bannerCritical}`} role="alert">
          <div className={styles.bannerTitle}>
            <SignalGlyph tone="critical" size={9} />
            <span className="type-small-strong">No remaining trains today</span>
          </div>
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            {activeTrip.nextServiceSec != null
              ? `Next scheduled train departs around ${formatClockTime(activeTrip.nextServiceSec)}.`
              : "No replacement trains found for this route tonight."}
          </p>
        </section>
      )}

      {/* Active leg hero card */}
      {activeLeg && activeTrip.planStatus !== "NO_SERVICE_REMAINING" && (
        <section className={styles.heroCard} aria-label="Current leg">
          <div className={styles.heroTop}>
            <div className={styles.heroLineRow}>
              <LineTag lineId={activeLeg.lineId} variant="full" />
              <span className="type-subheading">
                {isBusLeg ? "Bus bridge" : `Toward ${activeLeg.headsign}`}
              </span>
            </div>
            <ChangedValue
              changed={Boolean(changedFields.platform)}
              triggerKey={changeTriggerKey}
              className="type-small-strong tnum"
            >
              Platform {activeLeg.originPlatformCode}
            </ChangedValue>
          </div>

          {activeTrip.progress === "WAITING" ||
          activeTrip.progress === "BOARDING_PROMPT" ||
          activeTrip.progress === "ASSUMED_MISSED" ||
          activeTrip.progress === "MISSED" ? (
            <>
              <div className={styles.heroTimingRow}>
                <span className="type-body-strong">
                  {legIdx > 0
                    ? `Change to ${activeLine?.name ?? activeLeg.lineId} at ${getStationName(activeLeg.originStationId)}`
                    : `Board at ${getStationName(activeLeg.originStationId)}`}
                </span>
                <ChangedValue
                  changed={Boolean(changedFields.departureTime)}
                  triggerKey={changeTriggerKey}
                  className="type-heading tnum"
                >
                  {nowSec !== null ? `${formatCountdownMin(activeLeg.departureSec - nowSec)} · ` : ""}
                  {prefix}
                  {formatClockTime(activeLeg.departureSec)}
                </ChangedValue>
              </div>

              <div className={styles.quietRow}>
                {formatDelay(activeLeg.departureDelaySec) && (
                  <span className="type-small" style={{ color: "var(--signal-attention)" }}>
                    {formatDelay(activeLeg.departureDelaySec)}
                  </span>
                )}
                {isBusLeg && (
                  <span className="type-small" style={{ color: "var(--text-2)" }}>
                    Bus bridge · scheduled time
                  </span>
                )}
                <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                  Exit {getStationName(activeLeg.destinationStationId)} at {prefix}
                  {formatClockTime(activeLeg.arrivalSec)}
                </span>
              </div>

              <div className={styles.actionsRow}>
                {activeTrip.progress === "BOARDING_PROMPT" ? (
                  <>
                    <Button variant="primary" mobileLarge onClick={markBoarded}>
                      Boarded
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await markMissed();
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Missed
                    </Button>
                  </>
                ) : activeTrip.progress === "WAITING" ? (
                  <>
                    <Button variant="secondary" onClick={markBoarded}>
                      Boarded
                    </Button>
                    <Button
                      variant="quiet"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await skipTrain();
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Skip this train
                    </Button>
                  </>
                ) : null}
              </div>

              {/* Post-transfer 5-min undo & overshoot links (§2.4) */}
              {legIdx > 0 && activeTrip.previousBoardedTripId && canUndoWindow && (
                <div className={styles.quietRow}>
                  <Button variant="quiet" onClick={undoTransfer}>
                    Still on the first train?
                  </Button>
                  <Button
                    variant="quiet"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await markMissedStop();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Missed transfer stop
                  </Button>
                </div>
              )}
            </>
          ) : (
            /* BOARDED / ARRIVAL_PROMPT */
            <>
              <div className={styles.heroTimingRow}>
                <span className="type-body-strong">
                  {isFinalLeg
                    ? `Exit at ${getStationName(activeLeg.destinationStationId)}`
                    : `Transfer at ${getStationName(activeLeg.destinationStationId)}`}
                </span>
                <ChangedValue
                  changed={Boolean(changedFields.arrivalTime)}
                  triggerKey={changeTriggerKey}
                  className="type-heading tnum"
                >
                  {nowSec !== null ? `${formatCountdownMin(activeLeg.arrivalSec - nowSec)} · ` : ""}
                  {prefix}
                  {formatClockTime(activeLeg.arrivalSec)}
                </ChangedValue>
              </div>

              {/* Live progress strip */}
              <div className={styles.liveStrip}>
                <p className="type-small tnum" style={{ color: "var(--text-1)" }}>
                  On {activeLine?.name ?? activeLeg.lineId} train toward {activeLeg.headsign}
                  {activeTrip.liveTrainStatus
                    ? ` · Next: ${getStationName(activeTrip.liveTrainStatus.nextStationId)} (${formatCountdownMin(activeTrip.liveTrainStatus.etaNextSec)})`
                    : ""}
                  {activeTrip.liveTrainStatus?.delaySec
                    ? ` (${formatDelay(activeTrip.liveTrainStatus.delaySec) ?? "on time"})`
                    : ""}
                  {activeTrip.liveTrainStatus?.trainLength
                    ? ` · ${activeTrip.liveTrainStatus.trainLength}-car`
                    : ""}
                </p>

                {filteredUpcomingStops.length > 0 && (
                  <div>
                    <button
                      type="button"
                      className={`type-small ${styles.stopsToggle}`}
                      aria-expanded={stopsExpanded}
                      onClick={() => setStopsExpanded((v) => !v)}
                    >
                      <span>
                        {stopsExpanded ? "Hide" : "Show"} upcoming stops (
                        {filteredUpcomingStops.length})
                      </span>
                      {stopsExpanded ? (
                        <ChevronUp size={15} strokeWidth={1.5} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={15} strokeWidth={1.5} aria-hidden="true" />
                      )}
                    </button>
                    {stopsExpanded && (
                      <ul className={styles.stopsList}>
                        {filteredUpcomingStops.map((stop) => (
                          <li key={`${stop.stationId}-${stop.arrivalSec}`} className={styles.stopItem}>
                            <span className="type-small">
                              {getStationName(stop.stationId)}
                              {stop.skipped ? " (skipped)" : ""}
                            </span>
                            <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                              {prefix}
                              {formatClockTime(stop.arrivalSec)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {activeTrip.progress === "ARRIVAL_PROMPT" && isFinalLeg && (
                <div className={styles.actionsRow}>
                  <Button
                    variant="primary"
                    mobileLarge
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await markArrived();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Arrived at {destName}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await markMissedStop();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Missed stop
                  </Button>
                </div>
              )}

              <div className={styles.quietRow}>
                {canUndoWindow && (
                  <Button variant="quiet" onClick={undoBoarded}>
                    Not on this train?
                  </Button>
                )}
                {activeTrip.progress === "BOARDED" && isFinalLeg && (
                  <Button
                    variant="quiet"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await markArrived();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Mark arrived
                  </Button>
                )}
                <Link href="/map" className="type-small-strong hairline-link">
                  <MapPin size={13} strokeWidth={1.75} style={{ display: "inline", verticalAlign: "-2px", marginRight: "4px" }} aria-hidden="true" />
                  Track on map
                </Link>
              </div>
            </>
          )}
        </section>
      )}

      {/* Multi-leg overview */}
      {activeTrip.itinerary.legs.length > 1 && (
        <section className={styles.sectionCard} aria-label="Trip legs">
          <h2 className="type-small-strong" style={{ color: "var(--text-2)" }}>
            Journey legs
          </h2>
          <ol className={styles.legsList}>
            {activeTrip.itinerary.legs.map((leg, i) => {
              const xfer = activeTrip.itinerary.transfers[i];
              const cue = xfer ? formatTransferCue(xfer) : null;
              return (
                <li
                  key={`${leg.tripId}-${i}`}
                  className={`${styles.legRow} ${i === legIdx ? styles.legRowActive : styles.legRowMuted}`}
                >
                  <div className={styles.heroLineRow}>
                    <LineTag lineId={leg.lineId} variant="bar" />
                    <span className="type-small-strong">
                      {getStationName(leg.originStationId)} →{" "}
                      {getStationName(leg.destinationStationId)}
                    </span>
                  </div>
                  <span className="type-small tnum">
                    {prefix}
                    {formatClockTime(leg.departureSec)} – {prefix}
                    {formatClockTime(leg.arrivalSec)}
                    {cue ? ` · ${cue.text}` : ""}
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {/* Auto stop alarm & pre-boarding push toggle (§2.5) */}
      <section className={styles.sectionCard} aria-label="Trip alerts">
        <div className={styles.alarmRow}>
          <div className={styles.alarmMeta}>
            <label htmlFor={alarmSwitchId} className="type-body-strong">
              Auto stop alarm
            </label>
            <span className="type-small" style={{ color: "var(--text-2)" }}>
              Boarding (10 min) &amp; exit ({defaultAlarmLeadMin} min) alerts
              {(!notificationPrefs.enabled || !notificationPrefs.stopAlarms) && (
                <>
                  {" · "}
                  <Link href="/settings#notifications" className="hairline-link">
                    Alerts disabled · Settings
                  </Link>
                </>
              )}
            </span>
          </div>
          <button
            id={alarmSwitchId}
            type="button"
            role="switch"
            aria-checked={activeTrip.autoAlarmEnabled}
            aria-label="Auto stop alarm"
            className={styles.switchBtn}
            onClick={() => toggleAutoAlarm()}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
      </section>

      {/* Mid-trip footer controls */}
      {endConfirmOpen ? (
        <div className={styles.confirmBox} role="region" aria-label="End trip confirmation">
          <p className="type-small-strong">
            {hasBoardedAnyLeg
              ? "Save partial ride to logbook?"
              : "End and discard this trip?"}
          </p>
          <div className={styles.bannerActions}>
            {hasBoardedAnyLeg && (
              <Button
                variant="primary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await endTrip({ savePartial: true });
                    setEndConfirmOpen(false);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Save &amp; end
              </Button>
            )}
            <Button
              variant={hasBoardedAnyLeg ? "secondary" : "primary"}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await endTrip({ savePartial: false });
                  setEndConfirmOpen(false);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Discard trip
            </Button>
            <Button variant="quiet" onClick={() => setEndConfirmOpen(false)}>
              Keep riding
            </Button>
          </div>
        </div>
      ) : (
        <div className={styles.footerActions}>
          <Button
            variant="secondary"
            onClick={() => {
              setPickedDest(activeTrip.destinationStationId);
              setChangeDestOpen(true);
            }}
          >
            Change destination
          </Button>
          <Button variant="quiet" onClick={() => setEndConfirmOpen(true)}>
            End trip
          </Button>
        </div>
      )}

      <BottomSheet
        open={changeDestOpen}
        onClose={() => setChangeDestOpen(false)}
        title="Change destination"
        footer={
          <Button
            variant="primary"
            mobileLarge
            disabled={
              busy || !pickedDest || pickedDest === activeTrip.destinationStationId
            }
            onClick={async () => {
              if (!pickedDest) return;
              setBusy(true);
              try {
                await changeDestination(pickedDest);
                setChangeDestOpen(false);
              } finally {
                setBusy(false);
              }
            }}
          >
            Update destination
          </Button>
        }
      >
        <StationPicker
          label="New destination"
          value={pickedDest}
          excludeStationIds={[activeTrip.originStationId]}
          onSelect={(id) => setPickedDest(id)}
        />
      </BottomSheet>
    </div>
  );
}
