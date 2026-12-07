import timetableJson from "../generated/timetable.json";
import type { Timetable } from "./schemas";

export type { ServiceCalendar, Timetable, Trip, TripStopTime } from "./schemas";

export const timetable = timetableJson as unknown as Timetable;
