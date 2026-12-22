import { createRequire } from "node:module";

import {
  findEarliestLiveStopIndex,
  getTransitIndex,
  resolveTripSchedule,
  serviceClockToEpochSec,
  toServiceClock,
  type BartStaticData,
  type RealtimeOverlay,
  type StopTimeUpdate,
  type TripUpdateOverlay,
} from "@tidebound/bart-math";
import type { transit_realtime as TransitRealtimeNs } from "gtfs-realtime-bindings";

import type {
  PlannedAdvisory,
  PlannedAdvisoryKind,
  RawEtdEstimate,
  ServiceAlert,
} from "../stores/types";

const require = createRequire(import.meta.url);
const { transit_realtime } = require("gtfs-realtime-bindings") as {
  transit_realtime: typeof TransitRealtimeNs;
};

const LEGACY_LINE_COLOR_ALIASES: Record<string, string> = {
  beige: "grey",
  // BART legacy ETD emits WHITE on dynamic/uncolored short-turn trains; leave lineId unset so destination matching resolves it.
  white: "",
};

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "toNumber" in value &&
    typeof (value as { toNumber?: unknown }).toNumber === "function"
  ) {
    const num = (value as { toNumber(): number }).toNumber();
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const rec = asRecord(value);
  if (rec && typeof rec["#cdata-section"] === "string") {
    return rec["#cdata-section"].trim();
  }
  return "";
}

function extractTranslatedString(
  ts: TransitRealtimeNs.ITranslatedString | null | undefined,
): string {
  const translations = ts?.translation;
  if (!translations || translations.length === 0) return "";
  const english = translations.find((t) => t.language?.toLowerCase().startsWith("en") && t.text);
  return (english?.text ?? translations[0]?.text ?? "").trim();
}

function stopUpdateKey(stu: StopTimeUpdate, fallbackIdx: number): string {
  if (stu.stopIndex !== undefined) return `i:${stu.stopIndex}`;
  if (stu.stopId !== undefined) return `s:${stu.stopId}`;
  return `k:${fallbackIdx}`;
}

function mergeTripUpdateOverlays(
  existing: TripUpdateOverlay,
  incoming: TripUpdateOverlay,
  isStaticTrip: boolean,
): TripUpdateOverlay {
  const merged: TripUpdateOverlay = {
    tripId: existing.tripId,
    serviceDate: incoming.serviceDate ?? existing.serviceDate,
  };
  if (existing.added || incoming.added) merged.added = true;
  if (existing.canceled || incoming.canceled) merged.canceled = true;
  const delaySec = incoming.delaySec ?? existing.delaySec;
  if (delaySec !== undefined) merged.delaySec = delaySec;

  const baseStops = existing.stopTimeUpdates ?? [];
  const nextStops = incoming.stopTimeUpdates ?? [];
  if (baseStops.length > 0 || nextStops.length > 0) {
    const byKey = new Map<string, StopTimeUpdate>();
    baseStops.forEach((stu, i) => byKey.set(stopUpdateKey(stu, i), stu));
    nextStops.forEach((stu, i) => byKey.set(stopUpdateKey(stu, baseStops.length + i), stu));
    const combined = [...byKey.values()];
    if (!isStaticTrip) {
      combined.sort(
        (a, b) =>
          (a.arrivalTimeSec ?? a.departureTimeSec ?? Number.POSITIVE_INFINITY) -
          (b.arrivalTimeSec ?? b.departureTimeSec ?? Number.POSITIVE_INFINITY),
      );
    }
    merged.stopTimeUpdates = combined;
  }
  return merged;
}

/** Decode a GTFS-RT `TripUpdates` protobuf payload into a `RealtimeOverlay`. */
export function parseTripUpdatesProtobuf(
  bytes: Uint8Array,
  staticData: BartStaticData,
  receivedAtMs: number,
): RealtimeOverlay {
  const feed = transit_realtime.FeedMessage.decode(bytes);
  const index = getTransitIndex(staticData);
  const fallbackServiceDate = toServiceClock(new Date(receivedAtMs)).serviceDate;
  const serviceMidnightCache = new Map<string, number>();

  const getServiceOriginSec = (serviceDate: string): number => {
    let origin = serviceMidnightCache.get(serviceDate);
    if (origin === undefined) {
      origin = serviceClockToEpochSec({ serviceDate, timeSec: 0 });
      serviceMidnightCache.set(serviceDate, origin);
    }
    return origin;
  };

  const trips: Record<string, TripUpdateOverlay> = {};
  const addedEnum = transit_realtime.TripDescriptor.ScheduleRelationship.ADDED;
  const canceledEnum = transit_realtime.TripDescriptor.ScheduleRelationship.CANCELED;
  const skippedEnum = transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SKIPPED;
  // Platforms seen under non-ADDED trip IDs the schedule lacks (BART's Antioch extension), minus any
  // matched or ADDED trip, so short-turn shuttles or stray unmatched trips don't hide live lines.
  const matchedStopIds = new Set<string>();
  const unmatchedStopIds = new Set<string>();

  for (const entity of feed.entity) {
    const tu = entity.tripUpdate;
    if (!tu) continue;
    const tripId = tu.trip?.tripId;
    if (!tripId) continue;

    const rawStartDate = tu.trip?.startDate;
    const serviceDate =
      rawStartDate && /^\d{8}$/.test(rawStartDate) ? rawStartDate : fallbackServiceDate;
    const originEpochSec = getServiceOriginSec(serviceDate);

    const added = tu.trip?.scheduleRelationship === addedEnum;
    const canceled = tu.trip?.scheduleRelationship === canceledEnum;
    const tripDelaySec = toFiniteNumber(tu.delay);
    const staticTrip = index.tripById.get(tripId);

    const stopTimeUpdates: StopTimeUpdate[] = [];
    for (const stu of tu.stopTimeUpdate ?? []) {
      if (stu.stopId) (staticTrip || added ? matchedStopIds : unmatchedStopIds).add(stu.stopId);
      const update: StopTimeUpdate = {};

      // Prefer GTFS stop_sequence when it maps cleanly inside the static trip;
      // fall back to stopId when sequence is absent.
      const stopSeq = toFiniteNumber(stu.stopSequence);
      if (stopSeq !== undefined && staticTrip) {
        if (stopSeq >= 0 && stopSeq <= staticTrip.stopTimes.length) {
          // GTFS stop_sequence is typically 1-based; verify against stopId if present.
          const oneBasedIdx = stopSeq - 1;
          const zeroBasedIdx = stopSeq;
          const oneBasedStopId =
            oneBasedIdx >= 0
              ? index.platformByIndex[staticTrip.stopTimes[oneBasedIdx]![0]]?.stopId
              : undefined;
          const zeroBasedStopId =
            zeroBasedIdx < staticTrip.stopTimes.length
              ? index.platformByIndex[staticTrip.stopTimes[zeroBasedIdx]![0]]?.stopId
              : undefined;

          if (stu.stopId) {
            if (oneBasedStopId === stu.stopId) {
              update.stopIndex = oneBasedIdx;
            } else if (zeroBasedStopId === stu.stopId) {
              update.stopIndex = zeroBasedIdx;
            }
          } else if (oneBasedIdx >= 0) {
            update.stopIndex = oneBasedIdx;
          }
        }
      }

      if (stu.stopId) {
        update.stopId = stu.stopId;
      }

      const arrDelay = toFiniteNumber(stu.arrival?.delay);
      const arrEpoch = toFiniteNumber(stu.arrival?.time);
      if (arrDelay !== undefined) update.arrivalDelaySec = arrDelay;
      if (arrEpoch !== undefined) {
        update.arrivalTimeSec = Math.round(arrEpoch - originEpochSec);
      }

      const depDelay = toFiniteNumber(stu.departure?.delay);
      const depEpoch = toFiniteNumber(stu.departure?.time);
      if (depDelay !== undefined) update.departureDelaySec = depDelay;
      if (depEpoch !== undefined) {
        update.departureTimeSec = Math.round(depEpoch - originEpochSec);
      }

      if (stu.scheduleRelationship === skippedEnum) {
        update.skipped = true;
      }

      if (
        update.stopIndex !== undefined ||
        update.stopId !== undefined ||
        update.arrivalDelaySec !== undefined ||
        update.arrivalTimeSec !== undefined ||
        update.departureDelaySec !== undefined ||
        update.departureTimeSec !== undefined ||
        update.skipped !== undefined
      ) {
        stopTimeUpdates.push(update);
      }
    }

    const overlayTrip: TripUpdateOverlay = {
      tripId,
      serviceDate,
    };
    if (added) overlayTrip.added = true;
    if (canceled) overlayTrip.canceled = true;
    if (tripDelaySec !== undefined) overlayTrip.delaySec = tripDelaySec;
    if (stopTimeUpdates.length > 0) overlayTrip.stopTimeUpdates = stopTimeUpdates;

    const existing = trips[tripId];
    trips[tripId] = existing
      ? mergeTripUpdateOverlays(existing, overlayTrip, Boolean(staticTrip))
      : overlayTrip;
  }

  const overlay: RealtimeOverlay = { updatedAtMs: receivedAtMs, trips };
  const unmatched = [...unmatchedStopIds].filter((id) => !matchedStopIds.has(id)).sort();
  if (unmatched.length > 0) overlay.unmatchedStopIds = unmatched;
  return overlay;
}

const TERMINAL_CARRYOVER_MAX_PREV_AGE_MS = 120_000;
const TERMINAL_CARRYOVER_MAX_STALE_SEC = 150;
const TERMINAL_DEPARTURE_OFFSET_SEC = 11;

/**
 * BART GTFS-RT omits terminal stops, so trips disappear as soon as they depart their penultimate
 * stop. Carry them over synthetically until terminal arrival so `/map` and arrival alarms keep
 * tracking the final hop.
 */
export function carryOverTerminalHops(
  prevOverlay: RealtimeOverlay,
  nextOverlay: RealtimeOverlay,
  staticData: BartStaticData,
  nowMs: number,
): RealtimeOverlay {
  if (
    !prevOverlay.updatedAtMs ||
    nowMs - prevOverlay.updatedAtMs > TERMINAL_CARRYOVER_MAX_PREV_AGE_MS
  ) {
    return nextOverlay;
  }

  const index = getTransitIndex(staticData);
  const clock = toServiceClock(new Date(nowMs));
  const carried: Record<string, TripUpdateOverlay> = {};

  for (const [tripId, prevTu] of Object.entries(prevOverlay.trips)) {
    if (nextOverlay.trips[tripId] || prevTu.canceled || !prevTu.stopTimeUpdates?.length) continue;
    if (prevTu.serviceDate !== undefined && prevTu.serviceDate !== clock.serviceDate) continue;

    const staticTrip = index.tripById.get(tripId);
    if (!staticTrip || staticTrip.stopTimes.length < 2) continue;

    const earliestIdx = findEarliestLiveStopIndex(staticTrip, index, prevTu.stopTimeUpdates);
    if (earliestIdx === undefined) continue;

    const lastIdx = staticTrip.stopTimes.length - 1;
    const penultIdx = lastIdx - 1;

    if (earliestIdx === penultIdx) {
      const prevPenultArr = resolveTripSchedule(staticTrip, index, prevOverlay, clock.serviceDate)
        .stops[penultIdx]?.arrivalSec;
      // Reject stale zombie flickers and drops arriving long after the penultimate stop passed.
      if (
        prevPenultArr === undefined ||
        prevPenultArr > clock.timeSec + 60 ||
        clock.timeSec - prevPenultArr > TERMINAL_CARRYOVER_MAX_STALE_SEC
      ) {
        continue;
      }

      const penultSchedDep = staticTrip.stopTimes[penultIdx]![2];
      const [termPlatIdx, termSchedArr, termSchedDep] = staticTrip.stopTimes[lastIdx]!;
      const termPlat = index.platformByIndex[termPlatIdx];
      if (!termPlat) continue;

      const schedSpan = Math.max(30, termSchedArr - penultSchedDep);
      const depSec = clock.timeSec - TERMINAL_DEPARTURE_OFFSET_SEC;
      const termArrSec = depSec + schedSpan;
      const arrDelaySec = termArrSec - termSchedArr;
      const depDelaySec = termArrSec + 15 - termSchedDep;

      carried[tripId] = {
        tripId,
        serviceDate: clock.serviceDate,
        delaySec: arrDelaySec,
        stopTimeUpdates: [
          {
            stopIndex: lastIdx,
            stopId: termPlat.stopId,
            arrivalDelaySec: arrDelaySec,
            arrivalTimeSec: termArrSec,
            departureDelaySec: depDelaySec,
            departureTimeSec: termArrSec + 15,
          },
        ],
      };
    } else if (earliestIdx === lastIdx) {
      const termArrSec = prevTu.stopTimeUpdates.find((s) => !s.skipped)?.arrivalTimeSec;
      if (termArrSec !== undefined && clock.timeSec <= termArrSec + 20) {
        carried[tripId] = prevTu;
      }
    }
  }

  return Object.keys(carried).length === 0
    ? nextOverlay
    : { ...nextOverlay, trips: { ...nextOverlay.trips, ...carried } };
}

/** Decode a GTFS-RT `ServiceAlerts` protobuf payload and resolve affected lines/stations. */
export function parseAlertsProtobuf(bytes: Uint8Array, staticData: BartStaticData): ServiceAlert[] {
  const feed = transit_realtime.FeedMessage.decode(bytes);
  const index = getTransitIndex(staticData);
  const alerts: ServiceAlert[] = [];

  for (let idx = 0; idx < feed.entity.length; idx++) {
    const entity = feed.entity[idx]!;
    const raw = entity.alert;
    if (!raw) continue;

    const lineIds = new Set<string>();
    const stationIds = new Set<string>();

    for (const ie of raw.informedEntity ?? []) {
      const routeId = ie.routeId ?? ie.trip?.routeId;
      if (routeId) {
        const route = index.routeById.get(routeId);
        if (route) lineIds.add(route.lineId);
      }
      if (ie.stopId) {
        const plat = index.platformByStopId.get(ie.stopId);
        if (plat) {
          stationIds.add(plat.stationId);
        } else if (index.stationById.has(ie.stopId)) {
          stationIds.add(ie.stopId);
        }
      }
    }

    const activePeriods: Array<{ startEpochSec?: number; endEpochSec?: number }> = [];
    for (const period of raw.activePeriod ?? []) {
      const startEpochSec = toFiniteNumber(period.start);
      const endEpochSec = toFiniteNumber(period.end);
      activePeriods.push({ startEpochSec, endEpochSec });
    }

    const cause =
      typeof raw.cause === "number" ? transit_realtime.Alert.Cause[raw.cause] : undefined;
    const effect =
      typeof raw.effect === "number" ? transit_realtime.Alert.Effect[raw.effect] : undefined;

    alerts.push({
      id: entity.id || `gtfsrt-alert-${idx}`,
      source: "gtfs-rt",
      header: extractTranslatedString(raw.headerText),
      description: extractTranslatedString(raw.descriptionText),
      cause,
      effect,
      url: extractTranslatedString(raw.url) || undefined,
      activePeriods,
      affectedLineIds: [...lineIds].sort(),
      affectedStationIds: [...stationIds].sort(),
    });
  }

  return alerts;
}

/** Parse BART legacy `etd.aspx?cmd=etd&orig=ALL&json=y` payload per station. */
export function parseLegacyEtdJson(payload: unknown): Record<string, RawEtdEstimate[]> {
  const top = asRecord(payload);
  const root = asRecord(top?.["root"]);
  if (!root) {
    throw new Error("Invalid BART ETD payload: missing root");
  }

  const byStation: Record<string, RawEtdEstimate[]> = {};
  const stations = asArray(root["station"] as unknown);

  for (const stnRaw of stations) {
    const stn = asRecord(stnRaw);
    if (!stn) continue;
    const abbr = typeof stn["abbr"] === "string" ? stn["abbr"].trim().toUpperCase() : "";
    if (!abbr) continue;

    const estimatesOut: RawEtdEstimate[] = [];
    for (const etdRaw of asArray(stn["etd"] as unknown)) {
      const etd = asRecord(etdRaw);
      if (!etd) continue;
      const destName = typeof etd["destination"] === "string" ? etd["destination"].trim() : "";
      const destAbbr =
        typeof etd["abbreviation"] === "string"
          ? etd["abbreviation"].trim().toUpperCase()
          : undefined;

      for (const estRaw of asArray(etd["estimate"] as unknown)) {
        const est = asRecord(estRaw);
        if (!est) continue;

        const minStr = String(est["minutes"] ?? "").trim();
        const isLeaving = minStr.toLowerCase() === "leaving";
        const minutes = isLeaving ? 0 : Number.parseInt(minStr, 10);
        if (!Number.isFinite(minutes) || minutes < 0) continue;

        const platformCode = String(est["platform"] ?? "").trim();
        if (!platformCode) continue;

        const colorRaw = typeof est["color"] === "string" ? est["color"].trim().toLowerCase() : "";
        const normalizedLineId = LEGACY_LINE_COLOR_ALIASES[colorRaw] ?? colorRaw;
        const hexColor = typeof est["hexcolor"] === "string" ? est["hexcolor"].trim() : undefined;
        const direction =
          typeof est["direction"] === "string" ? est["direction"].trim() : undefined;
        const lengthVal = Number.parseInt(String(est["length"] ?? ""), 10);
        const delayVal = Number.parseInt(String(est["delay"] ?? ""), 10);
        const bikeFlagStr = String(est["bikeflag"] ?? "").trim();

        estimatesOut.push({
          destinationStationId: destAbbr || undefined,
          destinationName: destName || destAbbr || "Unknown",
          minutes,
          isLeaving,
          platformCode,
          direction: direction || undefined,
          lineId: normalizedLineId || undefined,
          hexColor: hexColor || undefined,
          length: Number.isFinite(lengthVal) ? lengthVal : undefined,
          bikeFlag: bikeFlagStr === "1" ? true : bikeFlagStr === "0" ? false : undefined,
          delaySec: Number.isFinite(delayVal) ? delayVal : undefined,
        });
      }
    }
    byStation[abbr] = estimatesOut;
  }

  return byStation;
}

/** Parse BART legacy `bsa.aspx?cmd=elev&json=y` elevator advisories. */
export function parseLegacyElevatorsJson(
  payload: unknown,
  staticData: BartStaticData,
): ServiceAlert[] {
  const top = asRecord(payload);
  const root = asRecord(top?.["root"]);
  if (!root) {
    throw new Error("Invalid BART elevator payload: missing root");
  }

  const index = getTransitIndex(staticData);
  const alerts: ServiceAlert[] = [];
  const bsas = asArray(root["bsa"] as unknown);

  for (let idx = 0; idx < bsas.length; idx++) {
    const bsa = asRecord(bsas[idx]);
    if (!bsa) continue;

    const description = extractText(bsa["description"]);
    if (!description) continue;

    const stationField =
      typeof bsa["station"] === "string" ? bsa["station"].trim().toUpperCase() : "";
    const affectedStationIds = new Set<string>();
    if (stationField && index.stationById.has(stationField)) {
      // 1. Explicit `station` field (e.g. "EMBR"): skip scanning description so platform-direction
      //    names like "to Richmond/Bay Point" don't add unrelated terminal stations.
      affectedStationIds.add(stationField);
    } else {
      // 2. Canonical `cmd=elev` `<CODE>:` prefixes (e.g. "MCAR: Station - Richmond/Bay Point").
      for (const match of description.matchAll(/(?:^|[^A-Z0-9])([A-Z0-9]{4})\s*:/g)) {
        const code = match[1];
        if (code && index.stationById.has(code)) {
          affectedStationIds.add(code);
        }
      }

      // 3. Whole-word 4-char uppercase station IDs when no `<CODE>:` prefix matched.
      if (affectedStationIds.size === 0) {
        for (const stn of staticData.stations) {
          if (new RegExp(`\\b${stn.id}\\b`).test(description)) {
            affectedStationIds.add(stn.id);
          }
        }
      }

      // 4. Freeform full station-name fallback (longest-first with masking so "Hayward" doesn't
      //    double-match inside "South Hayward").
      if (affectedStationIds.size === 0) {
        let remaining = description.toLowerCase();
        const byLengthDesc = [...staticData.stations].sort((a, b) => b.name.length - a.name.length);
        for (const stn of byLengthDesc) {
          const escaped = stn.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const re = new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "g");
          if (re.test(remaining)) {
            affectedStationIds.add(stn.id);
            remaining = remaining.replace(re, "$1 ");
          }
        }
      }
    }

    // Legacy API returns benign status banners like "All elevators are in service." or
    // "No delays reported." when nothing is out; drop those when no station is named.
    if (
      affectedStationIds.size === 0 &&
      /(all elevators are in service|no delays reported|no elevator outages)/i.test(description)
    ) {
      continue;
    }

    const idRaw = typeof bsa["@id"] === "string" ? bsa["@id"].trim() : `elev-${idx}`;
    const typeRaw = typeof bsa["type"] === "string" ? bsa["type"].trim() : "ELEVATOR";
    const typeLabel = typeRaw
      ? `${typeRaw.charAt(0).toUpperCase()}${typeRaw.slice(1).toLowerCase()}`
      : "Elevator";

    alerts.push({
      id: idRaw,
      source: "elevator",
      header: `${typeLabel} advisory`,
      description,
      affectedLineIds: [],
      affectedStationIds: [...affectedStationIds].sort(),
      activePeriods: [],
    });
  }

  return alerts;
}

/** Planned advisories older than this are dropped; BART's feeds keep items for months. */
export const PLANNED_ADVISORY_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

function rssTag(item: string, name: string): string {
  const raw = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(item)?.[1] ?? "";
  return raw.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");
}

function cleanRssText(text: string): string {
  return (
    text
      // BART double-escapes some entities ("&amp;amp;nbsp;").
      .replace(/&amp;/g, "&")
      .replace(/&amp;/g, "&")
      .replace(/&nbsp;/g, " ")
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&rsquo;/g, "’")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      // bart.gov's apostrophes arrive as U+FFFD ("BART�s").
      .replace(/�/g, "’")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** BART writes `pubDate` as "11.25.26"; RFC 822 dates are accepted too, in case that's fixed. */
function parseRssDate(text: string): string | null {
  const trimmed = text.trim();
  const bart = /^(\d{2})\.(\d{2})\.(\d{2})$/.exec(trimmed);
  if (bart) return `20${bart[3]}-${bart[1]}-${bart[2]}`;
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
}

/**
 * Parses one of bart.gov's planned-advisory RSS feeds. Items repeat and linger for months, and
 * their descriptions arrive cut off and double-escaped, so this keeps the title, the bart.gov
 * link, and the posting date; drops repeats; and drops items posted over 45 days before `nowMs`.
 */
export function parsePlannedAdvisoriesRss(
  xml: string,
  kind: PlannedAdvisoryKind,
  nowMs: number,
): PlannedAdvisory[] {
  const byUrl = new Map<string, PlannedAdvisory>();
  for (const [, item = ""] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = cleanRssText(rssTag(item, "title"));
    const url = (rssTag(item, "guid") || rssTag(item, "link")).trim().replace(/\?rss$/, "");
    // The URL becomes a link in the web app, so only bart.gov pages get through.
    if (!title || !url.startsWith("https://www.bart.gov/") || byUrl.has(url)) continue;
    const publishedDate = parseRssDate(rssTag(item, "pubDate"));
    if (publishedDate && nowMs - Date.parse(publishedDate) > PLANNED_ADVISORY_MAX_AGE_MS) continue;
    byUrl.set(url, { id: url, kind, title, url, publishedDate });
  }
  return [...byUrl.values()];
}
