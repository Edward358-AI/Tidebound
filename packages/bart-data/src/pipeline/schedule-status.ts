/** BART's permalink for its static GTFS; it redirects to the current dated file. */
export const GTFS_URL = "https://www.bart.gov/dev/schedules/google_transit.zip";

export interface ScheduleStatusParams {
  /** `meta.sourceFile` of the checked-in data. */
  currentFile: string;
  /** The permalink's `Location` header, absolute or relative. */
  location: string | null;
  /** `meta.calendarEndDate`, `YYYYMMDD`. */
  calendarEndDate: string;
  /** Today's Pacific date, `YYYYMMDD`. */
  today: string;
  warnDays?: number;
}

const DATED_GTFS_FILE = /^google_transit_(\d{8})-(\d{8})(?:_v\d+)?\.zip$/;

export interface ScheduleStatus {
  latestFile: string;
  changed: boolean;
  daysLeft: number;
  /** True when our schedule runs out within `warnDays` and BART has nothing newer. */
  expiring: boolean;
  /** Set when a newer dated feed hasn't started yet while our checked-in schedule is still active. */
  upcomingStartDate?: string;
}

/**
 * Compare the file BART's permalink points to with the checked-in one.
 * shortcut: a re-upload under the same file name goes unnoticed; BART bumps the `_vNN` suffix
 * for revisions, so compare hashes only if that ever stops being true.
 */
export function scheduleStatus(params: ScheduleStatusParams): ScheduleStatus {
  if (!params.location) throw new Error("BART's schedule link didn't redirect to a dated file");
  const latestFile = new URL(params.location, GTFS_URL).pathname.split("/").pop() ?? "";
  if (!/^google_transit_.+\.zip$/.test(latestFile)) {
    throw new Error(`BART's schedule link points to ${params.location}, not a GTFS zip`);
  }
  const differentFile = latestFile !== params.currentFile;
  const upcomingStartDate = DATED_GTFS_FILE.exec(latestFile)?.[1];
  // Defer future-period feeds until their start date so active service isn't wiped early.
  const deferred =
    differentFile &&
    upcomingStartDate !== undefined &&
    params.today < upcomingStartDate &&
    params.today <= params.calendarEndDate;
  const changed = differentFile && !deferred;
  const daysLeft = Math.round(
    (toUtcMs(params.calendarEndDate) - toUtcMs(params.today)) / 86_400_000,
  );
  return {
    latestFile,
    changed,
    daysLeft,
    expiring: !differentFile && daysLeft <= (params.warnDays ?? 7),
    ...(deferred ? { upcomingStartDate } : {}),
  };
}

function toUtcMs(yyyymmdd: string): number {
  return Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8));
}
