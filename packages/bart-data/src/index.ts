/**
 * @tidebound/bart-data — static BART system data.
 *
 * The JSON under `generated/` is produced from BART's GTFS feed by the
 * refresh pipeline (`pnpm refresh-data`) and checked in, so consumers and
 * tests are deterministic and need no network. Regenerate when BART
 * publishes schedule changes (compare `meta.sourceFile`, BART's file name, which
 * carries the schedule period and revision; `meta.feedVersion` never changes).
 */
import faresJson from "../generated/fares.json";
import linesJson from "../generated/lines.json";
import metaJson from "../generated/meta.json";
import segmentProfilesJson from "../generated/segment-profiles.json";
import shapesJson from "../generated/shapes.json";
import stationsJson from "../generated/stations.json";
import timetableJson from "../generated/timetable.json";
import transfersJson from "../generated/transfers.json";
import type {
  FareTable,
  Line,
  Meta,
  SegmentProfiles,
  Shapes,
  Station,
  Timetable,
  TransferRule,
} from "./schemas";
import { FORMAT_VERSION } from "./schemas";

export * from "./schemas";

/** Version of the generated dataset format shipped by this package. */
export const DATA_VERSION = FORMAT_VERSION;

// JSON imports type tuples as number[], so one audited cast per file; the
// generated.test.ts suite re-validates every file against the Zod schemas.
export const stations = stationsJson as Station[];
export const lines = linesJson as Line[];
export const timetable = timetableJson as unknown as Timetable;
export const fares = faresJson as FareTable;
export const shapes = shapesJson as unknown as Shapes;
export const transfers = transfersJson as TransferRule[];
export const meta = metaJson as Meta;
export const segmentProfiles: SegmentProfiles = segmentProfilesJson as SegmentProfiles;

/** BART's official four-letter station abbreviation, e.g. "EMBR", "MCAR". */
export type StationId = Station["id"];
