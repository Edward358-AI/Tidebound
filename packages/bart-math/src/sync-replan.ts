import { computeDepartureCorridorCueWithIndex } from "./departures";
import {
  getTransferInfo,
  getTransitIndex,
  mapStopUpdates,
  resolveTripSchedule,
  type TransitIndex,
} from "./index-data";
import {
  annotateLegsLastTrain,
  buildTripLeg,
  buildTripTransfer,
  hasClosedSkippedStretch,
  type TripLeg,
  type TripTransfer,
} from "./planner";
import { planSync } from "./sync-plan";
import { computeMeetAsapScore, scoreAndFinalizeSync } from "./sync-scoring";
import {
  BUS_XFER_OPTS,
  DEFAULT_HYSTERESIS_SEC,
  DEFAULT_TIME_SHIFT_TOLERANCE_SEC,
  type PlanSyncParams,
  type ReplanSyncOptions,
  type ReplanSyncResult,
  type SyncBreakReason,
  type SyncItinerary,
} from "./sync-types";
import type { BartStaticData, RealtimeOverlay } from "./types";

export function isSameSyncPlan(a: SyncItinerary, b: SyncItinerary): boolean {
  if (
    a.kind !== b.kind ||
    a.meetStationId !== b.meetStationId ||
    a.sharedTripId !== b.sharedTripId ||
    a.riders.length !== b.riders.length
  ) {
    return false;
  }
  for (let i = 0; i < a.riders.length; i++) {
    const ra = a.riders[i]!;
    const rb = b.riders[i]!;
    if (ra.riderId !== rb.riderId || ra.legs.length !== rb.legs.length) {
      return false;
    }
    for (let j = 0; j < ra.legs.length; j++) {
      if (ra.legs[j]!.tripId !== rb.legs[j]!.tripId) {
        return false;
      }
    }
  }
  return true;
}

export function computeMaxTimeShift(oldItin: SyncItinerary, newItin: SyncItinerary): number {
  let maxShift = Math.abs(newItin.meetTimeSec - oldItin.meetTimeSec);
  for (let i = 0; i < oldItin.riders.length; i++) {
    const o = oldItin.riders[i]!;
    const n = newItin.riders[i]!;
    maxShift = Math.max(
      maxShift,
      Math.abs(n.departureSec - o.departureSec),
      Math.abs(n.arrivalAtMeetSec - o.arrivalAtMeetSec),
      Math.abs(n.finalArrivalSec - o.finalArrivalSec),
    );
    const len = Math.min(o.legs.length, n.legs.length);
    for (let j = 0; j < len; j++) {
      maxShift = Math.max(
        maxShift,
        Math.abs(n.legs[j]!.departureSec - o.legs[j]!.departureSec),
        Math.abs(n.legs[j]!.arrivalSec - o.legs[j]!.arrivalSec),
      );
    }
  }
  return maxShift;
}

export function reResolveLeg(
  oldLeg: TripLeg,
  riderId: string,
  serviceDate: string,
  index: TransitIndex,
  overlay: RealtimeOverlay,
  reasons: SyncBreakReason[],
): TripLeg {
  const trip = index.tripById.get(oldLeg.tripId);
  if (!trip) {
    reasons.push({
      riderId,
      kind: "TRIP_CANCELED",
      tripId: oldLeg.tripId,
      message: `Trip ${oldLeg.tripId} is missing from timetable`,
    });
    return oldLeg;
  }

  const resolved = resolveTripSchedule(trip, index, overlay, serviceDate);
  if (resolved.canceled) {
    reasons.push({
      riderId,
      kind: "TRIP_CANCELED",
      tripId: oldLeg.tripId,
      message: `Trip ${oldLeg.tripId} was canceled`,
    });
    return oldLeg;
  }

  const fromStop = resolved.stops[oldLeg.originStopIndex];
  const toStop = resolved.stops[oldLeg.destinationStopIndex];
  if (!fromStop || fromStop.skipped) {
    reasons.push({
      riderId,
      kind: "STOP_SKIPPED",
      stationId: oldLeg.originStationId,
      tripId: oldLeg.tripId,
      message: `Stop ${oldLeg.originStationId} skipped on trip ${oldLeg.tripId}`,
    });
    return oldLeg;
  }
  if (!toStop || toStop.skipped) {
    reasons.push({
      riderId,
      kind: "STOP_SKIPPED",
      stationId: oldLeg.destinationStationId,
      tripId: oldLeg.tripId,
      message: `Stop ${oldLeg.destinationStationId} skipped on trip ${oldLeg.tripId}`,
    });
    return oldLeg;
  }
  if (hasClosedSkippedStretch(resolved.stops, oldLeg.originStopIndex, oldLeg.destinationStopIndex)) {
    const firstSkipped = resolved.stops
      .slice(oldLeg.originStopIndex + 1, oldLeg.destinationStopIndex)
      .find((s) => s.skipped);
    const closedStationId = firstSkipped?.stationId ?? oldLeg.destinationStationId;
    reasons.push({
      riderId,
      kind: "STOP_SKIPPED",
      stationId: closedStationId,
      tripId: oldLeg.tripId,
      message: `Closed corridor at ${closedStationId} on trip ${oldLeg.tripId}`,
    });
    return oldLeg;
  }

  const rawUpdate = overlay.trips[oldLeg.tripId];
  const activeUpdate =
    rawUpdate !== undefined &&
    (rawUpdate.serviceDate === undefined || rawUpdate.serviceDate === serviceDate)
      ? rawUpdate
      : undefined;
  const nextLeg = buildTripLeg(resolved, oldLeg.originStopIndex, oldLeg.destinationStopIndex);
  if (!activeUpdate && (oldLeg.departureDelaySec !== 0 || oldLeg.arrivalDelaySec !== 0)) {
    return {
      ...nextLeg,
      departureSec: oldLeg.departureSec,
      departureDelaySec: oldLeg.departureDelaySec,
      arrivalSec: oldLeg.arrivalSec,
      arrivalDelaySec: oldLeg.arrivalDelaySec,
    };
  }
  if (activeUpdate?.stopTimeUpdates?.length) {
    const mapped = mapStopUpdates(trip, index, activeUpdate.stopTimeUpdates);
    let earliestLiveStopIndex = Infinity;
    for (const [k, stu] of mapped) {
      if (!stu.skipped && k < earliestLiveStopIndex) earliestLiveStopIndex = k;
    }
    if (Number.isFinite(earliestLiveStopIndex)) {
      const freezeDep = oldLeg.originStopIndex < earliestLiveStopIndex;
      const freezeArr = oldLeg.destinationStopIndex < earliestLiveStopIndex;
      if (freezeDep || freezeArr) {
        return {
          ...nextLeg,
          ...(freezeDep
            ? { departureSec: oldLeg.departureSec, departureDelaySec: oldLeg.departureDelaySec }
            : {}),
          ...(freezeArr
            ? { arrivalSec: oldLeg.arrivalSec, arrivalDelaySec: oldLeg.arrivalDelaySec }
            : {}),
        };
      }
    }
  }
  return nextLeg;
}

/**
 * Re-evaluate an existing `SyncItinerary` against a fresh realtime overlay:
 * re-checks every leg, internal transfer margin, and meet connection, and
 * applies hysteresis so small oscillating delays do not flap plans.
 */
export function replanSync(
  data: BartStaticData,
  newOverlay: RealtimeOverlay,
  itinerary: SyncItinerary,
  options?: ReplanSyncOptions,
): ReplanSyncResult {
  const index = getTransitIndex(data);
  const hysteresisSec = options?.hysteresisSec ?? DEFAULT_HYSTERESIS_SEC;
  const timeShiftToleranceSec = options?.timeShiftToleranceSec ?? DEFAULT_TIME_SHIFT_TOLERANCE_SEC;

  const reasons: SyncBreakReason[] = [];
  const resolvedSharedLegsPerRider: TripLeg[][] = [];
  const resolvedApproachLegsPerRider: TripLeg[][] = [];

  for (const oldRider of itinerary.riders) {
    const newApproach = oldRider.approachLegs.map((leg) =>
      reResolveLeg(leg, oldRider.riderId, itinerary.serviceDate, index, newOverlay, reasons),
    );
    const oldShared = oldRider.legs.slice(oldRider.approachLegs.length);
    const newShared =
      oldShared.length > 0
        ? oldShared.map((leg) =>
            reResolveLeg(leg, oldRider.riderId, itinerary.serviceDate, index, newOverlay, reasons),
          )
        : oldRider.sharedLeg
          ? [
              reResolveLeg(
                oldRider.sharedLeg,
                oldRider.riderId,
                itinerary.serviceDate,
                index,
                newOverlay,
                reasons,
              ),
            ]
          : [];

    resolvedApproachLegsPerRider.push(newApproach);
    resolvedSharedLegsPerRider.push(newShared);
  }

  // Determine updated meetTimeSec
  let meetTimeSec = itinerary.meetTimeSec;
  if (itinerary.kind === "same-train" && itinerary.sharedTripId) {
    const trip = index.tripById.get(itinerary.sharedTripId);
    if (trip) {
      const resolved = resolveTripSchedule(trip, index, newOverlay, itinerary.serviceDate);
      if (!resolved.canceled) {
        const meetStop = resolved.stops.find(
          (s) => !s.skipped && s.stationId === itinerary.meetStationId,
        );
        if (meetStop) {
          meetTimeSec = meetStop.departureSec;
        }
      }
    }
  } else if (itinerary.kind === "nexus-board") {
    const firstShared = resolvedSharedLegsPerRider.find((ls) => ls.length > 0)?.[0];
    if (firstShared) {
      // Find the meet station stop departure time
      const trip = index.tripById.get(firstShared.tripId);
      if (trip) {
        const resolved = resolveTripSchedule(trip, index, newOverlay, itinerary.serviceDate);
        const stopAtMeet = resolved.stops.find(
          (s) => !s.skipped && s.stationId === itinerary.meetStationId,
        );
        if (stopAtMeet) {
          meetTimeSec = stopAtMeet.departureSec;
        }
      }
    }
  } else {
    // nexus-meet
    let maxArr = -Infinity;
    for (let i = 0; i < itinerary.riders.length; i++) {
      const app = resolvedApproachLegsPerRider[i]!;
      if (app.length > 0) {
        maxArr = Math.max(maxArr, app[app.length - 1]!.arrivalSec);
      }
    }
    if (Number.isFinite(maxArr)) {
      meetTimeSec = maxArr;
    }
  }

  // Verify every internal transfer and meet transfer, and build updated rider drafts
  const reqRidersMap = new Map(itinerary.request.riders.map((r) => [r.id, r]));
  const drafts = itinerary.riders.map((oldRider, rIdx) => {
    const reqRider = reqRidersMap.get(oldRider.riderId) ?? {
      id: oldRider.riderId,
      origin: oldRider.origin,
      earliestDepartureSec: itinerary.request.timeSec,
    };
    const approachLegs = resolvedApproachLegsPerRider[rIdx]!;
    const sharedLegs = resolvedSharedLegsPerRider[rIdx]!;
    const sharedLeg = sharedLegs[0] ?? null;

    const approachTransfers: TripTransfer[] = [];
    for (let i = 0; i < approachLegs.length - 1; i++) {
      const prev = approachLegs[i]!;
      const next = approachLegs[i + 1]!;
      const builtXfer = buildTripTransfer(index, prev, next, BUS_XFER_OPTS);
      if (builtXfer) {
        approachTransfers.push(builtXfer);
      } else {
        const info = getTransferInfo(
          index,
          prev.destinationPlatformStopId,
          next.originPlatformStopId,
          prev.routeId,
          next.routeId,
          BUS_XFER_OPTS,
        );
        const waitSec = next.departureSec - prev.arrivalSec;
        const marginSec = info === null ? -1 : waitSec - info.minTransferSec;
        reasons.push({
          riderId: oldRider.riderId,
          kind: "MISSED_TRANSFER",
          stationId: prev.destinationStationId,
          tripId: next.tripId,
          marginSec,
          message: `Missed transfer at ${prev.destinationStationId} onto trip ${next.tripId} (margin ${marginSec}s)`,
        });
        approachTransfers.push({
          stationId: prev.destinationStationId,
          fromPlatformStopId: prev.destinationPlatformStopId,
          fromPlatformCode: prev.destinationPlatformCode,
          toPlatformStopId: next.originPlatformStopId,
          toPlatformCode: next.originPlatformCode,
          fromRouteId: prev.routeId,
          toRouteId: next.routeId,
          minTransferSec: info?.minTransferSec ?? 0,
          waitSec,
          marginSec,
          transferMarginSec: marginSec,
          isCrossPlatform: info?.isCrossPlatform ?? false,
          isTimedTransfer: info?.isTimedTransfer ?? false,
          incomingDelaySec: Math.max(0, prev.arrivalDelaySec),
          risk: "at-risk",
        });
      }
    }

    const allTransfers = [...approachTransfers];
    let meetWaitSec = 0;
    let lockedAnchorArrSec: number | null = null;
    if (itinerary.kind === "nexus-board" && approachLegs.length > 0 && sharedLeg) {
      const lastApp = approachLegs[approachLegs.length - 1]!;
      const xferStationId = lastApp.destinationStationId;
      const builtXfer = buildTripTransfer(index, lastApp, sharedLeg, BUS_XFER_OPTS);
      if (builtXfer) {
        meetWaitSec = xferStationId === itinerary.meetStationId ? builtXfer.waitSec : 0;
        allTransfers.push(builtXfer);
      } else {
        const info = getTransferInfo(
          index,
          lastApp.destinationPlatformStopId,
          sharedLeg.originPlatformStopId,
          lastApp.routeId,
          sharedLeg.routeId,
          BUS_XFER_OPTS,
        );
        const waitSec = sharedLeg.departureSec - lastApp.arrivalSec;
        const marginSec = info === null ? -1 : waitSec - info.minTransferSec;
        reasons.push({
          riderId: oldRider.riderId,
          kind: "MISSED_MEET_TRAIN",
          stationId: xferStationId,
          tripId: sharedLeg.tripId,
          marginSec,
          message: `Missed shared train ${sharedLeg.tripId} at ${xferStationId} (margin ${marginSec}s)`,
        });
        meetWaitSec = xferStationId === itinerary.meetStationId ? waitSec : 0;
        allTransfers.push({
          stationId: xferStationId,
          fromPlatformStopId: lastApp.destinationPlatformStopId,
          fromPlatformCode: lastApp.destinationPlatformCode,
          toPlatformStopId: sharedLeg.originPlatformStopId,
          toPlatformCode: sharedLeg.originPlatformCode,
          fromRouteId: lastApp.routeId,
          toRouteId: sharedLeg.routeId,
          minTransferSec: info?.minTransferSec ?? 0,
          waitSec,
          marginSec,
          transferMarginSec: marginSec,
          isCrossPlatform: info?.isCrossPlatform ?? false,
          isTimedTransfer: info?.isTimedTransfer ?? false,
          incomingDelaySec: Math.max(0, lastApp.arrivalDelaySec),
          risk: "at-risk",
        });
      }
    } else if (
      itinerary.kind === "nexus-board" &&
      approachLegs.length === 0 &&
      sharedLeg &&
      reqRider.lockedTrip &&
      reqRider.lockedTrip.tripId !== sharedLeg.tripId &&
      oldRider.transfers.length > 0
    ) {
      const lockedTrip = index.tripById.get(reqRider.lockedTrip.tripId);
      const resolvedLocked = lockedTrip
        ? resolveTripSchedule(lockedTrip, index, newOverlay, itinerary.serviceDate)
        : undefined;
      const anchorStop = resolvedLocked?.stops[reqRider.lockedTrip.currentStopIndex];
      if (!resolvedLocked || resolvedLocked.canceled) {
        reasons.push({
          riderId: oldRider.riderId,
          kind: "TRIP_CANCELED",
          tripId: reqRider.lockedTrip.tripId,
          message: `Trip ${reqRider.lockedTrip.tripId} was canceled`,
        });
        lockedAnchorArrSec = oldRider.arrivalAtMeetSec;
      } else if (!anchorStop || anchorStop.skipped) {
        reasons.push({
          riderId: oldRider.riderId,
          kind: "STOP_SKIPPED",
          stationId: itinerary.meetStationId,
          tripId: reqRider.lockedTrip.tripId,
          message: `Stop ${itinerary.meetStationId} skipped on trip ${reqRider.lockedTrip.tripId}`,
        });
        lockedAnchorArrSec = oldRider.arrivalAtMeetSec;
      } else {
        lockedAnchorArrSec = anchorStop.arrivalSec;
        const anchorPrev = {
          destinationStationId: itinerary.meetStationId,
          destinationPlatformStopId: anchorStop.platformStopId,
          destinationPlatformCode: anchorStop.platformCode,
          routeId: resolvedLocked.route.routeId,
          arrivalSec: lockedAnchorArrSec,
          arrivalDelaySec: anchorStop.arrivalDelaySec,
        };
        const builtXfer = buildTripTransfer(index, anchorPrev, sharedLeg, BUS_XFER_OPTS);
        if (builtXfer) {
          meetWaitSec = builtXfer.waitSec;
          allTransfers.push(builtXfer);
        } else {
          const info = getTransferInfo(
            index,
            anchorStop.platformStopId,
            sharedLeg.originPlatformStopId,
            resolvedLocked.route.routeId,
            sharedLeg.routeId,
            BUS_XFER_OPTS,
          );
          const waitSec = sharedLeg.departureSec - lockedAnchorArrSec;
          const marginSec = info === null ? -1 : waitSec - info.minTransferSec;
          reasons.push({
            riderId: oldRider.riderId,
            kind: "MISSED_MEET_TRAIN",
            stationId: itinerary.meetStationId,
            tripId: sharedLeg.tripId,
            marginSec,
            message: `Missed shared train ${sharedLeg.tripId} at ${itinerary.meetStationId} (margin ${marginSec}s)`,
          });
          meetWaitSec = waitSec;
          allTransfers.push({
            stationId: itinerary.meetStationId,
            fromPlatformStopId: anchorStop.platformStopId,
            fromPlatformCode: anchorStop.platformCode,
            toPlatformStopId: sharedLeg.originPlatformStopId,
            toPlatformCode: sharedLeg.originPlatformCode,
            fromRouteId: resolvedLocked.route.routeId,
            toRouteId: sharedLeg.routeId,
            minTransferSec: info?.minTransferSec ?? 0,
            waitSec,
            marginSec,
            transferMarginSec: marginSec,
            isCrossPlatform: info?.isCrossPlatform ?? false,
            isTimedTransfer: info?.isTimedTransfer ?? false,
            incomingDelaySec: Math.max(0, anchorStop.arrivalDelaySec),
            risk: "at-risk",
          });
        }
      }
    }

    // Verify every transfer between shared-tail legs after meeting
    for (let i = 0; i < sharedLegs.length - 1; i++) {
      const prev = sharedLegs[i]!;
      const next = sharedLegs[i + 1]!;
      const builtXfer = buildTripTransfer(index, prev, next, BUS_XFER_OPTS);
      if (builtXfer) {
        allTransfers.push(builtXfer);
      } else {
        const info = getTransferInfo(
          index,
          prev.destinationPlatformStopId,
          next.originPlatformStopId,
          prev.routeId,
          next.routeId,
          BUS_XFER_OPTS,
        );
        const waitSec = next.departureSec - prev.arrivalSec;
        const marginSec = info === null ? -1 : waitSec - info.minTransferSec;
        reasons.push({
          riderId: oldRider.riderId,
          kind: "MISSED_TRANSFER",
          stationId: prev.destinationStationId,
          tripId: next.tripId,
          marginSec,
          message: `Missed shared transfer at ${prev.destinationStationId} onto trip ${next.tripId} (margin ${marginSec}s)`,
        });
        allTransfers.push({
          stationId: prev.destinationStationId,
          fromPlatformStopId: prev.destinationPlatformStopId,
          fromPlatformCode: prev.destinationPlatformCode,
          toPlatformStopId: next.originPlatformStopId,
          toPlatformCode: next.originPlatformCode,
          fromRouteId: prev.routeId,
          toRouteId: next.routeId,
          minTransferSec: info?.minTransferSec ?? 0,
          waitSec,
          marginSec,
          transferMarginSec: marginSec,
          isCrossPlatform: info?.isCrossPlatform ?? false,
          isTimedTransfer: info?.isTimedTransfer ?? false,
          incomingDelaySec: Math.max(0, prev.arrivalDelaySec),
          risk: "at-risk",
        });
      }
    }

    const legs = [...approachLegs, ...sharedLegs];
    const departureSec =
      lockedAnchorArrSec ??
      (legs.length > 0 ? legs[0]!.departureSec : reqRider.earliestDepartureSec);

    let arrivalAtMeetSec: number;
    if (itinerary.kind === "same-train") {
      arrivalAtMeetSec = meetTimeSec;
    } else if (itinerary.kind === "nexus-board") {
      const lastApp = approachLegs[approachLegs.length - 1];
      if (lastApp && lastApp.destinationStationId === itinerary.meetStationId) {
        arrivalAtMeetSec = lastApp.arrivalSec;
      } else if (lockedAnchorArrSec !== null) {
        arrivalAtMeetSec = lockedAnchorArrSec;
      } else if (oldRider.origin === itinerary.meetStationId) {
        arrivalAtMeetSec = meetTimeSec;
      } else if (sharedLeg) {
        // Rider rode shared train directly into/through meetStationId: match planSync's meetStop.arrivalSec
        const sharedTrip = index.tripById.get(sharedLeg.tripId);
        const resolvedShared = sharedTrip
          ? resolveTripSchedule(sharedTrip, index, newOverlay, itinerary.serviceDate)
          : undefined;
        let stopAtMeetArr = meetTimeSec;
        if (resolvedShared && !resolvedShared.canceled) {
          for (
            let k = sharedLeg.originStopIndex;
            k <= sharedLeg.destinationStopIndex && k < resolvedShared.stops.length;
            k++
          ) {
            const st = resolvedShared.stops[k]!;
            if (!st.skipped && st.stationId === itinerary.meetStationId) {
              stopAtMeetArr = st.arrivalSec;
              break;
            }
          }
        }
        arrivalAtMeetSec = stopAtMeetArr;
      } else {
        arrivalAtMeetSec = meetTimeSec;
      }
    } else {
      // nexus-meet
      arrivalAtMeetSec =
        approachLegs.length > 0
          ? approachLegs[approachLegs.length - 1]!.arrivalSec
          : reqRider.earliestDepartureSec;
      meetWaitSec = Math.max(0, meetTimeSec - arrivalAtMeetSec);
    }

    const finalArrivalSec =
      itinerary.destination !== null && sharedLegs.length > 0
        ? sharedLegs[sharedLegs.length - 1]!.arrivalSec
        : meetTimeSec;

    return {
      rider: reqRider,
      approachLegs,
      approachTransfers,
      sharedLeg,
      legs,
      transfers: allTransfers,
      departureSec,
      arrivalAtMeetSec,
      finalArrivalSec,
      meetWaitSec,
    };
  });

  const updatedRaw = scoreAndFinalizeSync(
    index,
    itinerary.kind,
    itinerary.meetStationId,
    itinerary.sharedTripId,
    itinerary.sharedLineId,
    meetTimeSec,
    itinerary.destination,
    itinerary.request,
    drafts,
  );
  let nextBackupMeetTimeSec: number | null =
    itinerary.nextBackupMeetTimeSec !== undefined &&
    itinerary.nextBackupMeetTimeSec !== null &&
    itinerary.nextBackupMeetTimeSec > updatedRaw.meetTimeSec
      ? itinerary.nextBackupMeetTimeSec
      : null;
  if (updatedRaw.sharedTripId) {
    const sharedTrip = index.tripById.get(updatedRaw.sharedTripId);
    const sharedRoute = sharedTrip ? index.routeById.get(sharedTrip.routeId) : undefined;
    if (sharedRoute) {
      const cue = computeDepartureCorridorCueWithIndex(index, newOverlay, {
        stationId: updatedRaw.meetStationId,
        serviceDate: itinerary.serviceDate,
        lineId: sharedRoute.lineId,
        directionId: sharedRoute.directionId,
        departureSec: updatedRaw.meetTimeSec,
        tripId: updatedRaw.sharedTripId,
        ...(itinerary.destination ? { toStationId: itinerary.destination } : {}),
        includeBus: itinerary.request.includeBus,
      });
      nextBackupMeetTimeSec = cue.nextAfterSec !== null ? updatedRaw.meetTimeSec + cue.nextAfterSec : null;
    }
  }
  const updatedItinerary: SyncItinerary = {
    ...updatedRaw,
    nextBackupMeetTimeSec,
    riders: updatedRaw.riders.map((rp) => {
      const annotatedLegs = annotateLegsLastTrain(index, newOverlay, itinerary.serviceDate, rp.legs);
      return {
        ...rp,
        legs: annotatedLegs,
        approachLegs: annotatedLegs.slice(0, rp.approachLegs.length),
        sharedLeg: rp.sharedLeg
          ? (annotatedLegs[rp.approachLegs.length] ?? rp.sharedLeg)
          : null,
      };
    }),
  };

  const replanRequest: PlanSyncParams =
    options?.nowSec !== undefined
      ? {
          ...itinerary.request,
          timeSec: Math.max(itinerary.request.timeSec, options.nowSec),
          riders: itinerary.request.riders.map((r) => ({
            ...r,
            earliestDepartureSec: Math.max(r.earliestDepartureSec, options.nowSec!),
          })),
        }
      : { ...itinerary.request };

  if (reasons.length > 0) {
    const newItinerary = planSync(data, newOverlay, replanRequest);
    return {
      status: "BROKEN",
      newItinerary,
      brokenItinerary: updatedItinerary,
      reasons,
    };
  }

  const metricScore = (it: SyncItinerary) =>
    it.request.priority === "fastest" || it.destination === null
      ? it.scoreSec
      : computeMeetAsapScore(it);
  const allLockedAtDestinationLeg =
    itinerary.destination !== null &&
    itinerary.riders.every((rp) => {
      const reqR = reqRidersMap.get(rp.riderId);
      const lastLeg = rp.legs[rp.legs.length - 1];
      return (
        rp.legs.length > 0 &&
        lastLeg !== undefined &&
        reqR?.lockedTrip?.tripId === lastLeg.tripId &&
        lastLeg.destinationStationId === itinerary.destination
      );
    });
  const maxTimeShiftSec = computeMaxTimeShift(itinerary, updatedItinerary);
  const shouldCheckRival = allLockedAtDestinationLeg
    ? false
    : (options?.checkRival ?? maxTimeShiftSec > 0);
  const rival = shouldCheckRival ? planSync(data, newOverlay, replanRequest) : null;
  const planChanged = rival !== null && !isSameSyncPlan(updatedItinerary, rival);
  const currentForComparison =
    options?.nowSec !== undefined
      ? scoreAndFinalizeSync(
          index,
          itinerary.kind,
          itinerary.meetStationId,
          itinerary.sharedTripId,
          itinerary.sharedLineId,
          meetTimeSec,
          itinerary.destination,
          {
            ...itinerary.request,
            timeSec: Math.max(itinerary.request.timeSec, options.nowSec),
            riders: replanRequest.riders.map((r) => ({
              id: r.id,
              origin: r.origin,
              earliestDepartureSec: r.earliestDepartureSec ?? replanRequest.timeSec,
              ...(r.lockedTrip ? { lockedTrip: r.lockedTrip } : {}),
              ...(r.excludedTripIds?.length ? { excludedTripIds: r.excludedTripIds } : {}),
            })),
          },
          drafts.map((d) => ({
            ...d,
            rider: {
              ...d.rider,
              earliestDepartureSec: Math.max(d.rider.earliestDepartureSec, options.nowSec!),
            },
          })),
        )
      : updatedItinerary;
  const scoreImprovementSec = rival
    ? metricScore(currentForComparison) - metricScore(rival)
    : 0;
  const imminentSwitchBlocked =
    options?.nowSec !== undefined &&
    rival !== null &&
    planChanged &&
    rival.riders.some((nr) => {
      if (reqRidersMap.get(nr.riderId)?.lockedTrip) return false;
      const oldLeg0 = updatedItinerary.riders.find((or) => or.riderId === nr.riderId)?.legs[0];
      const newLeg0 = nr.legs[0];
      return Boolean(
        newLeg0 &&
          (!oldLeg0 || oldLeg0.tripId !== newLeg0.tripId) &&
          newLeg0.departureSec - options.nowSec! < 120,
      );
    });

  if (
    !imminentSwitchBlocked &&
    planChanged &&
    rival !== null &&
    scoreImprovementSec >= hysteresisSec
  ) {
    return {
      status: "ADJUSTED",
      itinerary: rival,
      previousItinerary: itinerary,
      planChanged: true,
      maxTimeShiftSec,
      scoreImprovementSec,
    };
  }

  if (maxTimeShiftSec >= timeShiftToleranceSec) {
    return {
      status: "ADJUSTED",
      itinerary: updatedItinerary,
      previousItinerary: itinerary,
      planChanged: false,
      maxTimeShiftSec,
      scoreImprovementSec: 0,
    };
  }

  return {
    status: "SYNC_OK",
    itinerary: updatedItinerary,
    maxTimeShiftSec,
  };
}
