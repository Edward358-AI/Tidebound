import linesJson from "../generated/lines.json";
import metaJson from "../generated/meta.json";
import stationsJson from "../generated/stations.json";
import { FORMAT_VERSION } from "./format-version";
import type { Line, Meta, Station } from "./schemas";

export type { Line, LineRoute, Meta, Platform, Station } from "./schemas";

/** Version of the generated dataset format shipped by this package. */
export const DATA_VERSION = FORMAT_VERSION;

export const stations = stationsJson as Station[];
export const lines = linesJson as Line[];
export const meta = metaJson as Meta;

/** BART's official four-letter station abbreviation, e.g. "EMBR", "MCAR". */
export type StationId = Station["id"];
