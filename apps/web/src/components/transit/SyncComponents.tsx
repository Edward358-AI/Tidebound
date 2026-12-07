"use client";

import type { StationId } from "@tidebound/bart-data";
import {
  formatCarPosition,
  toServiceClock,
  type SyncAvailabilityResult,
  type TripLeg,
} from "@tidebound/bart-math";
import { formatSyncBreakReason } from "@tidebound/bart-ui";
import { Check, Copy, MoreHorizontal, Share2, SlidersHorizontal } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Button, ButtonLink, IconButton } from "@/components/ui/Button";
import { ChangedValue } from "@/components/ui/ChangedValue";
import { LineTag } from "@/components/ui/LineTag";
import { SignalGlyph, type SignalTone } from "@/components/ui/SignalGlyph";
import { getStationName, lineById } from "@/lib/bart-static";
import { formatClockTime, formatEpochClockTime, formatShareCode } from "@/lib/format";
import { MOCK_NOW_SEC, SAMPLE_DATA_ONLY } from "@/lib/sample-mode";
import { useClockNowMs, useElapsedTickSec, usePreferences } from "@/lib/preferences";
import {
  pickLocalRiderPlan,
  resolveBreakBannerActor,
  resolveRiderActiveLocation,
} from "@/lib/sync-perspective";
import type { SyncSession, SyncSessionRider } from "@/lib/types";

import styles from "./SyncComponents.module.css";

function useCopySyncLink(code: string) {
  const { showToast } = usePreferences();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const shareUrl =
      typeof window !== "undefined" ? `${window.location.origin}/sync/${code}` : `/sync/${code}`;
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok && typeof document !== "undefined") {
      try {
        const el = document.createElement("textarea");
        el.value = shareUrl;
        el.setAttribute("readonly", "");
        el.style.position = "fixed";
        el.style.opacity = "0";
        document.body.appendChild(el);
        el.select();
        ok = document.execCommand("copy");
        document.body.removeChild(el);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      showToast("Link copied");
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      showToast("Could not copy link");
    }
  };

  return { copied, handleCopy };
}

export function SyncStatusBanner({
  session,
  myRiderId,
  onFindNewPlan,
  onChangeOrigin,
  onLeaveSync,
  onReturnSync,
  onOpenRoomSettings,
  returnBusy = false,
}: {
  session: SyncSession;
  myRiderId?: string | null;
  boardInMinutes?: number | null;
  onFindNewPlan?: () => void;
  onChangeOrigin?: () => void;
  onLeaveSync?: () => void;
  onReturnSync?: () => void;
  onOpenRoomSettings?: () => void;
  returnBusy?: boolean;
}) {
  const { copied, handleCopy } = useCopySyncLink(session.code);
  const spacedCode = formatShareCode(session.code);
  const showInlineCode = session.status !== "WAITING";
  const myRider = myRiderId ? (session.riders.find((r) => r.id === myRiderId) ?? null) : null;
  const localPlan = pickLocalRiderPlan(session.itinerary, myRiderId);
  const legIdx = localPlan
    ? Math.min(Math.max(0, myRider?.activeLegIndex ?? 0), Math.max(0, localPlan.legs.length - 1))
    : 0;
  const activeLeg = localPlan?.legs[legIdx] ?? localPlan?.legs[0];
  const activeLineName = activeLeg
    ? (lineById.get(activeLeg.lineId)?.name ?? activeLeg.lineId)
    : "";

  let tone: SignalTone = "muted";
  let headline = session.riders.length > 1 ? "Waiting to plan" : "Waiting for riders";
  let supporting = "Share the code below so friends can join.";
  let borderColor = "var(--border-strong)";
  let isCompactOk = false;

  if ((session.status === "SYNC_OK" || session.status === "ADJUSTED") && session.itinerary) {
    const isAdjusted = session.status === "ADJUSTED";
    if (myRider?.progress === "MISSED_STOP") {
      tone = "attention";
      borderColor = "var(--signal-attention)";
      headline = "Missed your stop";
      supporting = myRider.missedStopRecovery
        ? `Get off at ${getStationName(myRider.missedStopRecovery.overshootStationId)} and head back to ${getStationName(myRider.missedStopRecovery.targetStationId)}.`
        : "Exit at the next stop and head back toward your stop.";
    } else if (myRider?.progress === "ASSUMED_MISSED") {
      tone = "attention";
      borderColor = "var(--signal-attention)";
      headline = "Missed train?";
      supporting = "Confirm whether you made your train or switch to the next departure.";
    } else if (!isAdjusted) {
      tone = "fine";
      borderColor = "var(--border-strong)";
      headline = "In sync";
      supporting = "";
      isCompactOk = true;
    } else {
      tone = "attention";
      borderColor = "var(--signal-attention)";
      if (myRider?.progress === "BOARDED" && activeLeg) {
        if (!session.planChanged) {
          tone = "fine";
          borderColor = "var(--border-strong)";
          headline = "In sync";
          supporting = "";
          isCompactOk = true;
        } else {
          headline = "Plan updated";
          supporting =
            localPlan && legIdx < localPlan.legs.length - 1
              ? `On board to ${getStationName(activeLeg.destinationStationId)} · transfer around ${formatClockTime(activeLeg.arrivalSec)}.`
              : `On board to ${getStationName(activeLeg.destinationStationId)} · arrives ${formatClockTime(activeLeg.arrivalSec)}.`;
        }
      } else if (myRider?.progress === "ARRIVAL_PROMPT" && activeLeg) {
        if (!session.planChanged) {
          tone = "fine";
          borderColor = "var(--border-strong)";
          headline = `Approaching ${getStationName(activeLeg.destinationStationId)}`;
          supporting = "";
          isCompactOk = true;
        } else {
          headline = "Plan updated";
          supporting = `Approaching ${getStationName(activeLeg.destinationStationId)} — get ready to exit.`;
        }
      } else if (myRider?.progress === "ARRIVED" || myRider?.progress === "LIKELY_ARRIVED") {
        const destName = getStationName(
          session.destination ?? session.itinerary.destination ?? session.itinerary.meetStationId,
        );
        if (!session.planChanged) {
          tone = "fine";
          borderColor = "var(--border-strong)";
          headline = "Arrived";
          supporting = destName;
          isCompactOk = true;
        } else {
          headline = "Plan updated";
          supporting = `Arrived at ${destName}.`;
        }
      } else if (localPlan && activeLeg) {
        if (session.planChanged) {
          headline = "New train";
          supporting = `Board the ${formatClockTime(activeLeg.departureSec)} ${activeLineName} line train at Platform ${activeLeg.originPlatformCode}.`;
        } else {
          headline = "Plan updated";
          const diffMin = Math.round(
            (activeLeg.departureSec - activeLeg.scheduledDepartureSec) / 60,
          );
          const actual = formatClockTime(activeLeg.departureSec);
          supporting =
            diffMin !== 0
              ? `Running ${Math.abs(diffMin)} min ${diffMin > 0 ? "late" : "early"} — now departs ${actual}. Same train as the group.`
              : (session.lastChangeSummary ??
                `Board at ${getStationName(activeLeg.originStationId)} at ${actual}, Platform ${activeLeg.originPlatformCode}.`);
        }
      } else {
        headline = "Plan updated";
        supporting = `Meet at ${getStationName(session.itinerary.meetStationId)} at ${formatClockTime(session.itinerary.meetTimeSec)}.`;
      }
    }
  } else if (session.status === "PAUSED") {
    tone = "muted";
    borderColor = "var(--border-strong)";
    headline = "Sync paused";
    supporting =
      "Paused after missed departures without check-in. Tap Resume sync when you're ready.";
  } else if (session.status === "BROKEN") {
    tone = "critical";
    borderColor = "var(--signal-critical)";
    headline = "This plan no longer works";
    const reason = session.lastBreakReasons[0];
    if (reason) {
      const { isSelf, friendLabel } = resolveBreakBannerActor(session, myRiderId, reason);
      supporting = formatSyncBreakReason(reason.kind, {
        isSelf,
        stationName: reason.stationId ? getStationName(reason.stationId) : undefined,
        friendLabel,
      });
    } else {
      supporting = "A delay broke the connection.";
    }
  } else if (session.status === "NO_SERVICE") {
    tone = "critical";
    borderColor = "var(--signal-critical)";
    headline = "No service right now";
    supporting =
      session.unplannableReason?.message ?? "No matching trains are running for this sync.";
  } else if (session.status === "NO_SERVICE_REMAINING") {
    const isBoarded =
      (myRider?.progress === "BOARDED" || myRider?.progress === "ARRIVAL_PROMPT") && activeLeg;
    tone = isBoarded ? "attention" : "critical";
    borderColor = isBoarded ? "var(--signal-attention)" : "var(--signal-critical)";
    headline = isBoarded ? "No more partner trains tonight" : "No trains left tonight";
    supporting = isBoarded
      ? `Stay on board to ${getStationName(activeLeg.destinationStationId)} (arrives ${formatClockTime(activeLeg.arrivalSec)}).`
      : (session.unplannableReason?.message ??
        "No compatible trains remain for today's service. Try another station or leave the sync.");
  } else if (session.status === "COMPLETED") {
    tone = "fine";
    borderColor = "var(--border-strong)";
    headline = "Everyone arrived";
    supporting = session.destination
      ? `All riders reached ${getStationName(session.destination)}.`
      : "All riders reached the meeting station.";
  }

  return (
    <div
      className={`${styles.banner} ${isCompactOk ? styles.bannerCompact : ""}`}
      style={{ borderColor }}
      role="status"
      aria-live={
        session.status === "BROKEN" ||
        session.status === "NO_SERVICE" ||
        session.status === "NO_SERVICE_REMAINING"
          ? "assertive"
          : "polite"
      }
    >
      <div className={styles.bannerHeader}>
        <div className={styles.bannerTop}>
          <SignalGlyph tone={tone} size={11} />
          <h2 className="type-subheading">{headline}</h2>
        </div>

        <div className={styles.bannerCodeRow}>
          {showInlineCode && (
            <>
              <span className="type-small-strong tnum" aria-label={`Sync code ${spacedCode}`}>
                <span className={styles.bannerCodeLabel}>Code </span>
                {spacedCode}
              </span>
              <IconButton
                aria-label="Copy link"
                onClick={handleCopy}
                className={styles.bannerCopyBtn}
              >
                {copied ? (
                  <Check size={16} strokeWidth={1.5} />
                ) : (
                  <Copy size={16} strokeWidth={1.5} />
                )}
              </IconButton>
            </>
          )}
          {onOpenRoomSettings && (
            <IconButton
              aria-label="Room settings"
              onClick={onOpenRoomSettings}
              className={`${styles.bannerCopyBtn} ${styles.bannerSettingsBtn}`}
            >
              <SlidersHorizontal size={16} strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      </div>
      {supporting && (
        <p className="type-small" style={{ color: "var(--text-2)" }}>
          {supporting}
        </p>
      )}
      {(session.status === "BROKEN" ||
        session.status === "NO_SERVICE" ||
        session.status === "PAUSED") &&
        !session.brokenReplacementItinerary &&
        onFindNewPlan && (
          <div style={{ paddingTop: "4px" }}>
            <Button variant="primary" onClick={onFindNewPlan}>
              {session.status === "PAUSED"
                ? "Resume sync"
                : session.status === "NO_SERVICE"
                  ? "Check again"
                  : "Find a new plan"}
            </Button>
          </div>
        )}
      {session.status === "NO_SERVICE_REMAINING" && (onChangeOrigin || onLeaveSync) && (
        <div className={styles.bannerActions}>
          {onChangeOrigin && (
            <Button variant="primary" onClick={onChangeOrigin}>
              Change my station
            </Button>
          )}
          {onLeaveSync && (
            <Button variant="secondary" onClick={onLeaveSync}>
              Leave sync
            </Button>
          )}
        </div>
      )}
      {session.status === "COMPLETED" && onReturnSync && (
        <div className={styles.bannerActions}>
          <Button variant="primary" disabled={returnBusy} onClick={onReturnSync}>
            {returnBusy ? "Starting return..." : "Sync the ride back"}
          </Button>
        </div>
      )}
    </div>
  );
}

export function formatLiveCountdownImminent(
  deltaSec: number,
  countdownKind: "departure" | "arrival" = "departure",
): string {
  if (countdownKind === "arrival") return "Arriving now";
  return deltaSec <= -30 ? "Train departed" : "Departing now";
}

function LiveCountdownHeadline({
  label,
  targetTimeSec,
  countdownKind = "departure",
  fallbackMinutes,
  changed,
  changeTriggerKey,
}: {
  label: string;
  targetTimeSec?: number;
  countdownKind?: "departure" | "arrival";
  fallbackMinutes?: number | null;
  changed: boolean;
  changeTriggerKey?: string | number;
}) {
  const nowMs = useClockNowMs();
  const elapsedTickSec = useElapsedTickSec();
  const nowSec = SAMPLE_DATA_ONLY
    ? MOCK_NOW_SEC + elapsedTickSec
    : nowMs > 0
      ? toServiceClock(new Date(nowMs)).timeSec
      : null;
  const deltaSec =
    targetTimeSec !== undefined && nowSec !== null ? targetTimeSec - nowSec : undefined;
  if (deltaSec !== undefined && deltaSec <= 30) {
    const text = formatLiveCountdownImminent(deltaSec, countdownKind);
    return (
      <ChangedValue changed={changed} triggerKey={changeTriggerKey}>
        <span className="type-heading">{text}</span>
      </ChangedValue>
    );
  }
  const minutes = deltaSec !== undefined ? Math.max(1, Math.round(deltaSec / 60)) : fallbackMinutes;
  return (
    <>
      <span className="type-heading">{label} </span>
      <ChangedValue changed={changed} triggerKey={changeTriggerKey}>
        <span className="type-numeric-xl tnum">{minutes ?? "—"}</span>
      </ChangedValue>
      <span className="type-small" style={{ color: "var(--text-2)" }}>
        {" "}
        min
      </span>
    </>
  );
}

export function SyncCountdown({
  label = "Board in",
  minutes,
  targetTimeSec,
  countdownKind = "departure",
  headlineOverride,
  subtitle,
  lineId,
  headsign,
  stationName,
  platformCode,
  clockTime,
  nextSummary,
  actions,
  changed = false,
  changeTriggerKey,
}: {
  label?: string;
  minutes?: number | null;
  targetTimeSec?: number;
  countdownKind?: "departure" | "arrival";
  headlineOverride?: string;
  subtitle?: string;
  lineId?: string;
  headsign?: string;
  stationName?: string;
  platformCode?: string;
  clockTime?: string;
  nextSummary?: string;
  actions?: ReactNode;
  changed?: boolean;
  changeTriggerKey?: string | number;
}) {
  const detailText = subtitle && subtitle !== stationName ? subtitle : "";

  return (
    <div className={styles.countdownBlock}>
      {(lineId || clockTime) && (
        <div className={styles.heroLineStrip}>
          <div className={styles.heroLineLeft}>
            {lineId && <LineTag lineId={lineId} />}
            {headsign && (
              <span className="type-small" style={{ color: "var(--text-2)" }}>
                → {headsign}
              </span>
            )}
          </div>
          {clockTime && <span className="type-small-strong tnum">{clockTime}</span>}
        </div>
      )}

      {stationName && (
        <div className={styles.heroStationRow}>
          <span className={styles.heroStation}>{stationName}</span>
          {platformCode && (
            <span className={`${styles.platformBadge} tnum`}>Platform {platformCode}</span>
          )}
        </div>
      )}

      <p className={styles.countdownHeadline}>
        {headlineOverride ? (
          <ChangedValue changed={changed} triggerKey={changeTriggerKey}>
            <span className="type-heading">{headlineOverride}</span>
          </ChangedValue>
        ) : (
          <LiveCountdownHeadline
            label={label}
            targetTimeSec={targetTimeSec}
            countdownKind={countdownKind}
            fallbackMinutes={minutes}
            changed={changed}
            changeTriggerKey={changeTriggerKey}
          />
        )}
      </p>
      {detailText && (
        <p className="type-small" style={{ color: "var(--text-2)" }}>
          {detailText}
        </p>
      )}
      {actions && <div className={styles.heroActions}>{actions}</div>}
      {nextSummary && (
        <p className={`type-small ${styles.heroNextFooter}`} style={{ color: "var(--text-2)" }}>
          {nextSummary}
        </p>
      )}
    </div>
  );
}

export function ShareCard({ code, expiresAtMs }: { code: string; expiresAtMs: number }) {
  const [canShare, setCanShare] = useState(false);
  const { copied, handleCopy } = useCopySyncLink(code);

  useEffect(() => {
    setCanShare(typeof navigator !== "undefined" && typeof navigator.share === "function");
  }, []);

  const spacedCode = formatShareCode(code);
  const spokenCode = code.toUpperCase().split("").join(" ");

  const handleNativeShare = async () => {
    if (!navigator.share) return;
    try {
      await navigator.share({
        title: "Join my Tidebound sync",
        text: `Code ${spacedCode}. Pick your station and Tidebound puts you both on the same train.`,
        url: `${window.location.origin}/sync/${code}`,
      });
    } catch {
      // User dismissed share sheet.
    }
  };

  return (
    <section className={styles.shareCard} aria-label="Share sync code">
      <p className="type-small" style={{ color: "var(--text-2)" }}>
        Share this code
      </p>
      <p className="type-numeric-xl tnum" aria-label={spokenCode}>
        {spacedCode}
      </p>
      <div className={styles.shareButtons}>
        <Button variant="primary" onClick={handleCopy}>
          {copied ? "Link copied" : "Copy link"}
        </Button>
        {canShare && (
          <Button variant="secondary" onClick={handleNativeShare}>
            <Share2 size={16} strokeWidth={1.5} aria-hidden="true" />
            Share
          </Button>
        )}
      </div>
      <p className="type-small" style={{ color: "var(--text-2)" }}>
        Expires at {formatEpochClockTime(expiresAtMs)}
      </p>
    </section>
  );
}

export type RiderAdminConfirmState = { kind: "remove" | "host"; riderId: string } | null;

export function advanceRiderAdminConfirm(
  current: RiderAdminConfirmState,
  kind: "remove" | "host",
  riderId: string,
): { next: RiderAdminConfirmState; confirmed: boolean } {
  if (current && current.kind === kind && current.riderId === riderId) {
    return { next: null, confirmed: true };
  }
  return { next: { kind, riderId }, confirmed: false };
}

function formatRiderProgressText(
  rider: SyncSessionRider,
  destinationStationId?: StationId | null,
  waitStationId?: StationId | null,
  hasItinerary?: boolean,
  activeLeg?: TripLeg,
): {
  text: string | null;
  tone: SignalTone;
} {
  const status = rider.progress;
  const waitStationName = waitStationId ? getStationName(waitStationId) : null;
  if (!status || status === "WAITING") {
    if (!waitStationName) return { text: null, tone: "muted" };
    return {
      text: hasItinerary ? `At ${waitStationName} · awaiting train` : `At ${waitStationName}`,
      tone: "muted",
    };
  }
  if (status === "BOARDING_PROMPT") {
    const action = (rider.activeLegIndex ?? 0) > 0 ? "transferring soon" : "boarding soon";
    return {
      text: waitStationName
        ? `At ${waitStationName} · ${action}`
        : (rider.activeLegIndex ?? 0) > 0
          ? "Transferring soon"
          : "Boarding soon",
      tone: "attention",
    };
  }
  if (status === "ASSUMED_MISSED") {
    return {
      text: waitStationName ? `At ${waitStationName} · missed train?` : "Missed train?",
      tone: "attention",
    };
  }
  if (status === "MISSED") {
    return {
      text: waitStationName
        ? `At ${waitStationName} · missed train · replanning`
        : "Missed train · replanning",
      tone: "attention",
    };
  }
  if (status === "MISSED_STOP") return { text: "Missed stop · heading back", tone: "attention" };
  if (status === "ARRIVED" || status === "LIKELY_ARRIVED") {
    return {
      text: destinationStationId ? `Arrived at ${getStationName(destinationStationId)}` : "Arrived",
      tone: "fine",
    };
  }
  if (status === "ARRIVAL_PROMPT" && !rider.boardedTripId) {
    return { text: "At station · meeting soon", tone: "fine" };
  }
  const live = rider.liveTrainStatus;
  const carSuffix = rider.carPosition ? ` · ${formatCarPosition(rider.carPosition)}` : "";
  const isPreDeparture =
    status === "BOARDED" && Boolean(rider.boardedTripId) && rider.departedLegTripId === null;
  if (live?.nextStationId) {
    const delayLabel = live.delaySec >= 60 ? ` · +${Math.round(live.delaySec / 60)}m` : "";
    const trainBeforeOrigin =
      isPreDeparture &&
      activeLeg !== undefined &&
      live.nextStationId !== activeLeg.originStationId &&
      (live.stopIndex === undefined || live.stopIndex < activeLeg.originStopIndex);
    if (trainBeforeOrigin) {
      return { text: `Checked in · train on the way${delayLabel}${carSuffix}`, tone: "fine" };
    }
    const nextName = getStationName(live.nextStationId);
    const verb = live.status === "AT_STATION" ? "At" : "Approaching";
    const prefix = isPreDeparture ? "Checked in" : "On train";
    return { text: `${prefix} · ${verb} ${nextName}${delayLabel}${carSuffix}`, tone: "fine" };
  }
  return isPreDeparture
    ? { text: `Checked in · waiting for train${carSuffix}`, tone: "fine" }
    : { text: `On board${carSuffix}`, tone: "fine" };
}

export function RiderList({
  session,
  myRiderId,
  onEditSelf,
  onRemoveRider,
  onTransferHost,
  onNudgeRider,
  nudgeBusyRiderId,
  nowMs = 0,
  busyRiderId,
}: {
  session: SyncSession;
  myRiderId?: string | null;
  onEditSelf?: () => void;
  onRemoveRider?: (riderId: string) => void;
  onTransferHost?: (riderId: string) => void;
  onNudgeRider?: (riderId: string) => void;
  nudgeBusyRiderId?: string | null;
  nowMs?: number;
  busyRiderId?: string | null;
}) {
  const [confirmAction, setConfirmAction] = useState<RiderAdminConfirmState>(null);
  const [openMenuRiderId, setOpenMenuRiderId] = useState<string | null>(null);
  const isHost = Boolean(myRiderId && myRiderId === session.hostRiderId);
  const maxRiders = 4;

  return (
    <div className={styles.riderList} role="list" aria-label="Riders">
      <div className={styles.riderListHeader}>
        <span className="type-small-strong tnum" style={{ color: "var(--text-2)" }}>
          Riders ({session.riders.length}/{maxRiders})
        </span>
        {session.isLocked && <span className={`type-small ${styles.roleBadge}`}>Locked</span>}
      </div>
      {session.riders.map((rider) => {
        const isSelf = myRiderId === rider.id;
        const isRiderHost = rider.id === session.hostRiderId;
        const confirming = confirmAction?.riderId === rider.id ? confirmAction.kind : null;
        const menuOpen = openMenuRiderId === rider.id;
        const isBusy = busyRiderId === rider.id;
        const location = resolveRiderActiveLocation(rider, session);
        const riderLegs = session.itinerary?.riders.find((rp) => rp.riderId === rider.id)?.legs;
        const activeLeg = riderLegs?.[Math.max(0, rider.activeLegIndex ?? 0)];
        const { text: progressText, tone: progressTone } = formatRiderProgressText(
          rider,
          location.arrived ? location.mapStationId : null,
          location.stationId,
          Boolean(session.itinerary),
          activeLeg,
        );
        const boardedTrip = location.boardedTripId;
        const mapHref = boardedTrip
          ? `/map?train=${encodeURIComponent(boardedTrip)}&follow=1&sync=${encodeURIComponent(session.code)}`
          : `/map?station=${encodeURIComponent(location.mapStationId)}&sync=${encodeURIComponent(session.code)}`;
        const canNudge =
          isHost &&
          !isSelf &&
          onNudgeRider &&
          (rider.progress === "BOARDING_PROMPT" || rider.progress === "ASSUMED_MISSED");
        const nudgeCooldown =
          rider.lastNudgedAtMs != null && nowMs > 0 && nowMs - rider.lastNudgedAtMs < 120_000;
        const hasHostAdmin =
          isHost && !isSelf && (Boolean(onTransferHost) || Boolean(onRemoveRider));

        return (
          <div key={rider.id} className={styles.riderRow} role="listitem">
            <div className={styles.riderMetaCol}>
              <div className={styles.riderLeft}>
                <SignalGlyph
                  tone={progressText ? progressTone : isSelf ? "fine" : "muted"}
                  size={9}
                />
                <span className="type-body-strong">{rider.label || "Rider"}</span>
                {isRiderHost && <span className={`type-small ${styles.roleBadge}`}>Host</span>}
                {isSelf && <span className={`type-small ${styles.youBadge}`}>You</span>}
                {!progressText && location.stationId && (
                  <span className="type-small" style={{ color: "var(--text-2)" }}>
                    {getStationName(location.stationId)}
                  </span>
                )}
              </div>
              {progressText && (
                <span
                  className={`type-small tnum ${styles.riderProgress} ${
                    progressTone === "attention" ? styles.riderProgressAttention : ""
                  }`}
                >
                  {progressText}
                </span>
              )}
            </div>

            <div className={styles.riderRight}>
              {!confirming && (
                <ButtonLink href={mapHref} variant="quiet">
                  {boardedTrip ? "Track" : "Map"}
                </ButtonLink>
              )}
              {isSelf && onEditSelf && (
                <Button variant="quiet" onClick={onEditSelf}>
                  Edit
                </Button>
              )}
              {canNudge && (
                <Button
                  variant="secondary"
                  disabled={nudgeBusyRiderId === rider.id || nudgeCooldown}
                  onClick={() => onNudgeRider(rider.id)}
                >
                  {nudgeCooldown ? "Nudged" : "Nudge"}
                </Button>
              )}
              {hasHostAdmin && confirming === "remove" && onRemoveRider && (
                <>
                  <Button
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => {
                      const res = advanceRiderAdminConfirm(confirmAction, "remove", rider.id);
                      setConfirmAction(res.next);
                      setOpenMenuRiderId(null);
                      if (res.confirmed) onRemoveRider(rider.id);
                    }}
                  >
                    Remove
                  </Button>
                  <Button variant="quiet" onClick={() => setConfirmAction(null)}>
                    Cancel
                  </Button>
                </>
              )}
              {hasHostAdmin && confirming === "host" && onTransferHost && (
                <>
                  <Button
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => {
                      const res = advanceRiderAdminConfirm(confirmAction, "host", rider.id);
                      setConfirmAction(res.next);
                      setOpenMenuRiderId(null);
                      if (res.confirmed) onTransferHost(rider.id);
                    }}
                  >
                    Confirm host
                  </Button>
                  <Button variant="quiet" onClick={() => setConfirmAction(null)}>
                    Cancel
                  </Button>
                </>
              )}
              {hasHostAdmin && !confirming && menuOpen && (
                <>
                  {onTransferHost && (
                    <Button
                      variant="quiet"
                      disabled={isBusy}
                      onClick={() => {
                        setOpenMenuRiderId(null);
                        setConfirmAction(
                          advanceRiderAdminConfirm(confirmAction, "host", rider.id).next,
                        );
                      }}
                    >
                      Make host
                    </Button>
                  )}
                  {onRemoveRider && (
                    <Button
                      variant="quiet"
                      disabled={isBusy}
                      onClick={() => {
                        setOpenMenuRiderId(null);
                        setConfirmAction(
                          advanceRiderAdminConfirm(confirmAction, "remove", rider.id).next,
                        );
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </>
              )}
              {hasHostAdmin && !confirming && (
                <IconButton
                  aria-label={`Manage ${rider.label || "rider"}`}
                  aria-expanded={menuOpen}
                  onClick={() => setOpenMenuRiderId((cur) => (cur === rider.id ? null : rider.id))}
                >
                  <MoreHorizontal size={16} strokeWidth={1.5} />
                </IconButton>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SyncAvailabilityNotice({
  availability,
  onUseStation,
  onUseNexus,
}: {
  availability: SyncAvailabilityResult | null;
  onUseStation?: (stationId: StationId) => void;
  onUseNexus?: (stationId: StationId | null) => void;
}) {
  if (!availability || availability.issues.length === 0) return null;

  return (
    <div className={styles.noticeStack} role="status" aria-live="polite">
      {availability.issues.map((issue, idx) => {
        const isBlock = issue.severity === "block";
        const isNexusIssue =
          issue.code === "NEXUS_NO_DIRECT_TO_DEST" ||
          issue.code === "NEXUS_IMPOSSIBLE" ||
          issue.code === "NEXUS_BACKTRACKING";
        return (
          <div
            key={`${issue.code}-${idx}`}
            className={`${styles.noticeBox} ${isBlock ? styles.noticeBlock : styles.noticeWarn}`}
          >
            <p
              className="type-small"
              style={{ color: isBlock ? "var(--signal-critical)" : "var(--text-1)" }}
            >
              {issue.message}
            </p>
            <div className={styles.noticeActions}>
              {issue.code === "BUS_BRIDGE_UNSCHEDULED" &&
                issue.suggestedStationId &&
                onUseStation && (
                  <Button
                    variant="secondary"
                    onClick={() => onUseStation(issue.suggestedStationId!)}
                  >
                    Use {getStationName(issue.suggestedStationId)}
                  </Button>
                )}
              {isNexusIssue && issue.suggestedStationId && onUseNexus && (
                <Button variant="secondary" onClick={() => onUseNexus(issue.suggestedStationId!)}>
                  Use {getStationName(issue.suggestedStationId)}
                </Button>
              )}
              {isNexusIssue && onUseNexus && (
                <Button variant="quiet" onClick={() => onUseNexus(null)}>
                  Let Tidebound pick
                </Button>
              )}
              {isBlock && isNexusIssue && !onUseNexus && (
                <span className="type-small" style={{ color: "var(--text-2)" }}>
                  Ask the organizer to change or clear the meeting station.
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SyncRoomPreviewCard({
  status,
  code,
  session,
  maxRiders = 4,
}: {
  status: "idle" | "loading" | "not-found" | "loaded";
  code: string;
  session?: SyncSession | null;
  maxRiders?: number;
}) {
  if (status === "idle") return null;

  if (status === "loading") {
    return (
      <div className={styles.previewCard} role="status">
        <p className="type-small" style={{ color: "var(--text-2)" }}>
          Checking sync {formatShareCode(code)}...
        </p>
      </div>
    );
  }

  if (status === "not-found" || !session) {
    return (
      <div className={styles.previewCard} role="status">
        <p className="type-small" style={{ color: "var(--signal-critical)" }}>
          No active sync with code {formatShareCode(code)} (expired or check for typos).
        </p>
      </div>
    );
  }

  const ridersSummary = session.riders
    .map((r) => {
      const hostTag = r.id === session.hostRiderId ? ", Host" : "";
      return `${r.label || "Rider"} (${getStationName(r.origin)}${hostTag})`;
    })
    .join(" · ");
  const isFull = session.riders.length >= maxRiders;

  let stateLine = "Waiting to plan";
  if (session.itinerary) {
    stateLine = `Planned · meet at ${getStationName(session.itinerary.meetStationId)} at ${formatClockTime(session.itinerary.meetTimeSec)}`;
  } else if (session.status === "NO_SERVICE" && session.unplannableReason) {
    stateLine = session.unplannableReason.message;
  }

  return (
    <div className={styles.previewCard} aria-label="Sync room preview">
      <div className={styles.previewTopRow}>
        <span className="type-small-strong" style={{ color: "var(--text-1)" }}>
          {ridersSummary}
        </span>
        <span className={`type-small tnum ${styles.previewPill}`}>
          {session.riders.length}/{maxRiders} riders
        </span>
      </div>
      <p className="type-small" style={{ color: "var(--text-2)" }}>
        {session.destination
          ? `Going to ${getStationName(session.destination)}`
          : "Meet on train or transfer station"}
      </p>
      <p className="type-small" style={{ color: "var(--text-3)" }}>
        {stateLine}
      </p>
      {session.isLocked && (
        <div className={styles.noticeActions}>
          <span className="type-small" style={{ color: "var(--signal-attention)" }}>
            This sync is locked by the host.
          </span>
          <ButtonLink href={`/sync/${session.code}`} variant="secondary">
            View live plan
          </ButtonLink>
        </div>
      )}
      {!session.isLocked && isFull && (
        <div className={styles.noticeActions}>
          <span className="type-small" style={{ color: "var(--signal-critical)" }}>
            This sync is full ({session.riders.length}/{maxRiders} riders).
          </span>
          <ButtonLink href={`/sync/${session.code}`} variant="secondary">
            View live plan
          </ButtonLink>
        </div>
      )}
    </div>
  );
}
