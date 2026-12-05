"use client";

import type { StationId } from "@tidebound/bart-data";
import { EMPTY_COPY } from "@tidebound/bart-ui";
import { GripVertical, X } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { BottomSheet } from "@/components/ui/BottomSheet";
import { Button, IconButton } from "@/components/ui/Button";
import { StationPicker } from "@/components/ui/StationPicker";
import { getStationName } from "@/lib/bart-static";
import { useHydratedReducedMotion } from "@/lib/motion";
import { usePreferences } from "@/lib/preferences";

import styles from "./SavedStationsSheet.module.css";

export interface SavedStationsListProps {
  editMode: boolean;
  selectedStation?: StationId | null;
  onSelectStation?: (id: StationId) => void;
  onNavigateStation?: () => void;
  renderStationSummary?: (stationId: StationId) => ReactNode;
}

export function SavedStationsList({
  editMode,
  selectedStation = null,
  onSelectStation,
  onNavigateStation,
  renderStationSummary,
}: SavedStationsListProps) {
  const { savedStations, removeSavedStation, reorderSavedStations } = usePreferences();
  const reduced = useHydratedReducedMotion();
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const moveStation = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= savedStations.length || fromIdx === toIdx) return;
    const movedId = savedStations[fromIdx];
    reorderSavedStations(fromIdx, toIdx);
    if (movedId) {
      setAnnouncement(
        `${getStationName(movedId)} moved to position ${toIdx + 1} of ${savedStations.length}`,
      );
    }
  };

  if (savedStations.length === 0) {
    return <p className={`type-small ${styles.emptyNote}`}>{EMPTY_COPY.noSavedStations}</p>;
  }

  return (
    <>
      <div aria-live="polite" className={styles.srLive}>
        {announcement}
      </div>

      <LayoutGroup>
        <div className={styles.savedList}>
          <AnimatePresence initial={false}>
            {savedStations.map((stationId, idx) => {
              const isSelected = selectedStation === stationId;
              const summary = renderStationSummary ? renderStationSummary(stationId) : null;

              return (
                <motion.div
                  key={stationId}
                  layout={!reduced}
                  initial={reduced ? false : { opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
                  transition={{ duration: reduced ? 0.1 : 0.24, ease: [0.16, 1, 0.3, 1] }}
                  className={`${styles.savedRowWrap} ${isSelected && !editMode ? styles.savedRowSelected : ""}`}
                  draggable={editMode}
                  onDragStart={() => setDragIndex(idx)}
                  onDragOver={(e) => {
                    if (!editMode) return;
                    e.preventDefault();
                  }}
                  onDrop={() => {
                    if (dragIndex !== null && dragIndex !== idx) {
                      moveStation(dragIndex, idx);
                    }
                    setDragIndex(null);
                  }}
                >
                  {editMode ? (
                    <div className={styles.editRow}>
                      <button
                        type="button"
                        className={styles.dragHandle}
                        aria-label={`Reorder ${getStationName(stationId)}, position ${idx + 1} of ${savedStations.length}. Use up or down arrow keys.`}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowUp") {
                            e.preventDefault();
                            moveStation(idx, idx - 1);
                          } else if (e.key === "ArrowDown") {
                            e.preventDefault();
                            moveStation(idx, idx + 1);
                          }
                        }}
                      >
                        <GripVertical size={18} strokeWidth={1.5} aria-hidden="true" />
                      </button>

                      <div className={styles.savedRowInfo}>
                        <span className="type-body-strong">{getStationName(stationId)}</span>
                      </div>

                      <IconButton
                        aria-label={`Remove ${getStationName(stationId)}`}
                        onClick={() => removeSavedStation(stationId, true)}
                      >
                        <X size={18} strokeWidth={1.5} />
                      </IconButton>
                    </div>
                  ) : onSelectStation ? (
                    <button
                      type="button"
                      className={styles.selectRowBtn}
                      onClick={() => onSelectStation(stationId)}
                    >
                      <span className="type-body-strong">{getStationName(stationId)}</span>
                      {summary && (
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          {summary}
                        </span>
                      )}
                    </button>
                  ) : (
                    <Link
                      href={`/stations/${stationId}`}
                      className={styles.selectRowBtn}
                      onClick={onNavigateStation}
                    >
                      <span className="type-body-strong">{getStationName(stationId)}</span>
                      {summary ? (
                        <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                          {summary}
                        </span>
                      ) : (
                        <span className="type-small" style={{ color: "var(--text-2)" }}>
                          View departures &amp; timetable
                        </span>
                      )}
                    </Link>
                  )}
                </motion.div>
              );
            })}
          </AnimatePresence>
        </div>
      </LayoutGroup>
    </>
  );
}

export interface SavedStationsSheetProps {
  open: boolean;
  onClose: () => void;
  selectedStation?: StationId | null;
  onSelectStation?: (id: StationId) => void;
  renderStationSummary?: (stationId: StationId) => ReactNode;
  defaultEditMode?: boolean;
  allowBrowseUnsaved?: boolean;
}

export function SavedStationsSheet({
  open,
  onClose,
  selectedStation = null,
  onSelectStation,
  renderStationSummary,
  defaultEditMode = false,
  allowBrowseUnsaved = false,
}: SavedStationsSheetProps) {
  const { savedStations, addSavedStation } = usePreferences();
  const [editMode, setEditMode] = useState(defaultEditMode);
  const browseUnsaved = allowBrowseUnsaved && !editMode && Boolean(onSelectStation);

  useEffect(() => {
    if (open) {
      setEditMode(defaultEditMode);
    }
  }, [open, defaultEditMode]);

  const handleClose = () => {
    setEditMode(defaultEditMode);
    onClose();
  };

  return (
    <BottomSheet
      open={open}
      onClose={handleClose}
      title={browseUnsaved ? "Switch station" : "Saved stations"}
      headerAction={
        savedStations.length > 0 ? (
          <Button variant="quiet" onClick={() => setEditMode((v) => !v)}>
            {editMode ? "Done" : "Edit"}
          </Button>
        ) : undefined
      }
    >
      <SavedStationsList
        editMode={editMode}
        selectedStation={selectedStation}
        onSelectStation={
          onSelectStation
            ? (id) => {
                onSelectStation(id);
                handleClose();
              }
            : undefined
        }
        onNavigateStation={handleClose}
        renderStationSummary={renderStationSummary}
      />

      <div className={styles.addPickerWrap}>
        <StationPicker
          label={browseUnsaved ? "View any station" : "Add station"}
          placeholder={browseUnsaved ? "Search any station" : "Search stations"}
          excludeStationIds={browseUnsaved ? [] : savedStations}
          onSelect={(id) => {
            if (!browseUnsaved) {
              addSavedStation(id);
            }
            if (onSelectStation) {
              onSelectStation(id);
              handleClose();
            }
          }}
        />
      </div>

      <div>
        <Link href="/stations" className="type-small-strong hairline-link" onClick={handleClose}>
          Browse all stations
        </Link>
      </div>
    </BottomSheet>
  );
}
