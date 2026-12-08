"use client";

import type { StationId } from "@tidebound/bart-data";
import { toServiceClock } from "@tidebound/bart-math";
import { EMPTY_COPY } from "@tidebound/bart-ui";
import { Accessibility, Bookmark, ChevronDown, Clock } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { DepartureBoard } from "@/components/transit/DepartureBoard";
import { SavedStationsList, SavedStationsSheet } from "@/components/transit/SavedStationsSheet";
import { Button } from "@/components/ui/Button";
import { LineTag } from "@/components/ui/LineTag";
import { StationPicker } from "@/components/ui/StationPicker";
import { getStationName, lineById, stationById } from "@/lib/bart-static";
import { shouldOpenManageStationsSheet } from "@/lib/home-dashboard";
import { useLiveData, useLiveDepartures } from "@/lib/live-data";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import {
  readPersistentSlice,
  resolveDeparturesStation,
  writePersistentSlice,
} from "@/lib/page-state";
import { useClockNowMs, useElapsedTickSec, usePreferences } from "@/lib/preferences";

import styles from "./DeparturesView.module.css";

function SavedStationSummary({ stationId }: { stationId: StationId }) {
  const { departures } = useLiveDepartures(stationId, { intervalMs: 30_000 });
  const nowMs = useClockNowMs();
  const elapsedTickSec = useElapsedTickSec();
  const nextDep = [...departures].sort((a, b) => {
    if (a.departureSec > 0 && b.departureSec > 0) {
      return a.departureSec - b.departureSec;
    }
    return a.minutes - b.minutes;
  })[0];

  if (!nextDep) {
    return <>No upcoming trains</>;
  }

  const nowSec = SAMPLE_DATA_ONLY
    ? MOCK_NOW_SEC + elapsedTickSec
    : nowMs > 0
      ? toServiceClock(new Date(nowMs)).timeSec
      : null;
  const hasSec = nextDep.departureSec > 0 && nowSec !== null;
  const minsLeft = hasSec
    ? Math.max(0, Math.round((nextDep.departureSec - nowSec) / 60))
    : nextDep.minutes;
  const leaving =
    nextDep.isLeaving || (hasSec ? nextDep.departureSec - nowSec <= 30 : nextDep.minutes === 0);

  return (
    <>
      {nextDep.destinationName} {leaving ? "Leaving" : `${minsLeft} min`}
    </>
  );
}

export function DeparturesView() {
  const { hydrated, savedStations, addSavedStation, toggleSavedStation } = usePreferences();
  const { alerts } = useLiveData();

  const [selectedStation, setSelectedStation] = useState<StationId | null>(null);
  const [stateRestored, setStateRestored] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);

  useEffect(() => {
    if (!hydrated) return;
    if (!stateRestored) {
      const saved = readPersistentSlice("departures");
      setSelectedStation(
        resolveDeparturesStation(saved?.selectedStation, savedStations, (id) => stationById.has(id)),
      );
      setStateRestored(true);
      return;
    }
    const next = resolveDeparturesStation(selectedStation, savedStations, (id) =>
      stationById.has(id),
    );
    if (next !== selectedStation) {
      setSelectedStation(next);
    }
  }, [hydrated, savedStations, selectedStation, stateRestored]);

  useEffect(() => {
    if (savedStations.length === 0) {
      setEditMode(false);
    }
  }, [savedStations.length]);

  useEffect(() => {
    if (!hydrated || !stateRestored) return;
    writePersistentSlice("departures", { selectedStation });
  }, [hydrated, selectedStation, stateRestored]);

  useEffect(() => {
    if (!hydrated || (savedStations.length === 0 && selectedStation === null)) return;
    if (shouldOpenManageStationsSheet(window.location.search)) {
      setMobileSheetOpen(true);
      window.history.replaceState(null, "", "/departures");
    }
  }, [hydrated, savedStations.length, selectedStation]);

  // Avoid flashing the empty state before client preferences hydrate from localStorage.
  if (!hydrated) {
    return <div className={`container ${styles.page}`} />;
  }

  // No saved stations and no station currently viewed (§11.4)
  if (savedStations.length === 0 && !selectedStation) {
    return (
      <div className={`container ${styles.page}`}>
        <header className={styles.pageHeader}>
          <h1 className="type-title">Departures</h1>
        </header>
        <div className={styles.emptyBox}>
          <StationPicker
            label="Choose a station"
            placeholder="Search stations"
            onSelect={(id) => setSelectedStation(id)}
          />
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            {EMPTY_COPY.savedLocalNote}
          </p>
          <div>
            <Link href="/stations" className="type-small-strong hairline-link">
              Browse all stations
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const openStationSheet = () => {
    setEditMode(false);
    setMobileSheetOpen(true);
  };

  const isSelectedSaved = selectedStation !== null && savedStations.includes(selectedStation);

  const selectedRailLines = selectedStation
    ? (stationById
        .get(selectedStation)
        ?.lines.filter((lid) => lineById.get(lid)?.kind === "rail") ?? [])
    : [];

  return (
    <div className={`container ${styles.page}`}>
      <header className={styles.pageHeader}>
        <h1 className="type-title">Departures</h1>
        {selectedStation && (
          <Link href={`/stations/${selectedStation}`} className="type-small hairline-link">
            Station details and timetable
          </Link>
        )}
      </header>

      {/* Mobile station header card matching Trip Planner route header parity (below 1024px) */}
      <div className={styles.mobileStationCard}>
        <button
          type="button"
          className={styles.mobileStationTop}
          aria-expanded={mobileSheetOpen}
          onClick={openStationSheet}
        >
          <span className={styles.mobileStationTitleWrap}>
            <span className={styles.mobileStationName}>
              {selectedStation ? getStationName(selectedStation) : "Pick a station"}
            </span>
            {selectedRailLines.length > 0 && (
              <span className={styles.mobileStationLines}>
                {selectedRailLines.map((lid) => (
                  <LineTag key={lid} lineId={lid} variant="full" />
                ))}
              </span>
            )}
          </span>
          <ChevronDown size={18} strokeWidth={1.5} aria-hidden="true" />
        </button>

        <div className={styles.mobileStationFooter}>
          {selectedStation ? (
            <div className={styles.mobileStationActions}>
              <Link
                href={`/stations/${selectedStation}#station-timetable`}
                className={styles.mobileStationLink}
              >
                <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>Timetable</span>
              </Link>
              <button
                type="button"
                className={`${styles.mobileStationSave} ${isSelectedSaved ? styles.mobileStationSaveSaved : ""}`}
                aria-pressed={isSelectedSaved}
                aria-label={`${isSelectedSaved ? "Unsave" : "Save"} ${getStationName(selectedStation)}`}
                onClick={() => toggleSavedStation(selectedStation)}
              >
                <Bookmark
                  size={14}
                  strokeWidth={1.75}
                  fill={isSelectedSaved ? "currentColor" : "none"}
                  aria-hidden="true"
                />
                <span>{isSelectedSaved ? "Unsave" : "Save"}</span>
              </button>
            </div>
          ) : (
            <span className="type-small" style={{ color: "var(--text-2)" }}>
              Saved stations stay on device
            </span>
          )}
          <button
            type="button"
            className={styles.mobileStationSwitch}
            aria-expanded={mobileSheetOpen}
            onClick={openStationSheet}
          >
            <span>Switch station</span>
            <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Desktop 4/8 split */}
      <div className={styles.layoutGrid}>
        <aside className={styles.desktopSidebar} aria-label="Saved stations">
          <div className={styles.sidebarHeader}>
            <h2 className="type-subheading">Saved stations</h2>
            {savedStations.length > 0 && (
              <Button variant="quiet" onClick={() => setEditMode((v) => !v)}>
                {editMode ? "Done" : "Edit"}
              </Button>
            )}
          </div>

          <SavedStationsList
            editMode={editMode}
            selectedStation={selectedStation}
            onSelectStation={(id) => setSelectedStation(id)}
            renderStationSummary={(stationId) => <SavedStationSummary stationId={stationId} />}
          />

          <div className={styles.addPickerWrap}>
            {editMode ? (
              <StationPicker
                label="Add saved station"
                placeholder="Search stations"
                excludeStationIds={savedStations}
                onSelect={(id) => {
                  addSavedStation(id);
                  setSelectedStation(id);
                }}
              />
            ) : (
              <StationPicker
                label="View any station"
                placeholder="Search any station"
                onSelect={(id) => setSelectedStation(id)}
              />
            )}
          </div>
        </aside>

        <section className={styles.boardCol} aria-label="Selected station board">
          {selectedStation && (
            <div className={styles.boardCard}>
              <div className={styles.boardHeader}>
                <h2 className="type-heading">{getStationName(selectedStation)}</h2>
                <div className={styles.boardActions}>
                  <Button
                    variant="secondary"
                    className={styles.desktopSaveBtn}
                    aria-pressed={isSelectedSaved}
                    aria-label={`${isSelectedSaved ? "Unsave" : "Save"} ${getStationName(selectedStation)}`}
                    onClick={() => toggleSavedStation(selectedStation)}
                  >
                    <Bookmark
                      size={14}
                      strokeWidth={1.75}
                      fill={isSelectedSaved ? "currentColor" : "none"}
                      aria-hidden="true"
                    />
                    <span>{isSelectedSaved ? "Unsave" : "Save station"}</span>
                  </Button>
                  <Link
                    href={`/stations/${selectedStation}#station-timetable`}
                    className={styles.desktopTimetableBtn}
                  >
                    <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>Timetable</span>
                  </Link>
                </div>
              </div>
              {alerts.some(
                (a) => a.source === "elevator" && a.affectedStationIds.includes(selectedStation),
              ) && (
                <Link
                  href={`/alerts?station=${selectedStation}&type=elevator`}
                  className={styles.elevatorHeaderLink}
                >
                  <Accessibility size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="type-small">
                    Elevator out at {getStationName(selectedStation)}
                  </span>
                </Link>
              )}
              <DepartureBoard stationId={selectedStation} hideElevatorBanner />
            </div>
          )}
        </section>
      </div>

      {/* Mobile Stations Sheet: switch to saved or any station, add, reorder, or remove */}
      <SavedStationsSheet
        open={mobileSheetOpen}
        onClose={() => {
          setMobileSheetOpen(false);
          setEditMode(false);
        }}
        selectedStation={selectedStation}
        onSelectStation={(id) => setSelectedStation(id)}
        renderStationSummary={(stationId) => <SavedStationSummary stationId={stationId} />}
        allowBrowseUnsaved
      />
    </div>
  );
}
