"use client";

import { READY_TOGGLE_COOLDOWN_MS, type RideLogEntry } from "@tidebound/bart-math";
import { ERROR_COPY } from "@tidebound/bart-ui";
import Link from "next/link";
import { useEffect, useId, useState } from "react";

import { MergeDiagram } from "@/components/transit/MergeDiagram";
import {
  RiderList,
  ShareCard,
  SyncCountdown,
  SyncStatusBanner,
} from "@/components/transit/SyncComponents";
import { SyncRoomJoinGate } from "@/components/transit/SyncRoomJoinGate";
import {
  BufferModal,
  EditSelfForm,
  OverrideTrainModal,
  RoomSettingsModal,
  TripSettingsContent,
} from "@/components/transit/SyncRoomModals";
import { Button } from "@/components/ui/Button";
import { FilterChip } from "@/components/ui/FilterChip";
import { LineTag } from "@/components/ui/LineTag";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useActiveTrip } from "@/lib/active-trip";
import { getStationName } from "@/lib/bart-static";
import { formatClockTime, formatShareCode, formatTransferCue } from "@/lib/format";
import { useClockNowMs, usePreferences } from "@/lib/preferences";
import { buildSyncReceiptId, readRideLogbook, subscribeRideLogbook } from "@/lib/ride-log-storage";
import { SAMPLE_DATA_ONLY, SYNC_PREVIEW_LINKS } from "@/lib/sample-mode";
import {
  maybeSaveCompletedSyncRide,
  removeSyncRideReceipt,
  restoreSyncRideReceipt,
} from "@/lib/sync-ride-log";
import { deriveCheckinControlsState } from "@/lib/sync-view-model";
import { decodeCarPosition, encodeCarPosition, useSyncRoom } from "@/lib/use-sync-room";

import styles from "./SyncRoomView.module.css";

export function SyncRoomView({ code }: { code: string }) {
  const carSelectId = useId();
  const liveNowMs = useClockNowMs();
  const { fareCategory, showToast } = usePreferences();
  const { hasActiveSoloTrip } = useActiveTrip();
  const room = useSyncRoom(code);
  const [savedSyncReceipt, setSavedSyncReceipt] = useState<RideLogEntry | null>(null);

  const {
    normalized,
    loading,
    terminatedMessage,
    expiredRoom,
    session,
    coarseNowMs,
    socketDisconnected,
    offline,
    myRiderId,
    myRiderToken,
    myRider,
    isParticipant,
    watchOnly,
    setWatchOnly,
    isRecognizedRider,
    isHost,
    triggerKey,
    activeItinerary,
    nowSec,
    displayLegIdx,
    activeLeg,
    boardInMinutes,
    countdownState,
    heroStationName,
    heroPlatformCode,
    heroClockTime,
    heroSubtitle,
    heroNextSummary,
  } = room;

  const myProgress = myRider?.progress;
  const itineraryServiceDate = session?.itinerary?.serviceDate ?? null;
  const sessionUpdatedAtMs = session?.updatedAtMs ?? 0;

  useEffect(() => {
    if (
      SAMPLE_DATA_ONLY ||
      !isRecognizedRider ||
      !myRiderId ||
      !session ||
      !itineraryServiceDate ||
      (myProgress !== "ARRIVED" && myProgress !== "LIKELY_ARRIVED")
    ) {
      setSavedSyncReceipt(null);
      return;
    }

    let cancelled = false;
    void maybeSaveCompletedSyncRide({
      session,
      riderId: myRiderId,
      fareCategory,
      completedAtMs: sessionUpdatedAtMs > 0 ? sessionUpdatedAtMs : Date.now(),
    }).then((entry) => {
      if (!cancelled) setSavedSyncReceipt(entry);
    });

    const syncFromStore = () => {
      const id = buildSyncReceiptId(session.code, itineraryServiceDate, myRiderId);
      const found = readRideLogbook().find((e) => e.id === id) ?? null;
      if (!cancelled) setSavedSyncReceipt(found);
    };
    const unsub = subscribeRideLogbook(syncFromStore);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [
    fareCategory,
    isRecognizedRider,
    itineraryServiceDate,
    myProgress,
    myRiderId,
    session,
    sessionUpdatedAtMs,
  ]);

  if (loading) {
    return (
      <div className={`container ${styles.page}`}>
        <p className="type-body" style={{ color: "var(--text-2)" }}>
          Loading sync {formatShareCode(normalized)}...
        </p>
      </div>
    );
  }

  if (terminatedMessage) {
    return (
      <div className={`container ${styles.page}`}>
        <div className={styles.expiredBox} role="status">
          <h1 className="type-title">Sync ended</h1>
          <p className="type-body" style={{ color: "var(--text-2)" }}>
            {terminatedMessage}
          </p>
          <div>
            <Link href="/sync" className="type-small-strong hairline-link">
              Go to Train Sync
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Unknown or expired code (§11.7 & §12.4 #16)
  if (!session) {
    return (
      <div className={`container ${styles.page}`}>
        <div className={styles.expiredBox}>
          <h1 className="type-title">{expiredRoom ? "Sync expired" : "Sync unavailable"}</h1>
          <p className="type-body" style={{ color: "var(--text-2)" }}>
            {expiredRoom ? "This sync has expired." : ERROR_COPY.invalidOrExpiredSyncCode}
          </p>
          <div>
            <Link href="/sync" className="type-small-strong hairline-link">
              {expiredRoom ? "Start a new sync" : "Go to Train Sync"}
            </Link>
          </div>
        </div>

        {SAMPLE_DATA_ONLY && <PreviewLinksBar currentCode={normalized} />}
      </div>
    );
  }

  // Non-rider visiting an open link `/sync/W8T2N9` -> join panel pre-filled (works even if room already planned for 2..3 riders)
  if (!isParticipant && !watchOnly && !session.isLocked && session.riders.length < 4) {
    return (
      <SyncRoomJoinGate
        session={session}
        joinOrigin={room.joinOrigin}
        joinName={room.joinName}
        joinError={room.joinError}
        joinBusy={room.joinBusy}
        joinAvailability={room.joinAvailability}
        blockedByActiveTrip={hasActiveSoloTrip}
        onSelectOrigin={(id) => {
          room.setJoinOrigin(id);
          room.setJoinError(null);
        }}
        onChangeName={room.setJoinName}
        onSubmit={(e) => {
          if (hasActiveSoloTrip) {
            e.preventDefault();
            return;
          }
          void room.handleJoinRoom(e);
        }}
        onWatchOnly={() => setWatchOnly(true)}
      />
    );
  }

  const activeDisplayLeg = activeLeg;
  const showCountdown = Boolean(countdownState) && session.status !== "WAITING";
  const pendingRequests = session.pendingRequests ?? [];

  const checkinState = deriveCheckinControlsState({
    session,
    myRider,
    activeLeg: activeDisplayLeg,
    nowSec,
    nowMs: liveNowMs > 0 ? liveNowMs : coarseNowMs,
    isRecognizedRider,
    sampleDataOnly: SAMPLE_DATA_ONLY,
  });

  const checkinControls =
    checkinState.visible && myRider ? (
      <div className={styles.checkinSection}>
        {checkinState.inBoardingWindow && activeDisplayLeg && (
          <div className={styles.checkinStack}>
            {displayLegIdx > 0 && (
              <p className="type-small-strong" style={{ color: "var(--text-1)" }}>
                Transfer at {getStationName(activeDisplayLeg.originStationId)} · Platform{" "}
                {activeDisplayLeg.originPlatformCode} at{" "}
                {formatClockTime(activeDisplayLeg.departureSec)} — did you board?
              </p>
            )}
            <div className={styles.checkinBar}>
              <Button
                variant="primary"
                disabled={room.progressBusy}
                onClick={() => void room.handleProgressAction("BOARDED", activeDisplayLeg.tripId)}
              >
                Boarded
              </Button>
              <Button
                variant="secondary"
                disabled={room.progressBusy}
                onClick={() => void room.handleProgressAction("MISSED", activeDisplayLeg.tripId)}
              >
                Missed
              </Button>
            </div>
          </div>
        )}

        {checkinState.isOnBoard && (
          <div className={styles.checkinStack}>
            <div className={styles.checkinBar}>
              {checkinState.showArrivedButton ? (
                <Button
                  variant="primary"
                  disabled={room.progressBusy}
                  onClick={() => void room.handleProgressAction("ARRIVED")}
                >
                  Arrived
                </Button>
              ) : (
                <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
                  {myRider.departedLegTripId === null ? "Checked in" : "On board"}
                  {(() => {
                    const live = myRider.liveTrainStatus;
                    if (!live?.nextStationId) {
                      return myRider.departedLegTripId === null ? " · waiting for train" : "";
                    }
                    const preDepartureBeforeOrigin =
                      myRider.departedLegTripId === null &&
                      activeDisplayLeg !== undefined &&
                      live.nextStationId !== activeDisplayLeg.originStationId &&
                      (live.stopIndex === undefined ||
                        live.stopIndex < activeDisplayLeg.originStopIndex);
                    if (preDepartureBeforeOrigin) {
                      return " · train on the way";
                    }
                    return ` · ${live.status === "AT_STATION" ? "At" : "Next"} ${getStationName(live.nextStationId)}`;
                  })()}
                </span>
              )}
              {checkinState.showOverrideRevertButton &&
                checkinState.overrideRevertRemainingSec !== null && (
                  <OverrideRevertButton
                    remainingSec={checkinState.overrideRevertRemainingSec}
                    busy={room.progressBusy}
                    onRevert={() => void room.handleUndoOverride()}
                  />
                )}
              {checkinState.showNotOnThisTrain && (
                <Button
                  variant="quiet"
                  disabled={room.progressBusy}
                  onClick={() => void room.handleProgressAction("UNDO_BOARDED")}
                >
                  Not on this train?
                </Button>
              )}
              {checkinState.showMissedStopInBoardedBar && (
                <Button
                  variant={myRider.progress === "ARRIVAL_PROMPT" ? "secondary" : "quiet"}
                  disabled={room.progressBusy}
                  onClick={() => void room.handleProgressAction("MISSED_STOP")}
                >
                  Missed stop
                </Button>
              )}
            </div>
            {(() => {
              const liveLength = myRider.liveTrainStatus?.trainLength;
              const carLength =
                liveLength && liveLength >= 2 && liveLength <= 10
                  ? liveLength
                  : myRider.carPosition?.mode === "car"
                    ? myRider.carPosition.totalCars
                    : null;
              return (
                <div className={styles.carSelectRow}>
                  <label
                    htmlFor={carSelectId}
                    className="type-small"
                    style={{ color: "var(--text-2)" }}
                  >
                    Car:
                  </label>
                  <select
                    id={carSelectId}
                    className={`${styles.carSelect} tnum`}
                    value={encodeCarPosition(myRider.carPosition)}
                    disabled={room.carBusy}
                    onChange={(e) =>
                      void room.handleSelectCar(decodeCarPosition(e.target.value, carLength))
                    }
                  >
                    <option value="">Not set</option>
                    <option value="zone:front">Front</option>
                    <option value="zone:middle">Middle</option>
                    <option value="zone:back">Back</option>
                    {carLength &&
                      Array.from({ length: carLength }, (_, i) => i + 1).map((carNum) => (
                        <option key={carNum} value={`car:${carNum}`}>
                          {`#${carNum}`}
                        </option>
                      ))}
                  </select>
                </div>
              );
            })()}
          </div>
        )}

        {checkinState.showStandaloneArrivedButton && (
          <div className={styles.checkinBar}>
            <Button
              variant="primary"
              disabled={room.progressBusy}
              onClick={() => void room.handleProgressAction("ARRIVED")}
            >
              Arrived
            </Button>
          </div>
        )}

        {checkinState.showReadyToggle && (
          <ReadyModeControl
            readyValue={checkinState.readyValue}
            readyBusy={room.readyBusy}
            lastReadyToggleAtMs={
              checkinState.readyValue === "ON_TIME"
                ? session.riders.reduce<number | null>(
                    (latest, r) =>
                      r.lastReadyToggleAtMs != null &&
                      (latest === null || r.lastReadyToggleAtMs > latest)
                        ? r.lastReadyToggleAtMs
                        : latest,
                    null,
                  )
                : myRider.lastReadyToggleAtMs
            }
            onChange={(nextMode) => void room.handleReadyMode(nextMode)}
          />
        )}

        {checkinState.showOverrideControl && (
          <div className={styles.checkinBar}>
            <Button
              variant="quiet"
              disabled={room.progressBusy || room.overrideBusyTripId !== null}
              onClick={() => void room.openOverrideModal()}
            >
              {session.status === "WAITING"
                ? "Already on a train?"
                : "Already on a different train?"}
            </Button>
          </div>
        )}

        {checkinState.showMissedStopStandalone && (
          <div className={styles.checkinBar}>
            <Button
              variant="quiet"
              disabled={room.progressBusy}
              onClick={() => void room.handleProgressAction("MISSED_STOP")}
            >
              Missed stop
            </Button>
          </div>
        )}
      </div>
    ) : null;

  const destinationLabel = session.destination
    ? getStationName(session.destination)
    : "Meet on train";
  const showHostActions = isHost && Boolean(myRiderToken) && !SAMPLE_DATA_ONLY;
  const showGuestSuggest =
    !isHost && isRecognizedRider && Boolean(myRiderToken) && !SAMPLE_DATA_ONLY;

  return (
    <div className={`container ${styles.page}`}>
      <h1 className="sr-only">Train Sync {formatShareCode(session.code)}</h1>

      <div className={styles.layoutGrid}>
        {/* Left 7 columns */}
        <div className={styles.leftCol}>
          <SyncStatusBanner
            session={session}
            myRiderId={myRiderId}
            boardInMinutes={boardInMinutes}
            onFindNewPlan={
              isRecognizedRider || SAMPLE_DATA_ONLY ? room.handleFindNewPlan : undefined
            }
            onChangeOrigin={
              isRecognizedRider && myRider && myRiderToken
                ? () => {
                    room.setEditOrigin(myRider.origin);
                    room.setEditLabel(myRider.label);
                    room.setEditError(null);
                    room.setEditingSelf(true);
                  }
                : undefined
            }
            onLeaveSync={isRecognizedRider && !SAMPLE_DATA_ONLY ? room.handleLeaveSync : undefined}
            onReturnSync={
              isRecognizedRider && myRider && !SAMPLE_DATA_ONLY && session.status === "COMPLETED"
                ? room.handleReturnSync
                : undefined
            }
            onOpenRoomSettings={() => room.setRoomSettingsOpen(true)}
            returnBusy={room.returnBusy}
            savedToLogbook={Boolean(savedSyncReceipt)}
            onRemoveFromLogbook={
              savedSyncReceipt
                ? () => {
                    const snapshot = savedSyncReceipt;
                    removeSyncRideReceipt(snapshot.id);
                    setSavedSyncReceipt(null);
                    showToast("Removed from logbook", {
                      actionLabel: "Undo",
                      onAction: () => {
                        restoreSyncRideReceipt(snapshot);
                        setSavedSyncReceipt(snapshot);
                      },
                    });
                  }
                : undefined
            }
          />

          {session.lastChangeSummary &&
            (session.status === "ADJUSTED" || session.status === "BROKEN") && (
              <p className="type-small" style={{ color: "var(--text-2)" }}>
                {session.lastChangeSummary}
              </p>
            )}

          {room.incomingNudgeFrom &&
            myRider &&
            (myRider.progress === "BOARDING_PROMPT" || myRider.progress === "ASSUMED_MISSED") && (
              <div className={`${styles.controlCard} ${styles.attentionCard}`} role="status">
                <p className="type-small-strong">
                  {myRider.progress === "BOARDING_PROMPT"
                    ? `${room.incomingNudgeFrom} nudged you — are you catching ${
                        activeDisplayLeg
                          ? `the ${formatClockTime(activeDisplayLeg.departureSec)} `
                          : "your "
                      }train?`
                    : `${room.incomingNudgeFrom} nudged you — did you make your train?`}
                </p>
                <div className={styles.rightActions}>
                  <Button
                    variant="primary"
                    disabled={room.progressBusy}
                    onClick={() =>
                      void room.handleProgressAction("BOARDED", activeDisplayLeg?.tripId)
                    }
                  >
                    Boarded
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={room.progressBusy}
                    onClick={() =>
                      void room.handleProgressAction("MISSED", activeDisplayLeg?.tripId)
                    }
                  >
                    Missed
                  </Button>
                  <Button variant="quiet" onClick={() => room.setIncomingNudgeFrom(null)}>
                    Dismiss
                  </Button>
                </div>
              </div>
            )}

          {myRider?.progress === "ASSUMED_MISSED" && (
            <div className={`${styles.controlCard} ${styles.attentionCard}`} role="status">
              <p className="type-small-strong">
                Looks like you missed the{" "}
                {activeDisplayLeg ? `${formatClockTime(activeDisplayLeg.departureSec)} ` : ""}train
              </p>
              <p className="type-small" style={{ color: "var(--text-2)" }}>
                Confirm so we can switch the group to the next train, or let us know if you made it
                aboard.
              </p>
              <div className={styles.rightActions}>
                <Button
                  variant="primary"
                  disabled={room.progressBusy}
                  onClick={() => void room.handleProgressAction("MADE_IT")}
                >
                  I actually made it
                </Button>
                <Button
                  variant="secondary"
                  disabled={room.progressBusy}
                  onClick={() => void room.handleProgressAction("SWITCH_TO_STANDBY")}
                >
                  Switch to next train
                </Button>
              </div>
            </div>
          )}

          {myRider &&
            myRider.progress !== "ASSUMED_MISSED" &&
            myRider.assumedMissedTripId &&
            myRider.undoDeadlineMs != null &&
            coarseNowMs > 0 &&
            coarseNowMs <= myRider.undoDeadlineMs && (
              <div className={styles.controlCard} role="status">
                <div className={styles.rightActions}>
                  <span className="type-small" style={{ color: "var(--text-2)" }}>
                    {session.status === "NO_SERVICE_REMAINING"
                      ? "Missed the last train"
                      : "Switched to next train"}
                  </span>
                  <Button
                    variant="quiet"
                    disabled={room.progressBusy}
                    onClick={() => void room.handleProgressAction("MADE_IT")}
                  >
                    I made the earlier train
                  </Button>
                </div>
              </div>
            )}

          {myRider?.progress === "MISSED_STOP" && (
            <div className={`${styles.controlCard} ${styles.attentionCard}`} role="status">
              <p className="type-small-strong">Missed your stop</p>
              <p className="type-small" style={{ color: "var(--text-2)" }}>
                {myRider.missedStopRecovery
                  ? `Get off at ${getStationName(myRider.missedStopRecovery.overshootStationId)} and take the ${myRider.missedStopRecovery.returnHeadsign} train (Platform ${myRider.missedStopRecovery.returnPlatformCode}) at ${formatClockTime(myRider.missedStopRecovery.departureSec)} back toward ${getStationName(myRider.missedStopRecovery.targetStationId)}.`
                  : `Get off at the next station and take the opposite-direction train back toward ${getStationName(activeDisplayLeg?.destinationStationId ?? session.destination ?? session.itinerary?.meetStationId ?? myRider.origin)}.`}
              </p>
              <div>
                <Button
                  variant="secondary"
                  disabled={room.progressBusy}
                  onClick={() => void room.handleProgressAction("UNDO_TRANSFER")}
                >
                  I&apos;m back on track
                </Button>
              </div>
            </div>
          )}

          {myRider?.progress === "LIKELY_ARRIVED" &&
            (!myRider.undoDeadlineMs ||
              coarseNowMs === 0 ||
              coarseNowMs <= myRider.undoDeadlineMs) && (
              <div className={styles.controlCard} role="status">
                <div className={styles.rightActions}>
                  <span className="type-small" style={{ color: "var(--text-2)" }}>
                    Looks like you arrived
                  </span>
                  <Button
                    variant="quiet"
                    disabled={room.progressBusy}
                    onClick={() => void room.handleProgressAction("UNDO_TRANSFER")}
                  >
                    Undo
                  </Button>
                </div>
              </div>
            )}

          {!isRecognizedRider && !SAMPLE_DATA_ONLY && (
            <div className={styles.controlCard}>
              <p className="type-small" style={{ color: "var(--text-2)" }}>
                {session.isLocked
                  ? "This sync is locked by the host (read-only view)."
                  : session.riders.length >= 4
                    ? "Room is full (4/4 riders · read-only view)."
                    : "Viewing live sync."}
              </p>
              {!session.isLocked && session.riders.length < 4 && (
                <div>
                  <Button variant="secondary" onClick={() => setWatchOnly(false)}>
                    Join this sync
                  </Button>
                </div>
              )}
            </div>
          )}

          {pendingRequests.map((pendingReq) => (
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
                {isHost && (
                  <>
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
                  </>
                )}
                {pendingReq.riderId === myRiderId && (
                  <Button
                    variant="quiet"
                    disabled={room.suggestBusy}
                    onClick={() => void room.handleCancelRequest(pendingReq.id)}
                  >
                    Cancel request
                  </Button>
                )}
              </div>
            </div>
          ))}

          {(offline || socketDisconnected) && (
            <p className="type-small" style={{ color: "var(--text-2)" }}>
              You&apos;ll get updates automatically when you&apos;re back online.
            </p>
          )}

          {session.status === "WAITING" && (
            <div className={styles.waitingShareMobile}>
              <ShareCard code={session.code} expiresAtMs={session.expiresAtMs} />
            </div>
          )}

          {showCountdown && countdownState && (
            <div className={styles.planCard}>
              <div className={`${styles.planCardSection} ${styles.planCardCountdown}`}>
                <SyncCountdown
                  label={countdownState.label}
                  minutes={countdownState.minutes}
                  targetTimeSec={countdownState.targetTimeSec}
                  countdownKind={countdownState.countdownKind}
                  headlineOverride={countdownState.headlineOverride}
                  subtitle={heroSubtitle}
                  lineId={activeDisplayLeg?.lineId}
                  headsign={activeDisplayLeg?.headsign}
                  stationName={heroStationName}
                  platformCode={heroPlatformCode}
                  clockTime={heroClockTime}
                  nextSummary={heroNextSummary}
                  actions={checkinControls}
                  changed={Boolean(session.changedFields?.departureTime)}
                  changeTriggerKey={triggerKey}
                />
                {(() => {
                  const currentRiderPlan =
                    activeItinerary?.riders.find((r) => r.riderId === myRiderId) ??
                    activeItinerary?.riders[0];
                  const nextXfer = currentRiderPlan?.transfers[displayLegIdx];
                  const nextCue = nextXfer ? formatTransferCue(nextXfer) : null;
                  const showXferCue = nextCue && nextCue.tone !== "muted";
                  if (!activeDisplayLeg?.isLastTrain && !showXferCue) return null;
                  return (
                    <div
                      className="type-small"
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: "6px 10px",
                        alignItems: "center",
                        marginTop: 8,
                      }}
                    >
                      {activeDisplayLeg?.isLastTrain && (
                        <span
                          style={{
                            color: "var(--signal-attention)",
                            fontWeight: 600,
                          }}
                        >
                          Last train tonight
                        </span>
                      )}
                      {showXferCue && nextCue && (
                        <span
                          style={{
                            color:
                              nextCue.tone === "critical"
                                ? "var(--signal-critical)"
                                : "var(--signal-attention)",
                          }}
                        >
                          {getStationName(nextXfer!.stationId)}: {nextCue.text}
                          {session.itinerary?.nextBackupMeetTimeSec != null
                            ? ` · Backup ${formatClockTime(session.itinerary.nextBackupMeetTimeSec)}`
                            : ""}
                        </span>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {!showCountdown && checkinControls && (
            <div className={styles.planCard}>
              {session.status === "WAITING" &&
                myRider?.progress === "BOARDED" &&
                myRider.boardedTripId && (
                  <div className={styles.overrideSoloCard}>
                    <div className={styles.overrideTrainTitle}>
                      {myRider.liveTrainStatus?.lineId && (
                        <LineTag lineId={myRider.liveTrainStatus.lineId} />
                      )}
                      <span className="type-small-strong">
                        {myRider.liveTrainStatus?.headsign
                          ? `${myRider.liveTrainStatus.headsign} train`
                          : "Train locked in"}
                      </span>
                    </div>
                    <p className="type-small" style={{ color: "var(--text-2)" }}>
                      Waiting for friends to join — the group will plan around this train.
                    </p>
                  </div>
                )}
              {checkinControls}
            </div>
          )}

          {activeItinerary && (
            <div className={styles.routeCard}>
              <p className="type-small-strong" style={{ color: "var(--text-2)" }}>
                {session.status === "BROKEN" && session.brokenReplacementItinerary
                  ? "New plan"
                  : "Group route"}
              </p>
              <MergeDiagram
                itinerary={activeItinerary}
                riderNames={session.riders.map((r) => r.label || r.id)}
                localRiderId={myRiderId}
                localProgress={myRider?.progress}
                localActiveLegIndex={myRider?.activeLegIndex ?? 0}
                localDepartedLegTripId={myRider?.departedLegTripId}
                changedFields={session.changedFields}
                changeTriggerKey={triggerKey}
                collapsibleInstructions
              />
            </div>
          )}
        </div>

        {/* Right 5 columns */}
        <aside className={styles.rightCol} aria-label="Sync details">
          {session.status === "WAITING" && (
            <div className={styles.waitingShareDesktop}>
              <ShareCard code={session.code} expiresAtMs={session.expiresAtMs} />
            </div>
          )}

          <div className={styles.metaCard}>
            <RiderList
              session={session}
              myRiderId={myRiderId}
              busyRiderId={room.actionBusyRiderId}
              onEditSelf={
                isRecognizedRider && myRider && myRiderToken
                  ? () => {
                      room.setEditOrigin(myRider.origin);
                      room.setEditLabel(myRider.label);
                      room.setEditError(null);
                      room.setEditingSelf((open) => !open);
                    }
                  : undefined
              }
              onRemoveRider={isHost && myRiderToken ? room.handleRemoveRider : undefined}
              onTransferHost={isHost && myRiderToken ? room.handleTransferHost : undefined}
              onNudgeRider={
                isHost && myRiderToken && !SAMPLE_DATA_ONLY ? room.handleNudgeRider : undefined
              }
              nudgeBusyRiderId={room.nudgeBusyRiderId}
              nowMs={coarseNowMs}
            />

            {room.editingSelf && myRider && <EditSelfForm room={room} />}

            <div className={styles.desktopTripSettings}>
              <TripSettingsContent
                room={room}
                session={session}
                destinationLabel={destinationLabel}
                showHostActions={showHostActions}
                showGuestSuggest={showGuestSuggest}
              />
            </div>
          </div>

          <button
            type="button"
            className={styles.mobileSettingsTrigger}
            onClick={() => room.setRoomSettingsOpen(true)}
          >
            <span
              className={`type-small tnum ${styles.mobileSettingsSummary}`}
              style={{ color: "var(--text-2)" }}
            >
              {destinationLabel} · {session.padding.minMinutes}–{session.padding.maxMinutes}m ·{" "}
              {session.isLocked ? "Locked" : "Open"}
            </span>
            <span
              className={`type-small-strong ${styles.mobileSettingsAction}`}
              style={{ color: "var(--text-1)" }}
            >
              Room settings ›
            </span>
          </button>
        </aside>
      </div>

      <RoomSettingsModal
        room={room}
        session={session}
        destinationLabel={destinationLabel}
        showHostActions={showHostActions}
        showGuestSuggest={showGuestSuggest}
      />

      <BufferModal room={room} open={room.bufferModalOpen && isHost && Boolean(session)} />

      <OverrideTrainModal
        room={room}
        open={room.overrideModalOpen && isRecognizedRider && Boolean(session)}
      />

      {SAMPLE_DATA_ONLY && (
        <PreviewLinksBar currentCode={normalized} onTriggerAdjust={room.triggerPreviewAdjust} />
      )}
    </div>
  );
}

function OverrideRevertButton({
  remainingSec,
  busy,
  onRevert,
}: {
  remainingSec: number;
  busy: boolean;
  onRevert: () => void;
}) {
  const mins = Math.floor(remainingSec / 60);
  const secs = String(remainingSec % 60).padStart(2, "0");

  return (
    <Button variant="quiet" disabled={busy} onClick={onRevert}>
      Revert train ({mins}:{secs})
    </Button>
  );
}

function ReadyModeControl({
  readyValue,
  readyBusy,
  lastReadyToggleAtMs,
  onChange,
}: {
  readyValue: "ON_TIME" | "CATCH_NEXT";
  readyBusy: boolean;
  lastReadyToggleAtMs?: number | null;
  onChange: (nextMode: "ON_TIME" | "CATCH_NEXT") => void;
}) {
  const nowMs = useClockNowMs();
  const readyCooldownSec =
    lastReadyToggleAtMs != null && nowMs > 0
      ? Math.max(0, Math.ceil((lastReadyToggleAtMs + READY_TOGGLE_COOLDOWN_MS - nowMs) / 1000))
      : 0;

  return (
    <div className={styles.checkinStack}>
      <div className={styles.checkinBar}>
        <SegmentedControl
          ariaLabel="Train readiness"
          disabled={readyBusy || readyCooldownSec > 0}
          value={readyValue}
          onChange={onChange}
          options={[
            { value: "ON_TIME", label: "On time" },
            { value: "CATCH_NEXT", label: "Catch next train" },
          ]}
        />
      </div>
      {readyCooldownSec > 0 ? (
        <p className="type-small tnum" style={{ color: "var(--text-2)" }}>
          Switch available in {readyCooldownSec}s
        </p>
      ) : (
        readyValue === "CATCH_NEXT" && (
          <p className="type-small" style={{ color: "var(--text-2)" }}>
            Switched to next train — switch back before the earlier train leaves
          </p>
        )
      )}
    </div>
  );
}

function PreviewLinksBar({
  currentCode,
  onTriggerAdjust,
}: {
  currentCode: string;
  onTriggerAdjust?: () => void;
}) {
  return (
    <section className={styles.previewBar} aria-label="Sync UI fixture switcher">
      <span className="type-small" style={{ color: "var(--text-3)" }}>
        Preview states
      </span>
      <div className={styles.previewChips}>
        {SYNC_PREVIEW_LINKS.map((item) => (
          <Link key={item.code} href={`/sync/${item.code}`}>
            <FilterChip selected={currentCode === item.code}>{item.label}</FilterChip>
          </Link>
        ))}
        {onTriggerAdjust && (
          <Button variant="quiet" onClick={onTriggerAdjust}>
            Replay time-shift highlight
          </Button>
        )}
      </div>
    </section>
  );
}
