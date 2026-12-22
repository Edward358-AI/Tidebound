import type { StationId } from "@tidebound/bart-data";

import type { Disruption, DisruptionAlertText } from "./disruptions";
import type { BartStaticData } from "./types";

const DELAY_WORDS =
  /\b(delays?|delayed|held|holding|single[- ]tracking|shar(?:e|ing) (?:one|a single) track|reduced service|service (?:is )?reduced)\b/;
const CLOSURE_WORDS =
  /\b(no (?:(?:train|rail|bart) |(?:[a-z0-9'/-]+ ){1,2}line )?service|no trains|closed|closure|shut down|bus bridge|(?:free )?buses (?:will )?replace trains|not stopping at|suspended|will not run|won['’]t run|not running)\b/;
const SYSTEMWIDE = /\bsystem[- ]?wide\b/;
/** Split sentences without breaking on abbreviations like "16th St. Mission". */
const SENTENCE_SPLIT = /(?<!\b(?:st|ave|blvd|mt|ft|dr))[.!?]+/;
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

const PLACE_ABBREVIATIONS: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/\bstreet\b/gi, ["St.", "St"]],
  [/\binternational\b/gi, ["Int'l", "Intl"]],
];

/** "SF Int'l Airport SFO/Millbrae" → its full text, each part, slash/abbreviation variants, and codes like "SFO". */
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
  for (const base of [...names]) {
    if (base.includes("/")) {
      names.add(base.replace(/\s*\/\s*/g, "/"));
      names.add(base.replace(/\s*\/\s*/g, " "));
    }
  }
  for (const [pattern, replacements] of PLACE_ABBREVIATIONS) {
    for (const base of [...names]) {
      for (const rep of replacements) {
        const abbreviated = base.replace(pattern, rep);
        if (abbreviated !== base) names.add(abbreviated);
      }
    }
  }
  return [...names].map((n) => n.toLowerCase()).filter(Boolean);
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
  if (disruptions.length === 0) return [];
  const names = getNames(data);
  const alertIds = new Map<Disruption, string[]>(disruptions.map((d) => [d, []]));

  for (const alert of alerts) {
    if (alert.source === "elevator") continue;
    const text = `${alert.header} ${alert.description}`.toLowerCase();
    const hasDelay = DELAY_WORDS.test(text);
    const hasClosure = CLOSURE_WORDS.test(text);
    if (!hasDelay && !hasClosure) continue;

    const sentences = text.split(SENTENCE_SPLIT);
    const systemwide = SYSTEMWIDE.test(text);
    const isSystemwideFor = (kind: Disruption["kind"]): boolean => {
      if (!systemwide) return false;
      if (!(hasDelay && hasClosure)) return true;
      const kindWords = kind === "delayed" ? DELAY_WORDS : CLOSURE_WORDS;
      return sentences.some((s) => SYSTEMWIDE.test(s) && kindWords.test(s));
    };

    const extractScope = (scopeText: string) => {
      const directionText = [...scopeText.matchAll(DIRECTION_PHRASES)]
        .map((m) => m[1] ?? m[2] ?? "")
        .join(" | ");
      // Stations the scope names, leaving out names used for a line or a direction.
      let stationText = scopeText.replace(DIRECTION_PHRASES, " ");
      for (const line of names.lines.values()) {
        for (const n of line.all) stationText = stationText.replace(phrase(`${n} line`, "g"), "$1");
      }
      const named = new Set(
        names.stations
          .filter(([, ns]) => ns.some((n) => phrase(n).test(stationText)))
          .map(([id]) => id),
      );
      return { text: scopeText, directionText, named };
    };

    let cachedFullScope: ReturnType<typeof extractScope> | null = null;
    const getFullScope = () => (cachedFullScope ??= extractScope(text));

    const getClosureScope = () => {
      const closureText = sentences.filter((s) => CLOSURE_WORDS.test(s)).join(". ");
      const scoped = extractScope(closureText);
      const hasScopedLine = [...names.lines.values()].some((l) =>
        l.all.some((n) => phrase(n).test(scoped.text)),
      );
      return hasScopedLine || scoped.named.size > 0 || isSystemwideFor("no-service")
        ? scoped
        : getFullScope();
    };

    const namesLine = (d: Disruption, scope: ReturnType<typeof extractScope>) => {
      const line = names.lines.get(d.lineId);
      if (!line) return false;
      if (!isSystemwideFor(d.kind) && !line.all.some((n) => phrase(n).test(scope.text))) {
        return false;
      }
      // If the alert gives directions for this line, the disruption's direction must be one.
      const given = line.all.filter((n) => phrase(n).test(scope.directionText));
      if (given.length === 0 || d.directionId === null) return true;
      return line.toward[d.directionId].some((n) => given.includes(n));
    };

    const matchKind = (kind: Disruption["kind"], scope: ReturnType<typeof extractScope>) => {
      const candidates = disruptions.filter((d) => d.kind === kind && namesLine(d, scope));
      if (candidates.length > 0) {
        // Prefer the stretches that include the stations the alert names.
        const narrowed = candidates.filter((d) => d.stationIds.some((s) => scope.named.has(s)));
        return narrowed.length > 0 ? narrowed : candidates;
      }
      // No line named: two of the stretch's stations are enough, or one for single-station skip-stop/closure alerts.
      const minStations = kind === "no-service" && scope.named.size === 1 ? 1 : 2;
      return disruptions.filter(
        (d) =>
          d.kind === kind && d.stationIds.filter((s) => scope.named.has(s)).length >= minStations,
      );
    };

    const chosen: Disruption[] = [
      ...(hasDelay ? matchKind("delayed", getFullScope()) : []),
      ...(hasClosure ? matchKind("no-service", getClosureScope()) : []),
    ];
    for (const d of chosen) alertIds.get(d)!.push(alert.id);
  }

  return disruptions.map((d) => ({ ...d, alertIds: alertIds.get(d)! }));
}
