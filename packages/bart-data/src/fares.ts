import faresJson from "../generated/fares.json";
import type { FareTable } from "./schemas";

export type { FareCategory, FareTable } from "./schemas";

export const fares = faresJson as FareTable;
