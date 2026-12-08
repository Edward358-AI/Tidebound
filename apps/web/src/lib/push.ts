import type { StationId } from "@tidebound/bart-data";

import { getApiBaseUrl } from "./api";
import { buildServiceWorkerUrl } from "./sw-client";
import { readStoredRiderToken } from "./sync-storage";

export interface SyncPushCategories {
  critical: boolean;
  updates: boolean;
  boarding?: boolean;
  transfer?: boolean;
}

export interface SerializedPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export type PushEnvironment = "supported" | "ios-install-required" | "unsupported" | "denied";

export interface DetectPushEnvOptions {
  userAgent?: string;
  standalone?: boolean;
  permission?: NotificationPermission;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isIosDevice(userAgent: string): boolean {
  return /(iphone|ipad|ipod)/i.test(userAgent);
}

export function detectPushEnvironment(opts?: DetectPushEnvOptions): PushEnvironment {
  const ua = opts?.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const standalone =
    opts?.standalone ??
    (typeof window !== "undefined" &&
      (Boolean(window.matchMedia?.("(display-mode: standalone)").matches) ||
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone)));

  if (isIosDevice(ua) && !standalone) {
    return "ios-install-required";
  }

  const hasSw =
    opts?.hasServiceWorker ?? (typeof navigator !== "undefined" && "serviceWorker" in navigator);
  const hasPush =
    opts?.hasPushManager ?? (typeof window !== "undefined" && "PushManager" in window);
  const hasNotif =
    opts?.hasNotification ?? (typeof window !== "undefined" && typeof Notification !== "undefined");

  if (!hasSw || !hasPush || !hasNotif) {
    return "unsupported";
  }

  const permission =
    opts?.permission ?? (typeof Notification !== "undefined" ? Notification.permission : "default");
  if (permission === "denied") {
    return "denied";
  }

  return "supported";
}

export function serializePushSubscription(
  sub: PushSubscription,
): SerializedPushSubscription | null {
  const json = sub.toJSON();
  const endpoint = json.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

async function fetchPushConfig(): Promise<{ enabled: boolean; publicKey: string | null } | null> {
  try {
    const res = await fetch(`${getApiBaseUrl()}/v1/push/config`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as { enabled: boolean; publicKey: string | null };
  } catch {
    return null;
  }
}

export async function getExistingPushEndpoint(): Promise<string | null> {
  if (detectPushEnvironment() !== "supported") return null;
  if (Notification.permission !== "granted") return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const sub = await registration?.pushManager.getSubscription();
    return sub?.endpoint ?? null;
  } catch {
    return null;
  }
}

export async function unsubscribePushSubscription(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const sub = await registration?.pushManager.getSubscription();
    if (sub) {
      await sub.unsubscribe().catch(() => false);
    }
  } catch {
    // Best-effort cleanup when push subscription is unavailable.
  }
}

export type PushSubscriptionResult =
  { ok: true; subscription: SerializedPushSubscription } | { ok: false; reason: string };

const SW_READY_TIMEOUT_MS = 5_000;

async function resolvePushServiceWorkerRegistration(
  allowRegister: boolean,
): Promise<ServiceWorkerRegistration | null> {
  try {
    let registration = await navigator.serviceWorker.getRegistration("/");
    if (!registration && allowRegister) {
      registration = await navigator.serviceWorker.register(buildServiceWorkerUrl(), {
        scope: "/",
      });
    }
    if (!registration) return null;
    if (registration.active) return registration;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), SW_READY_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export async function ensurePushSubscriptionWithResult(opts?: {
  requestPermission?: boolean;
}): Promise<PushSubscriptionResult> {
  const env = detectPushEnvironment();
  if (env === "ios-install-required") {
    return { ok: false, reason: "Add Tidebound to your Home Screen first on iPhone or iPad." };
  }
  if (env === "denied") {
    return {
      ok: false,
      reason:
        "Notifications were blocked. Allow notifications for Tidebound in your browser settings.",
    };
  }
  if (env === "unsupported") {
    return { ok: false, reason: "Push notifications are not supported in this browser." };
  }

  if (Notification.permission === "default") {
    if (!opts?.requestPermission) {
      return { ok: false, reason: "Notification permission has not been granted yet." };
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        return {
          ok: false,
          reason:
            perm === "denied"
              ? "Notifications were blocked. Allow notifications for Tidebound in your browser settings."
              : "Notification permission was dismissed.",
        };
      }
    } catch {
      return { ok: false, reason: "Could not request notification permission in this browser." };
    }
  } else if (Notification.permission !== "granted") {
    return { ok: false, reason: "Notifications are not permitted in this browser." };
  }

  const config = await fetchPushConfig();
  if (!config) {
    return { ok: false, reason: "Could not reach Tidebound server to configure push alerts." };
  }
  if (!config.enabled || !config.publicKey) {
    return { ok: false, reason: "Background web push is not configured on this server." };
  }

  const registration = await resolvePushServiceWorkerRegistration(Boolean(opts?.requestPermission));
  if (!registration) {
    return {
      ok: false,
      reason: "Service worker is not active yet. Reload the page and try again.",
    };
  }

  try {
    let existing = await registration.pushManager.getSubscription();

    if (existing) {
      const rawKey = existing.options?.applicationServerKey;
      const existingKey = rawKey ? uint8ArrayToBase64Url(new Uint8Array(rawKey)) : null;
      if (existingKey !== config.publicKey) {
        await existing.unsubscribe().catch(() => false);
        existing = null;
      }
    }

    const sub =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(config.publicKey),
      }));

    const serialized = serializePushSubscription(sub);
    if (!serialized) {
      return { ok: false, reason: "Browser returned an incomplete push subscription." };
    }
    return { ok: true, subscription: serialized };
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/push service|abort/i.test(message)) {
      return {
        ok: false,
        reason:
          'Browser push service failed. In Brave, enable "Use Google services for push messaging" in Privacy settings; private/incognito windows also block push.',
      };
    }
    return {
      ok: false,
      reason: message
        ? `Could not subscribe to background notifications: ${message}`
        : "Could not subscribe to background notifications right now.",
    };
  }
}

export async function ensurePushSubscription(opts?: {
  requestPermission?: boolean;
}): Promise<SerializedPushSubscription | null> {
  const res = await ensurePushSubscriptionWithResult(opts);
  return res.ok ? res.subscription : null;
}

export type PushAlarmKind = "arrival" | "boarding";
export type PushAlarmReturnPath = "map" | "trip";

export async function registerAlarmPush(
  alarm: {
    tripId: string;
    stationId: StationId;
    kind?: PushAlarmKind;
    leadMinutes: 1 | 2 | 5 | 10;
    platformCode?: string;
    returnPath?: PushAlarmReturnPath;
    lineId: string;
    headsign: string;
    serviceDate?: string;
    arrivalSec?: number;
  },
  opts?: { requestPermission?: boolean },
): Promise<{ id: string; expiresAtMs: number } | null> {
  try {
    const subscription = await ensurePushSubscription({
      requestPermission: opts?.requestPermission ?? false,
    });
    if (!subscription) return null;

    const res = await fetch(`${getApiBaseUrl()}/v1/push/alarms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscription, ...alarm }),
    });
    if (!res.ok) return null;
    return (await res.json()) as { id: string; expiresAtMs: number };
  } catch {
    return null;
  }
}

export async function unregisterAlarmPush(opts: {
  id?: string;
  tripId: string;
  kind?: PushAlarmKind;
}): Promise<void> {
  try {
    if (opts.id) {
      await fetch(`${getApiBaseUrl()}/v1/push/alarms/${encodeURIComponent(opts.id)}`, {
        method: "DELETE",
      });
      return;
    }
    const endpoint = await getExistingPushEndpoint();
    if (!endpoint) return;
    await fetch(`${getApiBaseUrl()}/v1/push/alarms`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        endpoint,
        tripId: opts.tripId,
        ...(opts.kind ? { kind: opts.kind } : {}),
      }),
    });
  } catch {
    // Best-effort cleanup when offline or backend restarted.
  }
}

export async function registerSyncPush(
  code: string,
  riderId?: string | null,
  opts?: {
    requestPermission?: boolean;
    syncCategories?: SyncPushCategories;
    riderToken?: string | null;
  },
): Promise<boolean> {
  try {
    const categories = opts?.syncCategories;
    if (
      categories &&
      !categories.critical &&
      !categories.updates &&
      categories.boarding === false &&
      categories.transfer === false
    ) {
      await unregisterSyncPush(code);
      return false;
    }

    const subscription = await ensurePushSubscription({
      requestPermission: opts?.requestPermission ?? false,
    });
    if (!subscription) return false;

    const normalized = code.trim().toUpperCase();
    const token = opts?.riderToken ?? readStoredRiderToken(normalized);
    const res = await fetch(`${getApiBaseUrl()}/v1/push/sync/${encodeURIComponent(normalized)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { "x-rider-token": token } : {}),
      },
      body: JSON.stringify({
        subscription,
        ...(riderId ? { riderId } : {}),
        ...(opts?.syncCategories ? { syncCategories: opts.syncCategories } : {}),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function unregisterSyncPush(code: string): Promise<void> {
  try {
    const endpoint = await getExistingPushEndpoint();
    if (!endpoint) return;
    const normalized = code.trim().toUpperCase();
    await fetch(`${getApiBaseUrl()}/v1/push/sync/${encodeURIComponent(normalized)}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint }),
    });
  } catch {
    // Best-effort cleanup.
  }
}

export async function sendTestPushNotification(): Promise<
  { ok: true } | { ok: false; reason: string }
> {
  try {
    const subResult = await ensurePushSubscriptionWithResult({ requestPermission: true });
    if (!subResult.ok) {
      return subResult;
    }
    const res = await fetch(`${getApiBaseUrl()}/v1/push/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscription: subResult.subscription }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, reason: body?.error ?? `Push failed (${res.status}).` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "Could not reach Tidebound server." };
  }
}
