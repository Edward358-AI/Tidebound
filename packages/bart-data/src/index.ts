/**
 * @tidebound/bart-data — static BART system data.
 *
 * The JSON under `generated/` is produced from BART's GTFS feed by the
 * refresh pipeline (`pnpm refresh-data`) and checked in, so consumers and
 * tests are deterministic and need no network. Regenerate when BART
 * publishes schedule changes (compare `meta.sourceFile`, BART's file name, which
 * carries the schedule period and revision; `meta.feedVersion` never changes).
 */
export * from "./schemas";
export { DATA_VERSION, lines, meta, stations, type StationId } from "./stations";
export { fares } from "./fares";
export { timetable } from "./timetable";
export { shapes } from "./shapes";
export { transfers } from "./transfers";
export { segmentProfiles } from "./segment-profiles";
