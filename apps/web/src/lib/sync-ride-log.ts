import type { FareCategoryKey, RideLogEntry } from "@tidebound/bart-math";

import { loadOfflineEngine } from "./offline-loader";
import {
  buildSyncReceiptId,
  dismissSyncReceipt,
  isSyncReceiptDismissed,
  readRideLogbook,
  removeRideLogEntry,
  undismissSyncReceipt,
  upsertRideLogEntry,
} from "./ride-log-storage";
import type { SyncSession } from "./types";

export interface SaveCompletedSyncRideParams {
  session: SyncSession;
  riderId: string;
  fareCategory?: FareCategoryKey;
  completedAtMs: number;
}

/**
 * Lazily builds and persists a local, PII-free `RideLogEntry` when the local rider finishes a
 * Train Sync ride (`ARRIVED` or `LIKELY_ARRIVED`). Never loads `offline-engine` (timetable.json)
 * until arrival, for stationary 0-leg riders, when tombstoned, or when already saved.
 */
export async function maybeSaveCompletedSyncRide(
  params: SaveCompletedSyncRideParams,
): Promise<RideLogEntry | null> {
  const { session, riderId, fareCategory, completedAtMs } = params;
  const itinerary = session.itinerary;
  if (!itinerary) return null;

  const myRider = session.riders.find((r) => r.id === riderId);
  if (!myRider || (myRider.progress !== "ARRIVED" && myRider.progress !== "LIKELY_ARRIVED")) {
    return null;
  }

  const riderPlan = itinerary.riders.find((r) => r.riderId === riderId);
  const hasRiddenLegs = Boolean(
    riderPlan?.legs.some(
      (leg) => leg.stopCount > 0 && leg.originStationId !== leg.destinationStationId,
    ),
  );
  if (!hasRiddenLegs) return null;

  const expectedId = buildSyncReceiptId(session.code, itinerary.serviceDate, riderId);
  if (isSyncReceiptDismissed(expectedId)) return null;

  const desiredKind = myRider.progress === "LIKELY_ARRIVED" ? "likely-arrived" : "arrived";
  const existing = readRideLogbook().find((e) => e.id === expectedId);
  if (existing && existing.completionKind === desiredKind) {
    return existing;
  }

  const engine = await loadOfflineEngine();
  const entry = engine.buildSyncRideReceiptOffline({
    session,
    riderId,
    fareCategory,
    completedAtMs,
  });
  if (!entry) return null;

  upsertRideLogEntry(entry);
  return entry;
}

export function removeSyncRideReceipt(id: string): void {
  removeRideLogEntry(id);
  dismissSyncReceipt(id);
}

export function restoreSyncRideReceipt(entry: RideLogEntry): void {
  undismissSyncReceipt(entry.id);
  upsertRideLogEntry(entry);
}
