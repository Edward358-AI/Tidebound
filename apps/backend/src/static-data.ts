import {
  fares,
  lines,
  segmentProfiles,
  shapes,
  stations,
  timetable,
  transfers,
} from "@tidebound/bart-data";
import type { BartStaticData } from "@tidebound/bart-math";

const STATIC_DATA: BartStaticData = {
  stations,
  lines,
  timetable,
  fares,
  shapes,
  transfers,
  segmentProfiles,
};

/** Return the singleton `BartStaticData` bundle so `bart-math`'s WeakMap caches stay warm. */
export function getStaticData(): BartStaticData {
  return STATIC_DATA;
}
