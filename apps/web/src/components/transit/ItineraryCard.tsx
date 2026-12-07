"use client";

import { formatCents, type FareCategoryKey, type TripLeg } from "@tidebound/bart-math";
import { getLineCssColor } from "@tidebound/bart-ui";
import { Bell, ChevronDown, ChevronUp } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";

import { Button } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { FARE_CATEGORIES, getStationName, lineById } from "@/lib/bart-static";
import {
  filterRelevantItineraryWarnings,
  formatAlertHeadline,
  formatClockTime,
  formatDelay,
  formatDuration,
} from "@/lib/format";
import type { ItineraryWithWarnings } from "@/lib/types";

import styles from "./ItineraryCard.module.css";

export interface ItineraryCardProps {
  itinerary: ItineraryWithWarnings;
  defaultExpanded?: boolean;
  onSetStopAlarm?: (leg: TripLeg) => void;
}

export function ItineraryCard({
  itinerary,
  defaultExpanded = false,
  onSetStopAlarm,
}: ItineraryCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [faresOpen, setFaresOpen] = useState(false);

  const relevantWarnings = filterRelevantItineraryWarnings(itinerary.warnings);
  const transferLabel =
    itinerary.transferCount === 0
      ? "Direct"
      : itinerary.transferCount === 1
        ? "1 transfer"
        : `${itinerary.transferCount} transfers`;

  const prefix = itinerary.estimated ? "~" : "";

  return (
    <article className={`${styles.card} ${expanded ? styles.cardExpanded : ""}`}>
      <button
        type="button"
        className={styles.headerBtn}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <div className={styles.headerTop}>
          <div className={styles.headerLeft}>
            <span className="type-heading tnum">
              {prefix}
              {formatClockTime(itinerary.departureSec)} – {prefix}
              {formatClockTime(itinerary.arrivalSec)}
            </span>
            <div className={styles.legSummary}>
              <span className={styles.tagsRow}>
                {itinerary.legs.map((leg, i) => (
                  <Fragment key={`${leg.tripId}-${i}`}>
                    <LineTag lineId={leg.lineId} variant="full" />
                  </Fragment>
                ))}
              </span>
              <span className="type-small" style={{ color: "var(--text-2)" }}>
                {transferLabel}
              </span>
            </div>
          </div>

          <div className={styles.headerRight}>
            <span className="type-body-strong tnum">{formatDuration(itinerary.durationSec)}</span>
            <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
              {formatCents(itinerary.fareCents)}
            </span>
          </div>
        </div>

        <span className={styles.chevron} aria-hidden="true">
          {expanded ? (
            <ChevronUp size={18} strokeWidth={1.5} />
          ) : (
            <ChevronDown size={18} strokeWidth={1.5} />
          )}
        </span>
      </button>

      {relevantWarnings.length > 0 && (
        <div className={styles.warningsList}>
          {relevantWarnings.map((alert) => (
            <Link key={alert.id} href={`/alerts#${alert.id}`} className={styles.warningRow}>
              <SignalGlyph tone="muted" shape="triangle" size={10} />
              <span className="type-small">{formatAlertHeadline(alert)}</span>
            </Link>
          ))}
        </div>
      )}

      {expanded && (
        <div className={styles.details}>
          <div className={styles.timeline}>
            {itinerary.legs.map((leg, idx) => {
              const line = lineById.get(leg.lineId);
              const lineColor = line ? getLineCssColor(line.id, line.color) : "var(--text-1)";
              const lineName = line?.name ?? leg.lineId;
              const isBus = lineById.get(leg.lineId)?.kind === "bus";
              const delayLabel = formatDelay(leg.departureDelaySec);
              const transfer = itinerary.transfers[idx];
              const isFirstLeg = idx === 0;
              const isLastLeg = idx === itinerary.legs.length - 1;
              const tightTransfer = transfer && transfer.marginSec < 120;

              return (
                <Fragment key={`${leg.tripId}-${idx}`}>
                  {/* Leg origin row */}
                  <div className={styles.timelineRow}>
                    <div className={styles.nodeCol}>
                      <span
                        className={`${styles.dot} ${isFirstLeg ? styles.dotFilled : styles.dotRing}`}
                      />
                      <span
                        className={`${styles.legStroke} ${isBus ? styles.legStrokeBus : ""}`}
                        style={isBus ? undefined : { backgroundColor: lineColor }}
                      />
                    </div>
                    <div className={styles.stationRow}>
                      <div className={styles.stationInfo}>
                        <span className="type-body-strong tnum">
                          {prefix}
                          {formatClockTime(leg.departureSec)}
                        </span>
                        <span className="type-body-strong">
                          {getStationName(leg.originStationId)}
                        </span>
                      </div>
                      <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                        Platform {leg.originPlatformCode}
                      </span>
                    </div>
                  </div>

                  {/* Leg travel description */}
                  <div className={styles.timelineRow}>
                    <div className={styles.nodeCol}>
                      <span
                        className={`${styles.legStroke} ${isBus ? styles.legStrokeBus : ""}`}
                        style={isBus ? undefined : { backgroundColor: lineColor }}
                      />
                    </div>
                    <div className={styles.legMetaCol}>
                      <p className="type-small" style={{ color: "var(--text-2)" }}>
                        {isBus ? "Bus bridge" : lineName} toward {leg.headsign}, {leg.stopCount}{" "}
                        {leg.stopCount === 1 ? "stop" : "stops"}
                      </p>
                      <div className={styles.legSubMeta}>
                        {delayLabel && (
                          <span className={`type-small ${styles.delayText}`}>{delayLabel}</span>
                        )}
                        {!leg.realtime && (
                          <span className="type-small" style={{ color: "var(--text-3)" }}>
                            Scheduled time
                          </span>
                        )}
                        {onSetStopAlarm && (
                          <Button
                            variant="quiet"
                            className={styles.alarmBtn}
                            onClick={() => onSetStopAlarm(leg)}
                          >
                            <Bell
                              size={13}
                              strokeWidth={1.75}
                              className={styles.alarmIcon}
                              aria-hidden="true"
                            />
                            Set stop alarm
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Leg destination row */}
                  <div className={styles.timelineRow}>
                    <div className={styles.nodeCol}>
                      <span
                        className={`${styles.dot} ${isLastLeg ? styles.dotFilled : styles.dotRing}`}
                      />
                      {transfer && <span className={styles.transferStroke} />}
                    </div>
                    <div className={styles.stationRow}>
                      <div className={styles.stationInfo}>
                        <span className="type-body-strong tnum">
                          {prefix}
                          {formatClockTime(leg.arrivalSec)}
                        </span>
                        <span className="type-body-strong">
                          {getStationName(leg.destinationStationId)}
                        </span>
                      </div>
                      {transfer && (
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          Platform {leg.destinationPlatformCode}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Transfer wait row */}
                  {transfer && (
                    <div className={styles.timelineRow}>
                      <div className={styles.nodeCol}>
                        <span className={styles.transferStroke} />
                      </div>
                      <div className={styles.transferMeta}>
                        <p className="type-small" style={{ color: "var(--text-2)" }}>
                          Change trains. {Math.max(1, Math.round(transfer.waitSec / 60))} min to
                          reach Platform {transfer.toPlatformCode}.
                        </p>
                        {tightTransfer && (
                          <p className={styles.tightTransfer}>
                            <SignalGlyph tone="attention" size={9} />
                            <span
                              className="type-small"
                              style={{ color: "var(--signal-attention)" }}
                            >
                              Tight connection: {Math.max(1, Math.floor(transfer.marginSec / 60))}{" "}
                              min to spare
                            </span>
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>

          {/* Other fares disclosure */}
          <div className={styles.faresFooter}>
            <Button
              variant="quiet"
              className={styles.faresToggle}
              onClick={() => setFaresOpen((v) => !v)}
            >
              {faresOpen ? "Hide other fares" : "Other fares"}
            </Button>

            {faresOpen && (
              <dl className={styles.faresGrid}>
                {FARE_CATEGORIES.map((cat) => {
                  const key = cat.key as FareCategoryKey;
                  const cents = itinerary.allFares[key];
                  return (
                    <div key={cat.key} className={styles.fareItem}>
                      <dt className="type-small" style={{ color: "var(--text-2)" }}>
                        {cat.description}
                      </dt>
                      <dd className="type-small-strong tnum" style={{ margin: 0 }}>
                        {cents !== undefined ? formatCents(cents) : "—"}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
