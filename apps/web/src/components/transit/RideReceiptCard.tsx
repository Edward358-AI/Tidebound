"use client";

import { formatCents, type RideLogEntry } from "@tidebound/bart-math";
import { getLineCssColor } from "@tidebound/bart-ui";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Fragment, useState } from "react";

import { Button, ButtonLink } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { FARE_CATEGORIES, getStationName, lineById } from "@/lib/bart-static";
import { formatClockTime, formatDuration } from "@/lib/format";

import styles from "./RideReceiptCard.module.css";

const METERS_PER_MILE = 1_609.344;

export function formatMiles(meters: number): string {
  const miles = Math.max(0, meters) / METERS_PER_MILE;
  return `${miles.toFixed(1)} mi`;
}

export function formatReceiptDelay(delaySec: number): string {
  const roundedMin = Math.round(delaySec / 60);
  if (roundedMin === 0) return "On time";
  if (roundedMin > 0) return `+${roundedMin} min`;
  return `${Math.abs(roundedMin)} min early`;
}

export function formatServiceDateShort(serviceDate: string): string {
  if (!/^\d{8}$/.test(serviceDate)) return serviceDate;
  const year = Number(serviceDate.slice(0, 4));
  const month = Number(serviceDate.slice(4, 6));
  const day = Number(serviceDate.slice(6, 8));
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export interface RideReceiptCardProps {
  entry: RideLogEntry;
  variant: "completed" | "logbook";
  defaultExpanded?: boolean;
  canMissedStopUndo?: boolean;
  busy?: boolean;
  savedToLogbook?: boolean;
  onPlanReturn?: () => void;
  onDone?: () => void;
  onRemove?: () => void;
  onDelete?: () => void;
  onMissedStop?: () => void;
}

export function RideReceiptCard({
  entry,
  variant,
  defaultExpanded = variant === "completed",
  canMissedStopUndo = false,
  busy = false,
  savedToLogbook = true,
  onPlanReturn,
  onDone,
  onRemove,
  onDelete,
  onMissedStop,
}: RideReceiptCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const originName = getStationName(entry.originStationId);
  const destName = getStationName(entry.destinationStationId);
  const firstLeg = entry.legs[0];
  const lastLeg = entry.legs[entry.legs.length - 1];
  const uniqueLineIds = [...new Set(entry.legs.map((l) => l.lineId))];
  const fareLabel =
    FARE_CATEGORIES.find((c) => c.key === entry.fareCategory)?.description ?? "Clipper";
  const delayText = formatReceiptDelay(entry.totalDelaySec);
  const delayToneColor =
    entry.totalDelaySec > 180
      ? "var(--signal-attention)"
      : entry.totalDelaySec <= 0
        ? "var(--signal-fine)"
        : "var(--text-1)";
  const dateLabel = formatServiceDateShort(entry.serviceDate);
  const clockRange =
    firstLeg && lastLeg
      ? `${formatClockTime(firstLeg.actualDepartureSec)} – ${formatClockTime(lastLeg.actualArrivalSec)}`
      : null;
  const rideAgainHref = `/plan?from=${entry.originStationId}&to=${entry.destinationStationId}&mode=now`;
  const returnTripHref = `/plan?from=${entry.destinationStationId}&to=${entry.originStationId}&mode=now`;

  const renderDetails = () => (
    <>
      <div className={styles.statsGrid} aria-label="Ride statistics">
        <div className={styles.statCell}>
          <span className="type-micro" style={{ color: "var(--text-2)" }}>
            Duration
          </span>
          <span className="type-small-strong tnum">{formatDuration(entry.totalDurationSec)}</span>
        </div>
        <div className={styles.statCell}>
          <span className="type-micro" style={{ color: "var(--text-2)" }}>
            Distance
          </span>
          <span className="type-small-strong tnum">{formatMiles(entry.totalDistanceM)}</span>
        </div>
        <div className={styles.statCell}>
          <span className="type-micro" style={{ color: "var(--text-2)" }}>
            Delay
          </span>
          <span className="type-small-strong tnum" style={{ color: delayToneColor }}>
            {delayText}
          </span>
        </div>
        <div className={styles.statCell}>
          <span className="type-micro" style={{ color: "var(--text-2)" }}>
            Fare ({fareLabel})
          </span>
          <span className="type-small-strong tnum">{formatCents(entry.fareCents)}</span>
        </div>
      </div>

      {entry.legs.length > 0 && (
        <ol className={styles.legList} aria-label="Ride legs">
          {entry.legs.map((leg, idx) => {
            const lineColor = getLineCssColor(
              leg.lineId,
              lineById.get(leg.lineId)?.color ?? "#888888",
            );
            const legOrigin = getStationName(leg.originStationId);
            const legDest = getStationName(leg.destinationStationId);
            const nextLeg = entry.legs[idx + 1];
            return (
              <Fragment key={`${leg.tripId}-${idx}`}>
                <li className={styles.legItem} style={{ borderLeftColor: lineColor }}>
                  <div className={styles.legTop}>
                    <span className={styles.lineBars}>
                      <LineTag lineId={leg.lineId} variant="bar" />
                      <span className="type-small-strong">
                        {legOrigin} → {legDest}
                      </span>
                    </span>
                    <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
                      {formatClockTime(leg.actualDepartureSec)} –{" "}
                      {formatClockTime(leg.actualArrivalSec)}
                    </span>
                  </div>
                  <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
                    Toward {leg.headsign} · {leg.stopCount}{" "}
                    {leg.stopCount === 1 ? "stop" : "stops"} · {formatMiles(leg.distanceM)}
                  </span>
                </li>
                {nextLeg && (
                  <li className={`type-micro ${styles.transferCue}`}>
                    Transfer at {legDest}
                  </li>
                )}
              </Fragment>
            );
          })}
        </ol>
      )}
    </>
  );

  if (variant === "completed") {
    const isLikely = entry.completionKind === "likely-arrived";
    const headingText = isLikely
      ? savedToLogbook
        ? "Likely arrived · saved to logbook"
        : `Likely arrived at ${destName}`
      : `Arrived at ${destName}`;

    return (
      <section className={styles.card} aria-label="Ride receipt">
        <div className={styles.header}>
          <div className={styles.statusRow}>
            <SignalGlyph tone="fine" size={10} />
            <h1 className="type-heading">{headingText}</h1>
          </div>
          <div className={styles.routeRow}>
            <div className={styles.routeMain}>
              <span className="type-subheading">
                {originName} → {destName}
              </span>
              <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                {dateLabel}
                {clockRange ? ` · ${clockRange}` : ""}
              </span>
            </div>
            <div className={styles.lineBars}>
              {uniqueLineIds.map((lineId) => (
                <LineTag key={lineId} lineId={lineId} variant="bar" />
              ))}
            </div>
          </div>
        </div>

        {renderDetails()}

        <div className={styles.actionsRow}>
          {onPlanReturn ? (
            <Button variant="primary" onClick={onPlanReturn}>
              Plan return trip
            </Button>
          ) : (
            <ButtonLink href={returnTripHref} variant="primary">
              Plan return trip
            </ButtonLink>
          )}
          <ButtonLink href="/plan/logbook" variant="secondary">
            View in logbook
          </ButtonLink>
          {onDone && (
            <Button variant="quiet" onClick={onDone}>
              Done
            </Button>
          )}
        </div>

        {((savedToLogbook && onRemove) || (isLikely && canMissedStopUndo && onMissedStop)) && (
          <div className={styles.quietRow}>
            {savedToLogbook && onRemove && (
              <Button variant="quiet" onClick={onRemove}>
                Remove from logbook
              </Button>
            )}
            {isLikely && canMissedStopUndo && onMissedStop && (
              <Button variant="quiet" disabled={busy} onClick={onMissedStop}>
                Actually missed my stop
              </Button>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <article className={styles.card}>
      <button
        type="button"
        className={styles.rowToggle}
        aria-expanded={expanded}
        aria-label={`${originName} to ${destName}, ${dateLabel}`}
        onClick={() => setExpanded((v) => !v)}
      >
        <div className={styles.routeMain}>
          <div className={styles.statusRow}>
            <span className="type-small-strong">
              {originName} → {destName}
            </span>
            {entry.mode === "sync" && <span className={styles.modePill}>Train Sync</span>}
          </div>
          <div className={styles.lineBars}>
            {uniqueLineIds.map((lineId) => (
              <LineTag key={lineId} lineId={lineId} variant="bar" />
            ))}
            <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
              {dateLabel}
              {clockRange ? ` · ${clockRange}` : ""}
            </span>
          </div>
        </div>
        <span className={styles.rowToggleMeta}>
          <span className="type-small tnum">{formatMiles(entry.totalDistanceM)}</span>
          {expanded ? (
            <ChevronUp size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </span>
      </button>

      {expanded && (
        <>
          {renderDetails()}
          <div className={styles.actionsRow}>
            <ButtonLink href={rideAgainHref} variant="secondary">
              Ride again
            </ButtonLink>
            {onDelete && (
              <Button variant="quiet" onClick={onDelete}>
                Delete
              </Button>
            )}
          </div>
        </>
      )}
    </article>
  );
}
