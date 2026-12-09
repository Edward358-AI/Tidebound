import type { BeforeSendEvent } from "@vercel/analytics/next";

/**
 * Redacts active Train Sync share codes from analytics URLs before events are
 * sent so room codes never appear in Vercel Web Analytics path reports.
 */
export function sanitizeAnalyticsEvent(event: BeforeSendEvent): BeforeSendEvent | null {
  try {
    const parsed = new URL(event.url);
    let changed = false;
    if (/^\/sync\/[^/]+/.test(parsed.pathname)) {
      parsed.pathname = "/sync/[code]";
      parsed.search = "";
      changed = true;
    } else {
      for (const key of [...parsed.searchParams.keys()]) {
        if (key.toLowerCase() === "sync") {
          parsed.searchParams.delete(key);
          changed = true;
        }
      }
    }
    if (changed) {
      return {
        ...event,
        url: parsed.toString(),
      };
    }
  } catch {
    // Keep non-URL strings unchanged if ever passed.
  }
  return event;
}
