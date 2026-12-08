"use client";

import type { Station } from "@tidebound/bart-data";
import { toServiceClock } from "@tidebound/bart-math";
import { EMPTY_COPY } from "@tidebound/bart-ui";
import { Accessibility, Bookmark, Check, Clock, Route } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import { AlertCard } from "@/components/transit/AlertCard";
import { DepartureBoard } from "@/components/transit/DepartureBoard";
import { Button } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { lineById } from "@/lib/bart-static";
import type { PlatformLineUsage, StationTimetableGroup } from "@/lib/bart-timetable";
import { formatClockTime } from "@/lib/format";
import { useLiveData } from "@/lib/live-data";
import { SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import {
  readSpaSlice,
  resolveStationDetailSelection,
  subscribeSpaStateReset,
  writeSpaSlice,
} from "@/lib/page-state";
import { useClockNowMs, usePreferences } from "@/lib/preferences";

import styles from "./StationDetailView.module.css";

export function StationDetailView({
  station,
  platforms,
  timetableGroups,
}: {
  station: Station;
  platforms: readonly PlatformLineUsage[];
  timetableGroups: readonly StationTimetableGroup[];
}) {
  const { hydrated, isStationSaved, toggleSavedStation } = usePreferences();
  const { alerts } = useLiveData();
  const nowMs = useClockNowMs();

  const saved = hydrated && isStationSaved(station.id);
  const railLineIds = station.lines.filter((lid) => lineById.get(lid)?.kind === "rail");

  const elevatorOutages = useMemo(
    () =>
      alerts.filter((a) => a.source === "elevator" && a.affectedStationIds.includes(station.id)),
    [alerts, station.id],
  );

  const currentHour =
    SAMPLE_DATA_ONLY || nowMs <= 0
      ? 17
      : Math.floor(toServiceClock(new Date(nowMs)).timeSec / 3600);

  const destKey = (d: { headsign: string; lineId: string }) => `${d.headsign}::${d.lineId}`;

  const [dayType, setDayType] = useState<"weekday" | "saturday" | "sunday">(
    timetableGroups[0]?.dayType ?? "weekday",
  );
  const currentGroup = timetableGroups.find((g) => g.dayType === dayType) ?? timetableGroups[0];
  const [selectedDestKey, setSelectedDestKey] = useState<string>(
    currentGroup?.destinations[0] ? destKey(currentGroup.destinations[0]) : "",
  );
  const [stateRestored, setStateRestored] = useState(false);

  useEffect(() => {
    const saved = readSpaSlice("stationDetail")?.byStationId?.[station.id];
    const resolved = resolveStationDetailSelection(saved, timetableGroups);
    setDayType(resolved.dayType);
    setSelectedDestKey(resolved.selectedDestKey);
    setStateRestored(true);
  }, [station.id, timetableGroups]);

  useEffect(() => {
    if (!stateRestored) return;
    const prev = readSpaSlice("stationDetail")?.byStationId ?? {};
    writeSpaSlice("stationDetail", {
      byStationId: {
        ...prev,
        [station.id]: { dayType, selectedDestKey },
      },
    });
  }, [dayType, selectedDestKey, stateRestored, station.id]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        const defaults = resolveStationDetailSelection(null, timetableGroups);
        setDayType(defaults.dayType);
        setSelectedDestKey(defaults.selectedDestKey);
      }),
    [timetableGroups],
  );

  const activeDest =
    currentGroup?.destinations.find((d) => destKey(d) === selectedDestKey) ??
    currentGroup?.destinations[0];

  const dayOptions = timetableGroups.map((g) => ({
    value: g.dayType,
    label: g.label,
  }));

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <div className={styles.titleBlock}>
            <h1 className={styles.stationHeading}>{station.name}</h1>
            <div className={styles.lineTagsRow}>
              {railLineIds.map((lid) => (
                <LineTag key={lid} lineId={lid} variant="full" />
              ))}
            </div>
            {elevatorOutages.length > 0 && (
              <Link
                href={`/alerts?station=${station.id}&type=elevator`}
                className={styles.elevatorHeaderLink}
              >
                <Accessibility size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="type-small">Elevator out at {station.name}</span>
              </Link>
            )}
          </div>

          <Button
            variant="secondary"
            className={styles.desktopSaveBtn}
            onClick={() => toggleSavedStation(station.id)}
          >
            {saved ? "Saved" : "Save station"}
          </Button>
        </div>

        <div className={styles.mobileHeaderFooter}>
          <Link href={`/plan?from=${station.id}`} className={styles.mobilePillAction}>
            <Route size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Plan trip from here</span>
          </Link>
          <a href="#station-timetable" className={styles.mobilePillAction}>
            <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Timetable</span>
          </a>
          <button
            type="button"
            className={`${styles.mobileSaveBtn} ${saved ? styles.mobileSaveBtnSaved : ""}`}
            aria-pressed={saved}
            onClick={() => toggleSavedStation(station.id)}
          >
            {saved ? (
              <Check size={14} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span>{saved ? "Saved" : "Save"}</span>
          </button>
        </div>
      </header>

      <div className={styles.sectionsStack}>
        {/* 1. Departures */}
        <section
          className={`${styles.sectionCard} ${styles.departuresSection}`}
          aria-label="Departures"
        >
          <h2 className="type-subheading">Departures</h2>
          <DepartureBoard stationId={station.id} hideElevatorBanner />
        </section>

        {/* 2. Elevators and escalators */}
        <section className={styles.sectionCard} aria-label="Elevators and escalators">
          <h2 className="type-subheading">Elevators and escalators</h2>
          {elevatorOutages.length === 0 ? (
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              {EMPTY_COPY.noElevatorOutages}
            </p>
          ) : (
            <div className={styles.outagesStack}>
              {elevatorOutages.map((alert) => (
                <AlertCard key={alert.id} alert={alert} />
              ))}
            </div>
          )}
        </section>

        {/* 3. Timetable (static from bart-data) */}
        <section
          id="station-timetable"
          className={`${styles.sectionCard} ${styles.timetableAnchor}`}
          aria-label="Timetable"
        >
          <div className={styles.timetableControls}>
            <h2 className="type-subheading">Timetable</h2>
            <div className={styles.timetableFilters}>
              {dayOptions.length > 0 && (
                <SegmentedControl
                  ariaLabel="Timetable service day"
                  options={dayOptions}
                  value={dayType}
                  onChange={(val) => {
                    const nextDay = val as "weekday" | "saturday" | "sunday";
                    setDayType(nextDay);
                    const nextGroup = timetableGroups.find((g) => g.dayType === nextDay);
                    if (nextGroup?.destinations[0]) {
                      setSelectedDestKey(destKey(nextGroup.destinations[0]));
                    }
                  }}
                />
              )}

              {currentGroup && currentGroup.destinations.length > 0 && (
                <select
                  aria-label="Timetable destination"
                  className={styles.select}
                  value={activeDest ? destKey(activeDest) : ""}
                  onChange={(e) => setSelectedDestKey(e.target.value)}
                >
                  {currentGroup.destinations.map((dest) => {
                    const key = destKey(dest);
                    return (
                      <option key={key} value={key}>
                        Toward {dest.headsign} ({lineById.get(dest.lineId)?.name ?? dest.lineId})
                      </option>
                    );
                  })}
                </select>
              )}
            </div>
          </div>

          {activeDest ? (
            <div className={styles.timetableGrid}>
              {activeDest.timesSec.map((sec, idx) => {
                const highlight = sec >= currentHour * 3600 && sec < (currentHour + 1) * 3600;
                return (
                  <span
                    key={`${sec}-${idx}`}
                    className={`type-small tnum ${styles.timeCell} ${highlight ? styles.timeCellCurrentHour : ""}`}
                  >
                    {formatClockTime(sec)}
                  </span>
                );
              })}
            </div>
          ) : (
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              No scheduled trips for this service day.
            </p>
          )}
        </section>

        {/* 4. Platforms */}
        <section className={styles.sectionCard} aria-label="Platforms">
          <h2 className="type-subheading">Platforms</h2>
          <div className={styles.platformsList}>
            {platforms.map((p) => (
              <div key={p.stopId} className={styles.platformRow}>
                <span className="type-body-strong tnum">Platform {p.code}</span>
                <div className={styles.platformLines}>
                  {p.lineIds.length > 0 ? (
                    p.lineIds.map((lid) => <LineTag key={lid} lineId={lid} variant="full" />)
                  ) : (
                    <span className="type-small" style={{ color: "var(--text-3)" }}>
                      Special service
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
