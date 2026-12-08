"use client";

import type { StationId } from "@tidebound/bart-data";
import { EMPTY_COPY } from "@tidebound/bart-ui";
import { ExternalLink, SlidersHorizontal, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { AlertCard } from "@/components/transit/AlertCard";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { Button } from "@/components/ui/Button";
import { FilterChip } from "@/components/ui/FilterChip";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { StationPicker } from "@/components/ui/StationPicker";
import { getStationName, railLines, stationById } from "@/lib/bart-static";
import { formatEpochClockTime, splitAdvisoryTitle } from "@/lib/format";
import { useLiveData } from "@/lib/live-data";
import { loadOfflineEngine } from "@/lib/offline-loader";
import { readStoredOverlay, resolveOfflineOverlay } from "@/lib/offline-store";
import {
  readSpaSlice,
  resolveAlertsInitialState,
  subscribeSpaStateReset,
  writeSpaSlice,
} from "@/lib/page-state";
import { usePreferences } from "@/lib/preferences";
import { SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { serverNowMs } from "@/lib/server-clock";
import type { LineHealth, PlannedAdvisory } from "@/lib/types";

import styles from "./AlertsView.module.css";

type AlertFilterType = "all" | "gtfs-rt" | "elevator";

const TYPE_OPTIONS = [
  { value: "all", label: "All" },
  { value: "gtfs-rt", label: "Service" },
  { value: "elevator", label: "Elevators" },
] as const;

export function AlertsView() {
  const searchParams = useSearchParams();
  const {
    alerts,
    planned,
    lineHealth = [],
    snapshot,
    offline,
    alertsUpdatedAtMs,
    storedOverlay,
  } = useLiveData();
  const { hydrated, dismissedAlerts, dismissAlert } = usePreferences();
  const [fallbackLineHealth, setFallbackLineHealth] = useState<readonly LineHealth[]>([]);

  // If the user navigated here via SPA while offline or from an older backend without lineHealth,
  // lazily compute Line Health on device without eagerly bundling timetable.json into /alerts.
  useEffect(() => {
    if (SAMPLE_DATA_ONLY || lineHealth.length > 0) return;
    if (!offline && alertsUpdatedAtMs === null) return;
    let cancelled = false;
    void loadOfflineEngine()
      .then((engine) => {
        if (cancelled) return;
        const resolved = resolveOfflineOverlay(storedOverlay ?? readStoredOverlay());
        setFallbackLineHealth(engine.estimateLineHealthOffline(resolved.overlay, serverNowMs()));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [alertsUpdatedAtMs, lineHealth.length, offline, storedOverlay]);

  const displayedLineHealth = lineHealth.length > 0 ? lineHealth : fallbackLineHealth;

  // Visiting /alerts acknowledges active service advisories so the mobile bottom-tab dot clears
  // until a new advisory arrives, while still keeping all alerts visible on this page.
  useEffect(() => {
    if (!hydrated) return;
    for (const alert of alerts) {
      if (alert.source === "gtfs-rt" && !dismissedAlerts.includes(alert.id)) {
        dismissAlert(alert.id);
      }
    }
  }, [alerts, dismissAlert, dismissedAlerts, hydrated]);

  const paramType = searchParams.get("type");
  const paramLine = searchParams.get("line");
  const paramStation = searchParams.get("station")?.toUpperCase() ?? null;

  const [sourceFilter, setSourceFilter] = useState<AlertFilterType>(
    paramType === "gtfs-rt" || paramType === "elevator" ? paramType : "all",
  );
  const [lineFilter, setLineFilter] = useState<string | null>(paramLine);
  const [stationFilter, setStationFilter] = useState<StationId | null>(
    paramStation && stationById.has(paramStation) ? paramStation : null,
  );
  const [stateRestored, setStateRestored] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);

  useEffect(() => {
    const resolved = resolveAlertsInitialState(
      {
        type: paramType === "gtfs-rt" || paramType === "elevator" ? paramType : null,
        line: paramLine,
        station: paramStation && stationById.has(paramStation) ? paramStation : null,
      },
      readSpaSlice("alerts"),
    );
    setSourceFilter(resolved.sourceFilter);
    setLineFilter(resolved.lineFilter);
    setStationFilter(resolved.stationFilter);
    setStateRestored(true);
    if (window.location.search) {
      window.history.replaceState(null, "", "/alerts");
    }
  }, []);

  const activeFilterCount = (lineFilter ? 1 : 0) + (stationFilter ? 1 : 0);

  useEffect(() => {
    if (!stateRestored) return;
    writeSpaSlice("alerts", { sourceFilter, lineFilter, stationFilter });
  }, [lineFilter, sourceFilter, stateRestored, stationFilter]);

  useEffect(
    () =>
      subscribeSpaStateReset(() => {
        setSourceFilter("all");
        setLineFilter(null);
        setStationFilter(null);
      }),
    [],
  );

  const filteredAlerts = useMemo(() => {
    return alerts
      .filter((alert) => {
        if (sourceFilter !== "all" && alert.source !== sourceFilter) return false;
        if (lineFilter && !alert.affectedLineIds.includes(lineFilter)) return false;
        if (stationFilter && !alert.affectedStationIds.includes(stationFilter)) return false;
        return true;
      })
      .sort((a, b) => {
        // Service alerts first, then most recent active period.
        if (a.source !== b.source) {
          return a.source === "gtfs-rt" ? -1 : 1;
        }
        const aTime = a.activePeriods[0]?.startEpochSec ?? 0;
        const bTime = b.activePeriods[0]?.startEpochSec ?? 0;
        return bTime - aTime;
      });
  }, [alerts, lineFilter, sourceFilter, stationFilter]);

  // BART's planned feeds carry no line or station data, so only the source filter applies.
  const filteredPlanned = planned.filter(
    (item) =>
      sourceFilter === "all" ||
      (sourceFilter === "gtfs-rt" ? item.kind === "service" : item.kind !== "service"),
  );

  const lastCheckedTs = alertsUpdatedAtMs ?? snapshot.updatedAtMs;
  const checkedText = offline
    ? lastCheckedTs
      ? `As of ${formatEpochClockTime(lastCheckedTs)}`
      : "Offline"
    : lastCheckedTs
      ? `Checked at ${formatEpochClockTime(lastCheckedTs)}`
      : "Checking now";

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.header}>
        <h1 className="type-title">Alerts</h1>
        <p className="type-small tnum" style={{ color: "var(--text-3)" }}>
          {checkedText}
        </p>
      </header>

      {displayedLineHealth.length > 0 && (
        <section className={styles.lineHealthSection} aria-labelledby="line-health-heading">
          <div className={styles.lineHealthHeader}>
            <h2
              id="line-health-heading"
              className="type-small-strong"
              style={{ color: "var(--text-2)" }}
            >
              Line health
            </h2>
            <span className="type-micro" style={{ color: "var(--text-3)" }}>
              Tap a line to filter
            </span>
          </div>
          <div className={styles.lineHealthTable}>
            {displayedLineHealth.map((row) => {
              const active = lineFilter === row.lineId;
              const trainCountLabel =
                row.activeTrains === 1 ? "1 train" : `${row.activeTrains} trains`;
              return (
                <button
                  key={row.lineId}
                  type="button"
                  aria-pressed={active}
                  className={`${styles.lineHealthRow} ${active ? styles.lineHealthRowActive : ""}`}
                  onClick={() => setLineFilter(active ? null : row.lineId)}
                >
                  <span className={styles.lineHealthLineCell}>
                    <LineTag lineId={row.lineId} variant="full" />
                  </span>
                  <span className={`type-small tnum ${styles.lineHealthCountCell}`}>
                    {trainCountLabel}
                  </span>
                  <span
                    className={`type-small tnum ${styles.lineHealthSummaryCell} ${
                      row.status === "gap" || row.status === "delayed"
                        ? styles.lineHealthSummaryAttention
                        : row.status === "no-service"
                          ? styles.lineHealthSummaryMuted
                          : ""
                    }`}
                  >
                    {row.summary}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Mobile: 1 compact row [All | Service | Elevators] + Filter button opening a BottomSheet */}
      <div className={styles.mobileFiltersBlock}>
        <div className={styles.mobileFilterTopRow}>
          <SegmentedControl
            ariaLabel="Alert source"
            options={TYPE_OPTIONS}
            value={sourceFilter}
            onChange={(val) => setSourceFilter(val as AlertFilterType)}
          />

          <Button
            variant="secondary"
            onClick={() => setFilterSheetOpen(true)}
            aria-expanded={filterSheetOpen}
          >
            <SlidersHorizontal size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{activeFilterCount > 0 ? `Filter · ${activeFilterCount}` : "Filter"}</span>
          </Button>
        </div>

        {activeFilterCount > 0 && (
          <div className={styles.activeFiltersSummary}>
            {lineFilter && (
              <FilterChip selected onClick={() => setLineFilter(null)}>
                <LineTag lineId={lineFilter} variant="full" />
                <X size={12} strokeWidth={1.75} aria-hidden="true" />
              </FilterChip>
            )}
            {stationFilter && (
              <FilterChip selected onClick={() => setStationFilter(null)}>
                <span>{getStationName(stationFilter)}</span>
                <X size={12} strokeWidth={1.75} aria-hidden="true" />
              </FilterChip>
            )}
          </div>
        )}
      </div>

      {/* Desktop: inline filter bar + line chips (unchanged above 768px) */}
      <div className={styles.filtersBlock}>
        <div className={styles.topFilters}>
          <SegmentedControl
            ariaLabel="Alert source"
            options={TYPE_OPTIONS}
            value={sourceFilter}
            onChange={(val) => setSourceFilter(val as AlertFilterType)}
          />

          <div className={styles.stationFilterWrap}>
            <StationPicker
              label=""
              placeholder="Filter by station (optional)"
              value={stationFilter}
              allowClear
              onClear={() => setStationFilter(null)}
              onSelect={(id) => setStationFilter(id)}
            />
          </div>
        </div>

        <div className={styles.lineChipsRow} role="group" aria-label="Filter alerts by line">
          {railLines.map((line) => {
            const active = lineFilter === line.id;
            return (
              <FilterChip
                key={line.id}
                selected={active}
                onClick={() => setLineFilter(active ? null : line.id)}
              >
                <LineTag lineId={line.id} variant="full" />
              </FilterChip>
            );
          })}
        </div>
      </div>

      <BottomSheet
        open={filterSheetOpen}
        onClose={() => setFilterSheetOpen(false)}
        title="Filter alerts"
        headerAction={
          activeFilterCount > 0 ? (
            <Button
              variant="quiet"
              onClick={() => {
                setLineFilter(null);
                setStationFilter(null);
              }}
            >
              Clear
            </Button>
          ) : undefined
        }
        footer={
          <Button variant="primary" mobileLarge onClick={() => setFilterSheetOpen(false)}>
            Done
          </Button>
        }
      >
        <StationPicker
          label="Station"
          placeholder="Filter by station (optional)"
          value={stationFilter}
          allowClear
          onClear={() => setStationFilter(null)}
          onSelect={(id) => setStationFilter(id)}
        />

        <div className={styles.sheetSection}>
          <span className="type-small" style={{ color: "var(--text-2)" }}>
            Line
          </span>
          <div className={styles.lineChipsRow} role="group" aria-label="Filter alerts by line">
            {railLines.map((line) => {
              const active = lineFilter === line.id;
              return (
                <FilterChip
                  key={line.id}
                  selected={active}
                  onClick={() => setLineFilter(active ? null : line.id)}
                >
                  <LineTag lineId={line.id} variant="full" />
                </FilterChip>
              );
            })}
          </div>
        </div>
      </BottomSheet>

      {filteredAlerts.length === 0 ? (
        <p className="type-body" style={{ color: "var(--text-2)" }}>
          {EMPTY_COPY.noAlerts}
        </p>
      ) : (
        <div className={styles.alertsStack}>
          {filteredAlerts.map((alert) => (
            <AlertCard key={alert.id} alert={alert} />
          ))}
        </div>
      )}

      {filteredPlanned.length > 0 && (
        <section className={styles.planned} aria-labelledby="planned-work-heading">
          <div className={styles.plannedHeader}>
            <h2
              id="planned-work-heading"
              className="type-subheading"
              style={{ color: "var(--text-2)" }}
            >
              Planned work
            </h2>
            <p className="type-small" style={{ color: "var(--text-3)" }}>
              Upcoming work BART has announced. Each one opens on bart.gov.
            </p>
          </div>
          <ul className={styles.plannedList}>
            {filteredPlanned.map((item) => {
              const { prefix, rest } = splitAdvisoryTitle(item.title);
              return (
                <li key={item.id} className={styles.plannedItem}>
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    className={styles.plannedLink}
                  >
                    <div className={styles.plannedContent}>
                      <span className={styles.plannedTitle}>
                        {prefix && <strong className={styles.plannedPrefix}>{prefix}</strong>}
                        {prefix ? " " : ""}
                        {rest}
                      </span>
                      <span className={`type-small ${styles.plannedMeta}`}>
                        {plannedMeta(item)}
                      </span>
                    </div>
                    <ExternalLink
                      size={15}
                      strokeWidth={1.5}
                      className={styles.plannedExternalIcon}
                      aria-hidden="true"
                    />
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

const POSTED_DATE = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

function plannedMeta(item: PlannedAdvisory): string {
  const kind =
    item.kind === "elevator" ? "Elevators" : item.kind === "escalator" ? "Escalators" : "Service";
  return item.publishedDate
    ? `${kind}, posted ${POSTED_DATE.format(Date.parse(item.publishedDate))}`
    : kind;
}
