"use client";

import { Accessibility } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { SignalGlyph } from "@/components/ui/SignalGlyph";
import { getStationName } from "@/lib/bart-static";
import { formatEpochClockTime, isGenericAlertHeader } from "@/lib/format";
import type { ServiceAlert } from "@/lib/types";

import styles from "./AlertCard.module.css";

export function AlertCard({ alert }: { alert: ServiceAlert }) {
  const [expanded, setExpanded] = useState(false);

  const period = alert.activePeriods[0];
  let periodText = "";
  if (period?.endEpochSec) {
    periodText = `Until ${formatEpochClockTime(period.endEpochSec * 1000)}`;
  } else if (period?.startEpochSec) {
    periodText = `Since ${formatEpochClockTime(period.startEpochSec * 1000)}`;
  }

  return (
    <article id={alert.id} className={styles.card}>
      <div className={styles.headerRow}>
        <span className={styles.iconSlot} aria-hidden="true">
          {alert.source === "elevator" ? (
            <Accessibility size={18} strokeWidth={1.5} />
          ) : (
            <SignalGlyph tone="muted" shape="triangle" size={11} />
          )}
        </span>
        <h2 className="type-body-strong">
          {isGenericAlertHeader(alert.header) ? "Service advisory" : alert.header}
        </h2>
      </div>

      <p className={`type-small ${styles.description} ${expanded ? "" : styles.clamped}`}>
        {alert.description}
      </p>

      {alert.description.length > 120 && (
        <div>
          <Button
            variant="quiet"
            onClick={() => setExpanded((v) => !v)}
            style={{ paddingInline: 0, minHeight: "30px" }}
          >
            {expanded ? "Show less" : "Show more"}
          </Button>
        </div>
      )}

      {(alert.affectedLineIds.length > 0 || alert.affectedStationIds.length > 0) && (
        <div className={styles.metaRow}>
          {alert.affectedLineIds.map((lineId) => (
            <LineTag key={lineId} lineId={lineId} variant="full" />
          ))}
          {alert.affectedStationIds.map((stationId) => (
            <Link
              key={stationId}
              href={`/stations/${stationId}`}
              className="type-small hairline-link"
            >
              {getStationName(stationId)}
            </Link>
          ))}
        </div>
      )}

      <div className={styles.footerRow}>
        {periodText && (
          <span className="type-small tnum" style={{ color: "var(--text-3)" }}>
            {periodText}
          </span>
        )}
        {alert.url && (
          <a href={alert.url} target="_blank" rel="noreferrer" className="type-small hairline-link">
            Official notice
          </a>
        )}
      </div>
    </article>
  );
}
