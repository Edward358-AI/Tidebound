"use client";

import type { StationId } from "@tidebound/bart-data";
import { computeLogbookStats, type RideLogEntry } from "@tidebound/bart-math";
import { getLineCssColor } from "@tidebound/bart-ui";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { formatMiles, RideReceiptCard } from "@/components/transit/RideReceiptCard";
import { Button, ButtonLink } from "@/components/ui/Button";
import { FilterChip } from "@/components/ui/FilterChip";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { StationPicker } from "@/components/ui/StationPicker";
import { allStations, lineById, railLines } from "@/lib/bart-static";
import { formatDuration } from "@/lib/format";
import { usePreferences } from "@/lib/preferences";
import {
  readRideLogbook,
  removeRideLogEntry,
  subscribeRideLogbook,
  upsertRideLogEntry,
} from "@/lib/ride-log-storage";
import { removeSyncRideReceipt, restoreSyncRideReceipt } from "@/lib/sync-ride-log";

import styles from "./LogbookView.module.css";

const PLAN_TABS = [
  { value: "plan", label: "Plan" },
  { value: "logbook", label: "Logbook" },
] as const;

const MODE_FILTERS = [
  { value: "all", label: "All" },
  { value: "solo", label: "Solo" },
  { value: "sync", label: "Train Sync" },
] as const;

type ModeFilter = (typeof MODE_FILTERS)[number]["value"];

export function LogbookView() {
  const router = useRouter();
  const { showToast } = usePreferences();

  const [entries, setEntries] = useState<RideLogEntry[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [progressOpen, setProgressOpen] = useState(false);
  const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
  const [lineFilter, setLineFilter] = useState<string | null>(null);
  const [stationFilter, setStationFilter] = useState<StationId | null>(null);

  useEffect(() => {
    const sync = () => setEntries(readRideLogbook());
    sync();
    setHydrated(true);
    return subscribeRideLogbook(sync);
  }, []);

  const stats = useMemo(
    () => computeLogbookStats({ stations: allStations, lines: railLines }, entries),
    [entries],
  );
  const visitedSet = useMemo(() => new Set(stats.visitedStationIds), [stats.visitedStationIds]);

  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      if (modeFilter !== "all" && entry.mode !== modeFilter) return false;
      if (lineFilter && !entry.legs.some((l) => l.lineId === lineFilter)) return false;
      if (stationFilter) {
        const touchesStation =
          entry.originStationId === stationFilter ||
          entry.destinationStationId === stationFilter ||
          entry.legs.some(
            (l) =>
              l.originStationId === stationFilter ||
              l.destinationStationId === stationFilter ||
              l.intermediateStationIds.includes(stationFilter),
          );
        if (!touchesStation) return false;
      }
      return true;
    });
  }, [entries, modeFilter, lineFilter, stationFilter]);

  const handleDelete = (entry: RideLogEntry) => {
    if (entry.mode === "sync") {
      removeSyncRideReceipt(entry.id);
    } else {
      removeRideLogEntry(entry.id);
    }
    setEntries(readRideLogbook());
    showToast("Ride removed", {
      actionLabel: "Undo",
      onAction: () => {
        if (entry.mode === "sync") {
          restoreSyncRideReceipt(entry);
        } else {
          upsertRideLogEntry(entry);
        }
        setEntries(readRideLogbook());
      },
    });
  };

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.topBar}>
        <div className={styles.switcherWrap}>
          <SegmentedControl
            ariaLabel="Plan and logbook views"
            options={PLAN_TABS}
            value="logbook"
            onChange={(val) => {
              if (val === "plan") router.push("/plan");
            }}
          />
        </div>
        <h1 className="type-title">Ride logbook</h1>
      </header>

      {!hydrated ? (
        <p className="type-body" style={{ color: "var(--text-2)" }}>
          Loading logbook...
        </p>
      ) : entries.length === 0 ? (
        <section className={styles.emptyBox} aria-label="Empty ride logbook">
          <p className="type-body" style={{ color: "var(--text-2)" }}>
            No saved rides yet. Plan a trip and tap Start trip to track a ride and build your
            logbook.
          </p>
          <ButtonLink href="/plan" variant="primary">
            Plan a trip
          </ButtonLink>
        </section>
      ) : (
        <>
          <section className={styles.summaryGrid} aria-label="Logbook totals">
            <div className={styles.summaryCard}>
              <span className="type-micro" style={{ color: "var(--text-2)" }}>
                Rides
              </span>
              <span className="type-heading tnum">{stats.rideCount}</span>
            </div>
            <div className={styles.summaryCard}>
              <span className="type-micro" style={{ color: "var(--text-2)" }}>
                Miles
              </span>
              <span className="type-heading tnum">{formatMiles(stats.totalDistanceM)}</span>
            </div>
            <div className={styles.summaryCard}>
              <span className="type-micro" style={{ color: "var(--text-2)" }}>
                Time on BART
              </span>
              <span className="type-heading tnum">{formatDuration(stats.totalDurationSec)}</span>
            </div>
            <div className={styles.summaryCard}>
              <span className="type-micro" style={{ color: "var(--text-2)" }}>
                On-time
              </span>
              <span className="type-heading tnum">{Math.round(stats.onTimeRate * 100)}%</span>
            </div>
            <div className={styles.summaryCard}>
              <span className="type-micro" style={{ color: "var(--text-2)" }}>
                Stations visited
              </span>
              <span className="type-heading tnum">
                {stats.visitedCount} / {stats.totalStations}
              </span>
            </div>
          </section>

          <section className={styles.progressSection} aria-label="Stations and lines progress">
            <button
              type="button"
              className={styles.progressToggle}
              aria-expanded={progressOpen}
              onClick={() => setProgressOpen((v) => !v)}
            >
              <span className="type-subheading">
                Stations &amp; lines ({stats.visitedCount} / {stats.totalStations})
              </span>
              {progressOpen ? (
                <ChevronUp size={18} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronDown size={18} strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>

            {progressOpen && (
              <div className={styles.progressBody}>
                <div className={styles.lineStatsGrid}>
                  {stats.lineStats.map((ls) => {
                    const pct =
                      ls.totalLineStations > 0
                        ? Math.round((ls.visitedStationCount / ls.totalLineStations) * 100)
                        : 0;
                    return (
                      <div key={ls.lineId} className={styles.lineStatRow}>
                        <div className={styles.lineStatTop}>
                          <LineTag lineId={ls.lineId} variant="full" />
                          <span className="type-micro tnum" style={{ color: "var(--text-2)" }}>
                            {ls.ridden
                              ? `${formatMiles(ls.distanceM)} · ${ls.visitedStationCount}/${ls.totalLineStations} stations`
                              : `Not ridden yet · ${ls.visitedStationCount}/${ls.totalLineStations}`}
                          </span>
                        </div>
                        <div className={styles.lineBarTrack}>
                          <div
                            className={styles.lineBarFill}
                            style={{
                              width: `${pct}%`,
                              backgroundColor: getLineCssColor(
                                ls.lineId,
                                lineById.get(ls.lineId)?.color ?? "#888888",
                              ),
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div>
                  <p className="type-small" style={{ color: "var(--text-2)", marginBottom: 8 }}>
                    All {stats.totalStations} stations (boarding, transfers, exits, and
                    pass-throughs count)
                  </p>
                  <div className={styles.stationGrid}>
                    {allStations.map((st) => {
                      const visited = visitedSet.has(st.id);
                      return (
                        <div
                          key={st.id}
                          data-visited={visited ? "true" : "false"}
                          className={`${styles.stationChip} ${visited ? styles.stationChipVisited : ""}`}
                        >
                          <span
                            className={`${styles.stationDot} ${visited ? styles.stationDotVisited : ""}`}
                            aria-hidden="true"
                          />
                          <span className={styles.stationName}>{st.name}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </section>

          <section className={styles.filtersCard} aria-label="Filter saved rides">
            <div className={styles.filterRow}>
              <div className={styles.switcherWrap}>
                <SegmentedControl
                  ariaLabel="Filter rides by mode"
                  options={MODE_FILTERS}
                  value={modeFilter}
                  onChange={(val) => setModeFilter(val as ModeFilter)}
                />
              </div>
            </div>

            <div className={styles.filterRow} role="group" aria-label="Filter by line">
              {railLines.map((line) => {
                const pressed = lineFilter === line.id;
                return (
                  <FilterChip
                    key={line.id}
                    selected={pressed}
                    onClick={() => setLineFilter(pressed ? null : line.id)}
                  >
                    <LineTag lineId={line.id} variant="full" />
                  </FilterChip>
                );
              })}
            </div>

            <div className={styles.stationFilterWrap}>
              <div className={styles.stationFilterField}>
                <StationPicker
                  label="Filter by station"
                  placeholder="Any station"
                  value={stationFilter}
                  onSelect={(id) => setStationFilter(id)}
                />
              </div>
              {stationFilter && (
                <Button variant="quiet" onClick={() => setStationFilter(null)}>
                  Clear
                </Button>
              )}
            </div>
          </section>

          <section className={styles.ridesList} aria-label="Saved rides">
            {filteredEntries.length === 0 ? (
              <p className="type-body" style={{ color: "var(--text-2)" }}>
                No rides match the current filters.
              </p>
            ) : (
              filteredEntries.map((entry) => (
                <RideReceiptCard
                  key={entry.id}
                  entry={entry}
                  variant="logbook"
                  onDelete={() => handleDelete(entry)}
                />
              ))
            )}
          </section>
        </>
      )}
    </div>
  );
}
