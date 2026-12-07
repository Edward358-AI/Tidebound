import type { SyncBreakReason, SyncItinerary, TrainPosition } from "@tidebound/bart-math";
import type { Socket } from "socket.io-client";

import { getApiBaseUrl } from "./api";
import { SAMPLE_DATA_ONLY } from "./sample-mode";
import type { SnapshotMeta, SyncSession, TrackedTrain, UpcomingStop } from "./types";

export interface TrainPositionEvent {
  tripId: string;
  train: (TrainPosition & { upcomingStops?: UpcomingStop[] }) | null;
  snapshot: SnapshotMeta;
}

export interface SyncStateEvent {
  session: SyncSession;
  snapshot: SnapshotMeta;
}

export interface SyncUpdateEvent {
  event:
    | "PLANNED"
    | "ADJUSTED"
    | "BROKEN"
    | "RIDER_JOINED"
    | "RIDER_LEFT"
    | "RIDER_KICKED"
    | "HOST_CHANGED"
    | "ROOM_LOCKED"
    | "SETTINGS_UPDATED"
    | "CHANGE_REQUESTED"
    | "CHANGE_REQUEST_RESOLVED"
    | "RIDER_PROGRESS"
    | "NO_SERVICE_REMAINING"
    | "COMPLETED"
    | "ROOM_ENDED";
  code: string;
  session: SyncSession;
  itinerary: SyncItinerary | null;
  planChanged?: boolean;
  maxTimeShiftSec?: number;
  brokenItinerary?: SyncItinerary | null;
  reasons?: SyncBreakReason[];
  kickedRiderId?: string;
  kickedByLabel?: string;
  nudgedRiderId?: string;
  nudgedByLabel?: string;
  targetRiderId?: string;
  actorLabel?: string;
  changeSummary?: string;
  snapshot: SnapshotMeta;
}

export interface SyncErrorEvent {
  code: string;
  error: string;
}

let sharedSocket: Socket | null = null;
let socketPromise: Promise<Socket | null> | null = null;

type TrainListener = (payload: TrainPositionEvent) => void;
const trainListeners = new Map<string, Set<TrainListener>>();

type SyncHandlers = {
  onState?: (payload: SyncStateEvent) => void;
  onUpdate?: (payload: SyncUpdateEvent) => void;
  onError?: (payload: SyncErrorEvent) => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
};
const syncSubscriptions = new Map<string, Set<SyncHandlers>>();

export function getRealtimeSocket(): Socket | null {
  if (SAMPLE_DATA_ONLY || typeof window === "undefined") {
    return null;
  }
  return sharedSocket;
}

/** Lazily loads `socket.io-client` and initializes the singleton socket on first subscription. */
export function ensureRealtimeSocket(): Promise<Socket | null> {
  if (SAMPLE_DATA_ONLY || typeof window === "undefined") {
    return Promise.resolve(null);
  }
  if (sharedSocket) return Promise.resolve(sharedSocket);
  if (socketPromise) return socketPromise;

  socketPromise = import("socket.io-client")
    .then(({ io }) => {
      if (sharedSocket) return sharedSocket;

      const socket = io(getApiBaseUrl(), {
        transports: ["websocket", "polling"],
        autoConnect: true,
        reconnection: true,
      });

      socket.on("connect", () => {
        for (const tripId of trainListeners.keys()) {
          socket.emit("train:subscribe", { tripId });
        }
        for (const [code, handlers] of syncSubscriptions.entries()) {
          socket.emit("sync:subscribe", { code });
          for (const h of handlers) h.onConnect?.();
        }
      });

      const notifyDisconnect = () => {
        for (const handlers of syncSubscriptions.values()) {
          for (const h of handlers) h.onDisconnect?.();
        }
      };
      socket.on("disconnect", notifyDisconnect);
      socket.on("connect_error", notifyDisconnect);

      socket.on("train:position", (payload: TrainPositionEvent) => {
        const listeners = trainListeners.get(payload.tripId);
        if (!listeners) return;
        for (const cb of listeners) {
          cb(payload);
        }
      });

      socket.on("sync:state", (payload: SyncStateEvent) => {
        const code = payload.session.code.trim().toUpperCase();
        const handlers = syncSubscriptions.get(code);
        if (!handlers) return;
        for (const h of handlers) h.onState?.(payload);
      });

      socket.on("sync:update", (payload: SyncUpdateEvent) => {
        const code = payload.code.trim().toUpperCase();
        const handlers = syncSubscriptions.get(code);
        if (!handlers) return;
        for (const h of handlers) h.onUpdate?.(payload);
      });

      socket.on("sync:error", (payload: SyncErrorEvent) => {
        const code = payload.code.trim().toUpperCase();
        const handlers = syncSubscriptions.get(code);
        if (!handlers) return;
        for (const h of handlers) h.onError?.(payload);
      });

      sharedSocket = socket;
      return sharedSocket;
    })
    .catch((err) => {
      socketPromise = null;
      throw err;
    });

  return socketPromise;
}

export function normalizeSocketTrain(
  raw: (TrainPosition & { upcomingStops?: UpcomingStop[] }) | null,
): TrackedTrain | null {
  if (!raw) return null;
  return {
    ...raw,
    upcomingStops: raw.upcomingStops ?? [],
  };
}

/**
 * Reference-counted `train:subscribe` for a single tripId. Re-subscribes on reconnect.
 */
export function subscribeTrain(tripId: string, listener: TrainListener): () => void {
  if (SAMPLE_DATA_ONLY || typeof window === "undefined" || !tripId) {
    return () => {};
  }

  let listeners = trainListeners.get(tripId);
  if (!listeners) {
    listeners = new Set();
    trainListeners.set(tripId, listeners);
  }
  listeners.add(listener);

  let active = true;
  if (sharedSocket) {
    if (sharedSocket.connected) {
      sharedSocket.emit("train:subscribe", { tripId });
    }
  } else {
    void ensureRealtimeSocket()
      .then((socket) => {
        if (!active || !socket) return;
        if (socket.connected) {
          socket.emit("train:subscribe", { tripId });
        }
      })
      .catch(() => {});
  }

  return () => {
    active = false;
    const current = trainListeners.get(tripId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      trainListeners.delete(tripId);
      if (sharedSocket?.connected) {
        sharedSocket.emit("train:unsubscribe", { tripId });
      }
    }
  };
}

/**
 * Reference-counted `sync:subscribe` for a Train Sync room.
 */
export function subscribeSyncSession(code: string, handlers: SyncHandlers): () => void {
  const normalized = code.trim().toUpperCase();
  if (SAMPLE_DATA_ONLY || typeof window === "undefined" || !normalized) {
    return () => {};
  }

  let set = syncSubscriptions.get(normalized);
  if (!set) {
    set = new Set();
    syncSubscriptions.set(normalized, set);
  }
  set.add(handlers);

  let active = true;
  if (sharedSocket) {
    if (sharedSocket.connected) {
      sharedSocket.emit("sync:subscribe", { code: normalized });
    }
  } else {
    void ensureRealtimeSocket()
      .then((socket) => {
        if (!active || !socket) return;
        if (socket.connected) {
          socket.emit("sync:subscribe", { code: normalized });
        }
      })
      .catch(() => {});
  }

  return () => {
    active = false;
    const current = syncSubscriptions.get(normalized);
    if (!current) return;
    current.delete(handlers);
    if (current.size === 0) {
      syncSubscriptions.delete(normalized);
      if (sharedSocket?.connected) {
        sharedSocket.emit("sync:unsubscribe", { code: normalized });
      }
    }
  };
}
