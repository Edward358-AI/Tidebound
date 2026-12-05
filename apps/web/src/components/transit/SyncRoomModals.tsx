"use client";

import { X } from "lucide-react";
import { useEffect } from "react";

import styles from "@/components/pages/SyncRoomView.module.css";
import { SyncAvailabilityNotice } from "@/components/transit/SyncComponents";
import { Button, IconButton } from "@/components/ui/Button";
import { FilterChip } from "@/components/ui/FilterChip";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { StationPicker } from "@/components/ui/StationPicker";
import { TextInput } from "@/components/ui/TextInput";
import { getStationName, lineById } from "@/lib/bart-static";
import { formatClockTime } from "@/lib/format";
import { useClockNowMs } from "@/lib/preferences";
import { SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import type { SyncSession } from "@/lib/types";
import {
  BUFFER_PRESETS,
  NEXUS_CHANGE_COOLDOWN_MS,
  type UseSyncRoomResult,
} from "@/lib/use-sync-room";

function NexusChangeButton({
  open,
  hasNexus,
  lastNexusChangeAtMs,
  busy,
  onToggle,
}: {
  open: boolean;
  hasNexus: boolean;
  lastNexusChangeAtMs?: number | null;
  busy: boolean;
  onToggle: () => void;
}) {
  const nowMs = useClockNowMs();
  const cooldownSec =
    lastNexusChangeAtMs != null && nowMs > 0
      ? Math.max(0, Math.ceil((lastNexusChangeAtMs + NEXUS_CHANGE_COOLDOWN_MS - nowMs) / 1000))
      : 0;
  const label =
    cooldownSec > 0 ? `Wait ${cooldownSec}s` : open ? "Close" : hasNexus ? "Change" : "Set";

  return (
    <Button variant="quiet" disabled={busy || cooldownSec > 0} onClick={onToggle}>
      {label}
    </Button>
  );
}

/**
 * Shared room settings list used both inline in the desktop meta card and inside
 * the mobile/triggered Room Settings modal.
 */
export function TripSettingsContent({
  room,
  session,
  destinationLabel,
  showHostActions,
  showGuestSuggest,
}: {
  room: UseSyncRoomResult;
  session: SyncSession;
  destinationLabel: string;
  showHostActions: boolean;
  showGuestSuggest: boolean;
}) {
  return (
    <div className={styles.directSettingsList}>
      <div className={styles.directSettingRow}>
        <div className={styles.directSettingCopy}>
          <span className="type-small" style={{ color: "var(--text-2)" }}>
            Destination
          </span>
          <span className="type-small-strong">{destinationLabel}</span>
        </div>
        {showHostActions && (
          <Button
            variant="quiet"
            onClick={() => {
              room.setHostDestInput(session.destination ?? null);
              room.setHostControlsOpen((o) => !o);
            }}
          >
            {room.hostControlsOpen ? "Close" : "Change"}
          </Button>
        )}
        {showGuestSuggest && (
          <Button
            variant="quiet"
            onClick={() => {
              room.setSuggestDest(session.destination ?? null);
              room.setSuggestOpen((o) => !o);
            }}
          >
            {room.suggestOpen ? "Close" : "Suggest"}
          </Button>
        )}
      </div>

      {showHostActions && room.hostControlsOpen && (
        <div className={styles.inlineEditor}>
          <StationPicker
            label="Shared destination"
            value={room.hostDestInput}
            onSelect={(id) => room.setHostDestInput(id)}
          />
          <div className={styles.rightActions}>
            <Button
              variant="primary"
              disabled={room.hostBusy || !room.hostDestInput}
              onClick={() => void room.handleHostSettings({ destination: room.hostDestInput })}
            >
              Save destination
            </Button>
            {session.destination && (
              <Button
                variant="secondary"
                disabled={room.hostBusy}
                onClick={() => void room.handleHostSettings({ destination: null })}
              >
                Meet anywhere
              </Button>
            )}
            <Button variant="quiet" onClick={() => room.setHostControlsOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {showGuestSuggest && room.suggestOpen && (
        <form onSubmit={room.handleSubmitSuggestion} className={styles.inlineEditor}>
          <StationPicker
            label="Suggested destination"
            value={room.suggestDest}
            onSelect={(id) => room.setSuggestDest(id)}
          />
          <div className={styles.rightActions}>
            <Button
              type="submit"
              variant="primary"
              disabled={room.suggestBusy || !room.suggestDest}
            >
              {room.suggestBusy ? "Sending..." : "Send to host"}
            </Button>
            <Button variant="quiet" onClick={() => room.setSuggestOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      <div className={styles.directSettingRow}>
        <div className={styles.directSettingCopy}>
          <span className="type-small" style={{ color: "var(--text-2)" }}>
            Meeting station
          </span>
          <span className="type-small-strong">
            {session.nexusHint ? getStationName(session.nexusHint) : "Auto"}
          </span>
        </div>
        {showHostActions && (
          <NexusChangeButton
            open={room.nexusControlsOpen}
            hasNexus={Boolean(session.nexusHint)}
            lastNexusChangeAtMs={session.lastNexusChangeAtMs}
            busy={room.hostBusy}
            onToggle={() => {
              room.setHostNexusInput(session.nexusHint ?? null);
              room.setNexusControlsOpen((o) => !o);
            }}
          />
        )}
      </div>

      {showHostActions && room.nexusControlsOpen && (
        <div className={styles.inlineEditor}>
          <StationPicker
            label="Meeting station"
            placeholder="Search transfer station"
            value={room.hostNexusInput}
            onSelect={(id) => room.setHostNexusInput(id)}
          />
          <div className={styles.rightActions}>
            <Button
              variant="primary"
              disabled={
                room.hostBusy || !room.hostNexusInput || room.hostNexusInput === session.nexusHint
              }
              onClick={() => void room.handleHostSettings({ nexusHint: room.hostNexusInput })}
            >
              Save meeting station
            </Button>
            {session.nexusHint && (
              <Button
                variant="secondary"
                disabled={room.hostBusy}
                onClick={() => void room.handleHostSettings({ nexusHint: null })}
              >
                Let Tidebound pick
              </Button>
            )}
            <Button variant="quiet" onClick={() => room.setNexusControlsOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {!session.nexusHint && session.destination && (
        <div className={styles.directSettingRow}>
          <div className={styles.directSettingCopy}>
            <span className="type-small" style={{ color: "var(--text-2)" }}>
              Auto mode
            </span>
            {!showHostActions && (
              <span className="type-small-strong">
                {session.priority === "fastest" ? "Fastest arrival" : "Meet ASAP"}
              </span>
            )}
          </div>
          {showHostActions && (
            <SegmentedControl
              ariaLabel="Auto route priority"
              disabled={room.hostBusy}
              value={session.priority === "fastest" ? "fastest" : "meet-asap"}
              onChange={(next) => void room.handleHostSettings({ priority: next })}
              options={[
                { value: "meet-asap", label: "Meet ASAP" },
                { value: "fastest", label: "Fastest" },
              ]}
            />
          )}
        </div>
      )}

      <div className={styles.directSettingRow}>
        <div className={styles.directSettingCopy}>
          <span className="type-small" style={{ color: "var(--text-2)" }}>
            Meeting buffer
          </span>
          <span className="type-small-strong tnum">
            {session.padding.minMinutes}–{session.padding.maxMinutes} min
          </span>
        </div>
        {showHostActions && (
          <Button
            variant="quiet"
            onClick={() => {
              room.setBufferMinInput(String(session.padding.minMinutes));
              room.setBufferMaxInput(String(session.padding.maxMinutes));
              room.setBufferError(null);
              room.setRoomSettingsOpen(false);
              room.setBufferModalOpen(true);
            }}
          >
            Change
          </Button>
        )}
      </div>

      {showHostActions && (
        <div className={styles.directSettingRow}>
          <div className={styles.directSettingCopy}>
            <span className="type-small" style={{ color: "var(--text-2)" }}>
              Room access
            </span>
            <span className="type-small-strong tnum">
              {session.isLocked ? "Locked" : `Open (${session.riders.length}/4)`}
            </span>
          </div>
          <Button
            variant="quiet"
            disabled={room.hostBusy}
            onClick={() => void room.handleHostSettings({ isLocked: !session.isLocked })}
          >
            {session.isLocked ? "Unlock" : "Lock"}
          </Button>
        </div>
      )}

      {(room.isRecognizedRider || (SAMPLE_DATA_ONLY && session.status === "WAITING")) && (
        <div className={`${styles.rightActions} ${styles.directSettingsFooter}`}>
          {SAMPLE_DATA_ONLY && session.status === "WAITING" && (
            <Button variant="secondary" onClick={() => room.setIsParticipant(false)}>
              Preview friend join screen
            </Button>
          )}
          {room.isRecognizedRider && (
            <Button
              variant="secondary"
              disabled={room.leaveBusy}
              onClick={() => void room.handleLeaveSync()}
            >
              {room.leaveBusy ? "Leaving..." : "Leave sync"}
            </Button>
          )}
          {showHostActions &&
            (room.confirmEndOpen ? (
              <>
                <Button
                  variant="primary"
                  disabled={room.hostBusy}
                  onClick={() => void room.handleEndSyncForAll()}
                >
                  Confirm end sync
                </Button>
                <Button variant="quiet" onClick={() => room.setConfirmEndOpen(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button variant="quiet" onClick={() => room.setConfirmEndOpen(true)}>
                End sync for all
              </Button>
            ))}
        </div>
      )}
    </div>
  );
}

/**
 * Dialog / mobile bottom-sheet wrapper around {@link TripSettingsContent}.
 */
export function RoomSettingsModal({
  room,
  session,
  destinationLabel,
  showHostActions,
  showGuestSuggest,
}: {
  room: UseSyncRoomResult;
  session: SyncSession;
  destinationLabel: string;
  showHostActions: boolean;
  showGuestSuggest: boolean;
}) {
  if (!room.roomSettingsOpen) return null;

  return (
    <div
      className={`${styles.modalScrim} ${styles.sheetScrimMobile}`}
      onClick={(e) => {
        if (
          e.target === e.currentTarget &&
          !room.hostBusy &&
          !room.suggestBusy &&
          !room.leaveBusy
        ) {
          room.setRoomSettingsOpen(false);
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-room-settings-title"
        className={`${styles.modalDialog} ${styles.sheetDialogMobile}`}
      >
        <div className={styles.modalHeader}>
          <h2 id="sync-room-settings-title" className="type-heading">
            Room settings
          </h2>
          <IconButton
            aria-label="Close room settings"
            onClick={() => room.setRoomSettingsOpen(false)}
          >
            <X size={18} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </div>
        {showHostActions &&
          (session.pendingRequests ?? []).map((pendingReq) => (
            <div
              key={pendingReq.id}
              className={styles.controlCard}
              role="region"
              aria-label="Destination suggestion"
            >
              <p className="type-small-strong">
                {pendingReq.riderLabel} suggested{" "}
                {pendingReq.destination ? getStationName(pendingReq.destination) : "no destination"}
              </p>
              <p className="type-small" style={{ color: "var(--text-2)" }}>
                {pendingReq.impactSummary}
              </p>
              <div className={styles.rightActions}>
                <Button
                  variant="primary"
                  disabled={room.hostBusy || !pendingReq.compatible}
                  onClick={() => void room.handleResolveRequest(pendingReq.id, "APPROVE")}
                >
                  Approve &amp; replan
                </Button>
                <Button
                  variant="secondary"
                  disabled={room.hostBusy}
                  onClick={() => void room.handleResolveRequest(pendingReq.id, "DECLINE")}
                >
                  Decline
                </Button>
              </div>
            </div>
          ))}
        <TripSettingsContent
          room={room}
          session={session}
          destinationLabel={destinationLabel}
          showHostActions={showHostActions}
          showGuestSuggest={showGuestSuggest}
        />
      </div>
    </div>
  );
}

/**
 * Host modal for configuring meeting buffer min/max minutes with Escape-key dismissal.
 */
export function BufferModal({ room, open }: { room: UseSyncRoomResult; open: boolean }) {
  const { hostBusy, closeBufferModal } = room;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !hostBusy) {
        closeBufferModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeBufferModal, hostBusy, open]);

  if (!open) return null;

  return (
    <div
      className={styles.modalScrim}
      onClick={(e) => {
        if (e.target === e.currentTarget && !room.hostBusy) {
          room.closeBufferModal();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-buffer-modal-title"
        className={styles.modalDialog}
      >
        <div className={styles.modalHeader}>
          <h2 id="sync-buffer-modal-title" className="type-heading">
            Meeting buffer
          </h2>
          <IconButton
            aria-label="Close buffer dialog"
            disabled={room.hostBusy}
            onClick={room.closeBufferModal}
          >
            <X size={18} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </div>
        <p className="type-small" style={{ color: "var(--text-2)" }}>
          How many minutes ahead of the shared train riders should arrive at the meeting station.
        </p>
        <div className={styles.chipRow} role="group" aria-label="Buffer presets">
          {BUFFER_PRESETS.map((preset) => (
            <FilterChip
              key={preset.label}
              selected={
                room.bufferMinInput === String(preset.minMinutes) &&
                room.bufferMaxInput === String(preset.maxMinutes)
              }
              disabled={room.hostBusy}
              onClick={() => {
                room.setBufferMinInput(String(preset.minMinutes));
                room.setBufferMaxInput(String(preset.maxMinutes));
                room.setBufferError(null);
              }}
            >
              {preset.label}
            </FilterChip>
          ))}
        </div>
        <form onSubmit={room.handleSaveBuffer} className={styles.checkinStack}>
          <div className={styles.bufferInputsGrid}>
            <TextInput
              label="Min (min)"
              type="number"
              inputMode="numeric"
              min={0}
              max={30}
              value={room.bufferMinInput}
              onChange={(e) => {
                room.setBufferMinInput(e.target.value);
                room.setBufferError(null);
              }}
            />
            <TextInput
              label="Max (min)"
              type="number"
              inputMode="numeric"
              min={1}
              max={60}
              value={room.bufferMaxInput}
              onChange={(e) => {
                room.setBufferMaxInput(e.target.value);
                room.setBufferError(null);
              }}
            />
          </div>
          {room.bufferError && (
            <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
              {room.bufferError}
            </p>
          )}
          <div className={styles.modalActions}>
            <Button variant="quiet" disabled={room.hostBusy} onClick={room.closeBufferModal}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={room.hostBusy}>
              {room.hostBusy ? "Saving..." : "Save buffer"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * Inline form inside the rider list card for changing the local rider's origin or display name.
 */
export function EditSelfForm({ room }: { room: UseSyncRoomResult }) {
  return (
    <form onSubmit={room.handleSaveSelfEdit} className={styles.inlineEditor}>
      <StationPicker
        label="Your station"
        value={room.editOrigin}
        onSelect={(id) => {
          room.setEditOrigin(id);
          room.setEditError(null);
        }}
      />
      <TextInput
        label="Your name"
        value={room.editLabel}
        onChange={(e) => room.setEditLabel(e.target.value)}
      />
      <SyncAvailabilityNotice
        availability={room.editAvailability}
        onUseStation={(id) => room.setEditOrigin(id)}
      />
      {room.editError && (
        <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
          {room.editError}
        </p>
      )}
      <div className={styles.rightActions}>
        <Button
          type="submit"
          variant="primary"
          disabled={
            room.editBusy ||
            !room.editOrigin ||
            (room.editAvailability !== null && !room.editAvailability.canProceed)
          }
        >
          {room.editBusy ? "Saving..." : "Save"}
        </Button>
        <Button variant="quiet" onClick={() => room.setEditingSelf(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function formatRelativeTrainTime(deltaSec: number): string {
  if (Math.abs(deltaSec) < 45) return "Leaving now";
  const mins = Math.max(1, Math.round(Math.abs(deltaSec) / 60));
  return deltaSec < 0 ? `Left ${mins}m ago` : `In ${mins}m`;
}

/**
 * Modal / bottom-sheet allowing an unboarded rider to lock onto a train departing within ±15 min.
 */
export function OverrideTrainModal({ room, open }: { room: UseSyncRoomResult; open: boolean }) {
  const { overrideBusyTripId, closeOverrideModal } = room;
  const busy = overrideBusyTripId !== null;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        closeOverrideModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, closeOverrideModal, open]);

  if (!open) return null;

  const stationName = room.overrideStationId
    ? getStationName(room.overrideStationId)
    : "your station";

  return (
    <div
      className={`${styles.modalScrim} ${styles.sheetScrimMobile}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          closeOverrideModal();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-override-modal-title"
        className={`${styles.modalDialog} ${styles.sheetDialogMobile} ${styles.overrideSheetDialog}`}
      >
        <div className={styles.modalHeader}>
          <div className={styles.modalHeaderCopy}>
            <h2 id="sync-override-modal-title" className="type-heading">
              Switch train
            </h2>
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              {stationName} · ±15 min · 3 min to revert
            </p>
          </div>
          <IconButton aria-label="Close train picker" disabled={busy} onClick={closeOverrideModal}>
            <X size={18} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </div>

        {room.overrideLoading && (
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            Finding trains near {stationName}...
          </p>
        )}

        {room.overrideError && (
          <p className="type-small" style={{ color: "var(--signal-critical)" }} role="alert">
            {room.overrideError}
          </p>
        )}

        {!room.overrideLoading && room.overrideTrains.length === 0 && !room.overrideError && (
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            No trains found within ±15 min from {stationName}.
          </p>
        )}

        {!room.overrideLoading && room.overrideTrains.length > 0 && (
          <div className={styles.overrideTrainList} role="list">
            {room.overrideTrains.map((train) => {
              const selecting = overrideBusyTripId === train.tripId;
              const lineName = lineById.get(train.lineId)?.name ?? train.lineId;
              return (
                <button
                  key={train.tripId}
                  type="button"
                  role="listitem"
                  disabled={busy}
                  className={`${styles.overrideTrainRow} ${train.isPlannedLeg ? styles.overrideTrainRowActive : ""}`}
                  onClick={() => void room.handleOverrideTrain(train.tripId)}
                >
                  <div className={styles.overrideTrainMain}>
                    <div className={styles.overrideTrainTitle}>
                      <LineTag lineId={train.lineId} variant="bar" />
                      <span className={styles.overrideTrainDest}>{train.headsign}</span>
                      {train.isPlannedLeg && <span className={styles.overrideBadge}>Planned</span>}
                    </div>
                    <span className={styles.overrideTrainSub}>
                      {lineName} · Pl. {train.platformCode}
                      {train.delaySec >= 60 ? ` · +${Math.round(train.delaySec / 60)}m late` : ""}
                    </span>
                  </div>
                  <div className={styles.overrideTrainMeta}>
                    <span className="type-small-strong tnum">
                      {formatClockTime(train.departureSec)}
                    </span>
                    <span className="type-small tnum" style={{ color: "var(--text-2)" }}>
                      {selecting ? "Switching..." : formatRelativeTrainTime(train.deltaSec)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
