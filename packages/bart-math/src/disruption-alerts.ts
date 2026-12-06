import type { StationId } from "@tidebound/bart-data";

import type { Disruption, DisruptionAlertText } from "./disruptions";
import type { BartStaticData } from "./types";

const DELAY_WORDS =
  /\b(delays?|delayed|held|holding|single[- ]tracking|shar(?:e|ing) (?:one|a single) track|reduced service|service (?:is )?reduced)\b/;
const CLOSURE_WORDS =
  /\b(no (train )?service|no trains|closed|closure|shut down|bus bridge|suspended|will not run|won['’]t run|not running)\b/;
const SYSTEMWIDE = /\bsystem[- ]?wide\b/;
/** "in the SFO and Daly City directions", "toward Antioch". */
const DIRECTION_PHRASES = /\bin the (.+?) directions?\b|\btowards? (.+?)(?= due to|[.;,]|$)/g;

interface LineNames {
  /** The color name and every terminal name, lowercase. */
  all: string[];
  /** Terminal names per direction: where its trains head. */
  toward: Record<0 | 1, string[]>;
}

const namesCache = new WeakMap<
  BartStaticData,
  { lines: Map<string, LineNames>; stations: [StationId, string[]][] }
>();

/** "SF Int'l Airport SFO/Millbrae" → its full text, each part, and codes like "SFO". */
function placeNames(text: string): string[] {
  const parts = text
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  const names = new Set([text.trim(), ...parts]);
  for (const part of parts) {
    const last = part.split(" ").at(-1) ?? "";
    if (/^[A-Z]{3,}$/.test(last)) names.add(last);
  }
  return [...names].map((n) => n.toLowerCase());
}

function getNames(data: BartStaticData) {
  let cached = namesCache.get(data);
  if (cached) return cached;
  const lines = new Map<string, LineNames>();
  for (const line of data.lines) {
    if (line.kind !== "rail") continue;
    const toward: LineNames["toward"] = { 0: [], 1: [] };
    const all = new Set([line.name.toLowerCase()]);
    for (const route of line.routes) {
      const [origin, destination] = route.longName.split(" to ");
      for (const n of placeNames(origin ?? "")) all.add(n);
      for (const n of placeNames(destination ?? "")) {
        all.add(n);
        toward[route.directionId].push(n);
      }
    }
    lines.set(line.id, { all: [...all], toward });
  }
  const stations = data.stations.map((s): [StationId, string[]] => [s.id, placeNames(s.name)]);
  cached = { lines, stations };
  namesCache.set(data, cached);
  return cached;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phrase = (name: string, flags = "") =>
  new RegExp(`(^|[^a-z0-9])${escape(name)}(?=$|[^a-z0-9])`, flags);

/**
 * Attach each alert to the disruptions it describes (docs/DISRUPTIONS.md §4.6). Labels only: a
 * disruption with no matching alert still shows.
 */
export function matchDisruptionAlerts(
  data: BartStaticData,
  disruptions: readonly Disruption[],
  alerts: readonly DisruptionAlertText[],
): Disruption[] {
  const names = getNames(data);
  const alertIds = new Map<Disruption, string[]>(disruptions.map((d) => [d, []]));

  for (const alert of alerts) {
    if (alert.source === "elevator") continue;
    const text = `${alert.header} ${alert.description}`.toLowerCase();
    const hasDelay = DELAY_WORDS.test(text);
    const hasClosure = CLOSURE_WORDS.test(text);
    const fits = (d: Disruption) => (d.kind === "delayed" ? hasDelay : hasClosure);
    const systemwide = SYSTEMWIDE.test(text);
    const sentences = hasDelay && hasClosure && systemwide ? text.split(/[.!?]+/) : null;
    const isSystemwideFor = (kind: Disruption["kind"]): boolean => {
      if (!systemwide) return false;
      if (!sentences) return true;
      const kindWords = kind === "delayed" ? DELAY_WORDS : CLOSURE_WORDS;
      return sentences.some((s) => SYSTEMWIDE.test(s) && kindWords.test(s));
    };
    const directionText = [...text.matchAll(DIRECTION_PHRASES)]
      .map((m) => m[1] ?? m[2] ?? "")
      .join(" | ");

    // Stations the alert names, leaving out names used for a line or a direction.
    let stationText = text.replace(DIRECTION_PHRASES, " ");
    for (const line of names.lines.values()) {
      for (const n of line.all) stationText = stationText.replace(phrase(`${n} line`, "g"), "$1");
    }
    const named = new Set(
      names.stations
        .filter(([, ns]) => ns.some((n) => phrase(n).test(stationText)))
        .map(([id]) => id),
    );

    const namesLine = (d: Disruption) => {
      const line = names.lines.get(d.lineId);
      if (!line) return false;
      if (!isSystemwideFor(d.kind) && !line.all.some((n) => phrase(n).test(text))) return false;
      // If the alert gives directions for this line, the disruption's direction must be one.
      const given = line.all.filter((n) => phrase(n).test(directionText));
      if (given.length === 0 || d.directionId === null) return true;
      return line.toward[d.directionId].some((n) => given.includes(n));
    };

    const candidates = disruptions.filter((d) => fits(d) && namesLine(d));
    let chosen: Disruption[];
    if (candidates.length > 0) {
      // Prefer the stretches that include the stations the alert names.
      const narrowed = candidates.filter((d) => d.stationIds.some((s) => named.has(s)));
      chosen = narrowed.length > 0 ? narrowed : candidates;
    } else {
      // No line named: two of the stretch's stations are enough.
      chosen = disruptions.filter(
        (d) => fits(d) && d.stationIds.filter((s) => named.has(s)).length >= 2,
      );
    }
    for (const d of chosen) alertIds.get(d)!.push(alert.id);
  }

  return disruptions.map((d) => ({ ...d, alertIds: alertIds.get(d)! }));
}
