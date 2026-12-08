import { formatServiceTime, type TripTransfer } from "@tidebound/bart-math";

import type { ServiceAlert, SnapshotMeta } from "./types";

/**
 * Formats seconds since service-day midnight into 12-hour lowercase signage format,
 * e.g. "5:42 pm" or "12:05 am" (supporting post-midnight >= 86400 via formatServiceTime).
 */
export function formatClockTime(timeSec: number): string {
  const hhmm = formatServiceTime(timeSec);
  const [rawHour = "00", rawMin = "00"] = hhmm.split(":");
  const hour24 = Number(rawHour) % 24;
  const suffix = hour24 >= 12 ? "pm" : "am";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${rawMin} ${suffix}`;
}

/**
 * Formats a Unix epoch timestamp (in seconds) into Pacific 12-hour lowercase time.
 */
export function formatEpochClockTime(epochMs: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(epochMs));

  const hour = parts.find((p) => p.type === "hour")?.value ?? "12";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  const dayPeriod = (parts.find((p) => p.type === "dayPeriod")?.value ?? "pm").toLowerCase();
  return `${hour}:${minute} ${dayPeriod}`;
}

export function formatDuration(durationSec: number): string {
  const totalMin = Math.max(0, Math.round(durationSec / 60));
  if (totalMin < 60) {
    return `${totalMin} min`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins === 0 ? `${hours} hr` : `${hours} hr ${mins} min`;
}

export function formatDelay(delaySec: number): string | null {
  if (delaySec < 60) {
    return null;
  }
  const mins = Math.round(delaySec / 60);
  return `${mins} min late`;
}

/** Formats 6-char share codes as two 3-char groups ("K7P 4M2") for reading aloud. */
export function formatShareCode(code: string): string {
  const clean = code.trim().toUpperCase();
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return clean;
}

/** Accepts raw codes, spaced/hyphenated codes, or full `/sync/K7P4M2` URLs. */
export function normalizeShareCodeInput(raw: string): string {
  const trimmed = raw.trim();
  const syncPathMatch = /\/sync\/([a-zA-Z0-9\s-]+)/i.exec(trimmed);
  const candidate = syncPathMatch?.[1] ?? trimmed;
  return candidate
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase()
    .slice(0, 6);
}

export interface FreshnessDisplay {
  tone: "fine" | "stale" | "critical";
  label: string;
  tooltip: string;
}

/**
 * How old the snapshot is now: the server's `ageMs`, plus any HTTP cache/revalidation `httpAgeMs`,
 * plus the time since it arrived, both read on this device's clock. Comparing the device clock
 * with the server's `updatedAtMs` would be off by however wrong the device clock is (a laptop set
 * 12 hours ahead showed "720 min old").
 */
export function snapshotAgeMs(snapshot: SnapshotMeta, nowMs: number): number | null {
  if (snapshot.ageMs === null) {
    return null;
  }
  const httpAgeMs =
    typeof snapshot.httpAgeMs === "number" &&
    Number.isFinite(snapshot.httpAgeMs) &&
    snapshot.httpAgeMs > 0
      ? snapshot.httpAgeMs
      : 0;
  const baseAgeMs = snapshot.ageMs + httpAgeMs;
  if (snapshot.receivedAtMs === undefined || nowMs <= 0) {
    return baseAgeMs;
  }
  return baseAgeMs + Math.max(0, nowMs - snapshot.receivedAtMs);
}

const LIVE_HOLD_MS = 30_000;

/**
 * Keep the fast live-feed snapshot while active so a 60s `/v1/alerts` poll cannot mask a stale
 * train/departure feed, and only replace on alerts-only pages after 30s without a live poll.
 */
export function shouldAcceptSnapshot(prev: SnapshotMeta, next: SnapshotMeta): boolean {
  const prevSource = prev.source ?? "live";
  const nextSource = next.source ?? "live";
  if (prevSource === "live" && nextSource === "alerts") {
    return (
      prev.updatedAtMs === null ||
      prev.receivedAtMs === undefined ||
      (next.receivedAtMs !== undefined && next.receivedAtMs - prev.receivedAtMs > LIVE_HOLD_MS)
    );
  }
  if (prevSource === "alerts" && nextSource === "live") return true;
  if (next.updatedAtMs === null) {
    return prev.updatedAtMs === null && next.version > prev.version;
  }
  if (prev.updatedAtMs === null) return true;
  if (next.updatedAtMs > prev.updatedAtMs) return true;
  return next.updatedAtMs === prev.updatedAtMs && (next.stale || !prev.stale);
}

export interface OfflineFreshnessInput {
  mode: "estimated" | "schedule-only" | "offline";
  ageMs: number | null;
}

function formatAgo(ageMs: number | null): string {
  const mins = ageMs !== null ? Math.round(ageMs / 60_000) : 0;
  return mins < 1 ? "<1 min ago" : `${mins} min ago`;
}

export function formatOfflineEstimateNote(
  mode: "estimated" | "schedule-only",
  ageMs: number | null,
  subject: "Times" | "Trips" = "Times",
): string {
  if (mode === "estimated") {
    return `No connection. ${subject} are estimates from ${formatAgo(ageMs)}.`;
  }
  return `No connection. ${subject} come from the timetable.`;
}

export function formatFreshness(
  snapshot: SnapshotMeta,
  offline = false,
  offlineEstimate?: OfflineFreshnessInput,
): FreshnessDisplay {
  if (offline) {
    if (offlineEstimate?.mode === "estimated") {
      return {
        tone: "stale",
        label: "Estimated",
        tooltip: `No connection. Using delays from ${formatAgo(offlineEstimate.ageMs)}.`,
      };
    }
    if (offlineEstimate?.mode === "schedule-only") {
      return {
        tone: "stale",
        label: "Schedule only",
        tooltip: "No connection. Times come from the timetable.",
      };
    }
    return {
      tone: "critical",
      label: "Offline",
      tooltip: "Can't reach Tidebound",
    };
  }
  const ageSec = snapshot.ageMs === null ? 0 : Math.max(0, Math.round(snapshot.ageMs / 1000));
  const staleAfterSec = snapshot.source === "alerts" ? 180 : 60;
  if (snapshot.stale || ageSec >= staleAfterSec) {
    const mins = Math.max(1, Math.round(ageSec / 60));
    return {
      tone: "stale",
      label: `Data ${mins} min old`,
      tooltip: `Live data is ${mins} min old`,
    };
  }
  if (ageSec >= 15) {
    const tooltip =
      ageSec >= 60 ? `Updated ${Math.round(ageSec / 60)} min ago` : `Updated ${ageSec}s ago`;
    return {
      tone: "fine",
      label: snapshot.source === "alerts" && ageSec >= 60 ? "Live" : `Updated ${ageSec}s ago`,
      tooltip,
    };
  }
  return {
    tone: "fine",
    label: "Live",
    tooltip: `Updated ${ageSec}s ago`,
  };
}

/**
 * Formats Train Sync instruction text with human station names and 12-hour times
 * instead of raw GTFS station IDs and 24-hour HH:MM strings (DESIGN.md §14).
 */
export function formatSyncInstructionText(
  text: string,
  resolveStation: (code: string) => string,
): string {
  return text
    .replace(/\b([A-Z0-9]{4})\b/g, (match, code: string) => {
      const name = resolveStation(code);
      return name !== code ? name : match;
    })
    .replace(
      /\b([01]?\d|2\d):([0-5]\d)\b(?!\s*(?:am|pm)\b)/gi,
      (_m, hhStr: string, mmStr: string) =>
        formatClockTime(Number(hhStr) * 3600 + Number(mmStr) * 60),
    );
}

/** Returns true when a feed alert header is empty or generic BART boilerplate. */
export function isGenericAlertHeader(header: string): boolean {
  const trimmed = header.trim();
  return !trimmed || /^(bart\.gov\s*alert|bart\s*alert|service\s*alert|advisory)$/i.test(trimmed);
}

/** Picks a concise summary line when an alert's header is generic boilerplate. */
export function formatAlertHeadline(
  alert: { header: string; description: string },
  maxLen = 120,
): string {
  const header = alert.header.trim();
  if (!isGenericAlertHeader(header)) {
    return header;
  }
  const desc = alert.description.replace(/\s+/g, " ").trim();
  if (!desc) return header || "Service alert";

  const firstSentenceEnd = desc.search(/[.!?](?:\s|$)/);
  if (firstSentenceEnd !== -1 && firstSentenceEnd + 1 <= maxLen) {
    return desc.slice(0, firstSentenceEnd + 1);
  }
  if (desc.length <= maxLen) return desc;

  const clipped = desc.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = clipped.lastIndexOf(" ");
  const prefix = lastSpace > maxLen * 0.5 ? clipped.slice(0, lastSpace) : clipped;
  return `${prefix.trimEnd()}…`;
}

/**
 * Keeps only alerts tied to a specific line or station on an itinerary card; untargeted
 * system-wide BART notices stay on /alerts instead of repeating on every unrelated trip.
 */
export function filterRelevantItineraryWarnings(warnings: readonly ServiceAlert[]): ServiceAlert[] {
  return warnings.filter(
    (alert) => alert.affectedLineIds.length > 0 || alert.affectedStationIds.length > 0,
  );
}

/**
 * Extracts a concise leading category prefix ending in a colon (e.g.
 * `"Single Tracking Alert:"` or `"Reduced service alert:"`) so UI rows can emphasize it.
 */
export function splitAdvisoryTitle(title: string): { prefix: string | null; rest: string } {
  const trimmed = title.trim();
  const match = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9 /&-]{1,46}:)\s+(.+)$/);
  if (!match) {
    return { prefix: null, rest: trimmed };
  }
  const [, rawPrefix, rest] = match;
  if (!rawPrefix || !rest || /^https?:$/i.test(rawPrefix)) {
    return { prefix: null, rest: trimmed };
  }
  return { prefix: rawPrefix, rest };
}

/** Format a transfer's timed/cross-platform margin or incoming-delay risk cue for ItineraryCard & Sync UI. */
export function formatTransferCue(
  transfer: Pick<
    TripTransfer,
    "marginSec" | "transferMarginSec" | "isCrossPlatform" | "incomingDelaySec" | "risk"
  >,
): { text: string; tone: "muted" | "attention" | "critical" } | null {
  const marginSec = transfer.transferMarginSec ?? transfer.marginSec;
  const marginMin = Math.max(1, Math.floor(marginSec / 60));
  const incomingLateMin = Math.max(1, Math.round((transfer.incomingDelaySec ?? 0) / 60));
  const risk = transfer.risk ?? (marginSec < 120 ? "tight" : "comfortable");

  if (risk === "at-risk") {
    return {
      tone: "critical",
      text:
        (transfer.incomingDelaySec ?? 0) >= 60
          ? `At risk — incoming train +${incomingLateMin}m late`
          : `At risk — ${marginMin} min margin`,
    };
  }
  if (risk === "tight") {
    return {
      tone: "attention",
      text: `${transfer.isCrossPlatform ? "Cross-platform · " : ""}Tight · ${marginMin} min`,
    };
  }
  if (transfer.isCrossPlatform) {
    return {
      tone: "muted",
      text: `Cross-platform · ${marginMin} min margin`,
    };
  }
  return null;
}
