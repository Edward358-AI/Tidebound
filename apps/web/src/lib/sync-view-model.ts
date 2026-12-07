import type { StationId } from "@tidebound/bart-data";
import {
  BOARDING_LEAD_SEC,
  formatCarPosition,
  type SyncItinerary,
  type TripLeg,
} from "@tidebound/bart-math";

import type { SignalTone } from "@/components/ui/SignalGlyph";

import { getStationName } from "./bart-static";
import { formatClockTime, formatShareCode } from "./format";
import {
  canShowMissedStop,
  formatArrivalCountdown,
  formatBoardingCountdown,
  resolveRiderActiveLocation,
  type LocalRiderPlan,
} from "./sync-perspective";
import type { SyncSession, SyncSessionRider } from "./types";

export { canShowMissedStop, resolveRiderActiveLocation };

export interface SyncCountdownState {
  label?: string;
  minutes?: number | null;
  targetTimeSec?: number;
  countdownKind?: "departure" | "arrival";
  headlineOverride?: string;
  subtitle: string;
  titleText: string;
}

export interface CheckinControlsState {
  visible: boolean;
  inBoardingWindow: boolean;
  isOnBoard: boolean;
  showStandaloneArrivedButton: boolean;
  showReadyToggle: boolean;
  readyValue: "ON_TIME" | "CATCH_NEXT";
  showOverrideControl: boolean;
  showOverrideRevertButton: boolean;
  overrideRevertRemainingSec: number | null;
  showNotOnThisTrain: boolean;
  showArrivedButton: boolean;
  showMissedStopInBoardedBar: boolean;
  showMissedStopStandalone: boolean;
}

/** Formats per-rider progress summary text for the roster, keeping station/train state aligned. */
export function formatRiderProgressText(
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
  if ((status === "BOARDED" || status === "ARRIVAL_PROMPT") && !rider.boardedTripId) {
    return status === "ARRIVAL_PROMPT"
      ? { text: "At station · meeting soon", tone: "fine" }
      : {
          text: waitStationName ? `At ${waitStationName} · awaiting train` : "Awaiting train",
          tone: "muted",
        };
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

/** Derives the primary hero countdown card state for a rider or spectator view. */
export function deriveSyncCountdownState(params: {
  session: SyncSession | null;
  activeItinerary: SyncItinerary | null | undefined;
  myRider: SyncSessionRider | null;
  displayRider: LocalRiderPlan | null;
  displayLegIdx: number;
  activeLeg: TripLeg | undefined;
  nowSec: number | null;
}): SyncCountdownState | null {
  const { session, activeItinerary, myRider, displayRider, displayLegIdx, activeLeg, nowSec } =
    params;
  if (!session || session.status === "WAITING" || session.status === "PAUSED") return null;
  if (session.status === "COMPLETED" && !myRider) return null;
  if (!displayRider || !activeLeg) {
    if (myRider?.progress === "ARRIVED" || myRider?.progress === "LIKELY_ARRIVED") {
      return {
        headlineOverride: "Arrived",
        subtitle: getStationName(
          session.destination ??
            activeItinerary?.destination ??
            activeItinerary?.meetStationId ??
            myRider.origin,
        ),
        titleText: "Arrived",
      };
    }
    return null;
  }

  const progress = myRider?.progress;
  const legs = displayRider.legs;
  const hasMoreLegs = displayLegIdx < legs.length - 1;
  const preDepartureHold = progress === "ARRIVAL_PROMPT" && myRider?.departedLegTripId === null;

  if (progress === "BOARDED" || preDepartureHold) {
    const etaMin =
      nowSec !== null ? Math.max(1, Math.round((activeLeg.arrivalSec - nowSec) / 60)) : null;
    if (hasMoreLegs) {
      const nextLeg = legs[displayLegIdx + 1];
      const subtitle = `Get off at ${getStationName(activeLeg.destinationStationId)}${
        nextLeg?.originPlatformCode ? ` · Next: Platform ${nextLeg.originPlatformCode}` : ""
      }`;
      return {
        label: "Transfer in",
        minutes: etaMin,
        targetTimeSec: activeLeg.arrivalSec,
        countdownKind: "arrival",
        subtitle,
        titleText: etaMin !== null ? `Transfer in ${etaMin} min` : "On board",
      };
    }
    const baseSub = `Stay on board to ${getStationName(activeLeg.destinationStationId)}`;
    const showMeet =
      activeItinerary &&
      activeItinerary.meetStationId !== activeLeg.originStationId &&
      activeItinerary.meetStationId !== activeLeg.destinationStationId &&
      nowSec !== null &&
      nowSec < activeItinerary.meetTimeSec;
    const subtitle = showMeet
      ? `${baseSub} · Meet at ${getStationName(activeItinerary.meetStationId)} at ${formatClockTime(activeItinerary.meetTimeSec)}`
      : baseSub;
    return {
      label: "Arrive in",
      minutes: etaMin,
      targetTimeSec: activeLeg.arrivalSec,
      countdownKind: "arrival",
      subtitle,
      titleText: etaMin !== null ? `Arrive in ${etaMin} min` : "On board",
    };
  }

  if (progress === "ARRIVAL_PROMPT") {
    const remainingSec = nowSec !== null ? activeLeg.arrivalSec - nowSec : null;
    if (remainingSec === null) {
      return {
        headlineOverride: "Arriving",
        subtitle: `Exit at ${getStationName(activeLeg.destinationStationId)}`,
        titleText: "Arriving",
      };
    }
    const etaMin = remainingSec <= 30 ? 0 : Math.max(1, Math.round(remainingSec / 60));
    const arrFmt = formatArrivalCountdown(etaMin);
    return {
      headlineOverride: arrFmt.detail ? `${arrFmt.headline} · ${arrFmt.detail}` : arrFmt.headline,
      subtitle: `Exit at ${getStationName(activeLeg.destinationStationId)}`,
      titleText: arrFmt.detail ? `${arrFmt.headline} (${arrFmt.detail})` : arrFmt.headline,
    };
  }

  if (progress === "ARRIVED" || progress === "LIKELY_ARRIVED") {
    return {
      headlineOverride: "Arrived",
      subtitle: getStationName(
        session.destination ??
          activeItinerary?.destination ??
          activeItinerary?.meetStationId ??
          myRider?.origin ??
          activeLeg.destinationStationId,
      ),
      titleText: "Arrived",
    };
  }

  if (progress === "ASSUMED_MISSED") {
    return {
      headlineOverride: "Train departed",
      subtitle: "Confirm whether you made it aboard",
      titleText: "Train departed",
    };
  }

  if (progress === "MISSED_STOP") {
    return {
      headlineOverride: "Missed stop",
      subtitle: myRider?.missedStopRecovery
        ? `Exit at ${getStationName(myRider.missedStopRecovery.overshootStationId)} and head back`
        : "Exit at the next stop and head back",
      titleText: "Missed stop",
    };
  }

  if (nowSec === null) return null;
  const fmt = formatBoardingCountdown(activeLeg.departureSec, nowSec, displayLegIdx > 0);
  const prevLeg = displayLegIdx > 0 ? displayRider.legs[displayLegIdx - 1] : undefined;
  const subtitle =
    displayLegIdx > 0 && prevLeg && nowSec < prevLeg.arrivalSec
      ? `Get off at ${getStationName(activeLeg.originStationId)} at ${formatClockTime(prevLeg.arrivalSec)} · Board Platform ${activeLeg.originPlatformCode}`
      : `${getStationName(activeLeg.originStationId)}${
          activeLeg.originPlatformCode ? `, Platform ${activeLeg.originPlatformCode}` : ""
        }`;
  return {
    label: fmt.label,
    minutes: fmt.minutes,
    ...(fmt.headlineOverride ? { headlineOverride: fmt.headlineOverride } : {}),
    targetTimeSec: activeLeg.departureSec,
    countdownKind: "departure",
    subtitle,
    titleText: fmt.titleText,
  };
}

/** Derives `document.title` for `/sync/[code]` without leaking active status when terminated. */
export function deriveSyncDocumentTitle(params: {
  terminatedMessage: string | null;
  session: SyncSession | null;
  normalized: string;
  countdownState: SyncCountdownState | null;
}): string {
  const { terminatedMessage, session, normalized, countdownState } = params;
  if (terminatedMessage) return "Sync ended | Tidebound";
  if (!session) return `Sync ${formatShareCode(normalized)} | Tidebound`;
  if (session.status === "WAITING") return "Waiting for riders | Tidebound";
  if (session.status === "SYNC_OK" && countdownState) {
    return `In sync · ${countdownState.titleText} | Tidebound`;
  }
  if (session.status === "ADJUSTED" && countdownState) {
    return session.planChanged
      ? `Plan updated · ${countdownState.titleText} | Tidebound`
      : `In sync · ${countdownState.titleText} | Tidebound`;
  }
  if (session.status === "NO_SERVICE") return "No service right now | Tidebound";
  if (session.status === "NO_SERVICE_REMAINING") return "No trains left tonight | Tidebound";
  if (session.status === "COMPLETED") return "Everyone arrived | Tidebound";
  if (session.status === "PAUSED") return "Sync paused | Tidebound";
  if (session.status === "BROKEN") return "Plan no longer works | Tidebound";
  return `Sync ${formatShareCode(normalized)} | Tidebound`;
}

/** Derives mutually exclusive check-in, override, and recovery button visibility for the active rider. */
export function deriveCheckinControlsState(params: {
  session: SyncSession | null;
  myRider: SyncSessionRider | null;
  activeLeg: TripLeg | undefined;
  nowSec: number | null;
  nowMs: number;
  isRecognizedRider: boolean;
  sampleDataOnly: boolean;
}): CheckinControlsState {
  const { session, myRider, activeLeg, nowSec, nowMs, isRecognizedRider, sampleDataOnly } = params;
  const empty: CheckinControlsState = {
    visible: false,
    inBoardingWindow: false,
    isOnBoard: false,
    showStandaloneArrivedButton: false,
    showReadyToggle: false,
    readyValue: "ON_TIME",
    showOverrideControl: false,
    showOverrideRevertButton: false,
    overrideRevertRemainingSec: null,
    showNotOnThisTrain: false,
    showArrivedButton: false,
    showMissedStopInBoardedBar: false,
    showMissedStopStandalone: false,
  };
  if (
    !session ||
    !isRecognizedRider ||
    !myRider ||
    sampleDataOnly ||
    session.status === "COMPLETED" ||
    session.status === "NO_SERVICE_REMAINING" ||
    session.status === "PAUSED"
  ) {
    return empty;
  }

  const timeToDepSec = activeLeg && nowSec !== null ? activeLeg.departureSec - nowSec : null;
  const isOnBoard =
    myRider.progress === "BOARDED" ||
    (myRider.progress === "ARRIVAL_PROMPT" && Boolean(myRider.boardedTripId));
  const inBoardingWindow =
    !isOnBoard &&
    Boolean(activeLeg) &&
    (myRider.progress === "BOARDING_PROMPT" ||
      ((!myRider.progress || myRider.progress === "WAITING") &&
        timeToDepSec !== null &&
        timeToDepSec <= BOARDING_LEAD_SEC));
  const showStandaloneArrivedButton =
    myRider.progress === "ARRIVAL_PROMPT" && !myRider.boardedTripId;
  const showArrivedButton = myRider.progress === "ARRIVAL_PROMPT" && Boolean(myRider.boardedTripId);
  const showReadyToggle =
    Boolean(activeLeg) &&
    (!myRider.progress || myRider.progress === "WAITING") &&
    !inBoardingWindow &&
    timeToDepSec !== null &&
    timeToDepSec > BOARDING_LEAD_SEC;
  const readyValue: "ON_TIME" | "CATCH_NEXT" = myRider.skippedTripId ? "CATCH_NEXT" : "ON_TIME";
  const showOverrideControl =
    !myRider.progress || myRider.progress === "WAITING" || myRider.progress === "BOARDING_PROMPT";

  let showOverrideRevertButton = false;
  let overrideRevertRemainingSec: number | null = null;
  let showNotOnThisTrain = false;
  if (isOnBoard) {
    if (myRider.manualOverride) {
      const deadlineMs = myRider.manualOverrideUndoDeadlineMs;
      if (deadlineMs != null) {
        const remaining = nowMs > 0 ? Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000)) : 180;
        if (remaining > 0) {
          showOverrideRevertButton = true;
          overrideRevertRemainingSec = remaining;
        }
      }
    } else {
      showNotOnThisTrain = true;
    }
  }

  const canMissed = canShowMissedStop(myRider, activeLeg, nowSec, nowMs);
  const showMissedStopInBoardedBar = isOnBoard && canMissed;
  const showMissedStopStandalone =
    !isOnBoard &&
    (myRider.progress === "WAITING" || myRider.progress === "BOARDING_PROMPT") &&
    canMissed;

  const visible =
    inBoardingWindow ||
    isOnBoard ||
    showStandaloneArrivedButton ||
    showReadyToggle ||
    showOverrideControl ||
    showMissedStopStandalone;

  return {
    visible,
    inBoardingWindow,
    isOnBoard,
    showStandaloneArrivedButton,
    showReadyToggle,
    readyValue,
    showOverrideControl,
    showOverrideRevertButton,
    overrideRevertRemainingSec,
    showNotOnThisTrain,
    showArrivedButton,
    showMissedStopInBoardedBar,
    showMissedStopStandalone,
  };
}
