/**
 * Canonical UI copy, glossary, error strings, and verbatim disclaimer text
 * (docs/PLAN.md §3, docs/DESIGN.md §1, §9, §10.8–§11).
 */

export const DISCLAIMER_VERSION = "2026-12-02";

export const DISCLAIMER_TITLE = "Before you ride";

/** Exact verbatim copy required on first launch of web and mobile. Never paraphrase. */
export const DISCLAIMER_TEXT =
  "This app uses live BART API data to calculate the math for your commute. While we update every 10 seconds, transit is unpredictable. Always trust the physical platform signs, and when in doubt, cross-reference with official BART channels.";

export const DISCLAIMER_ACCEPT_LABEL = "I understand";

export const UNOFFICIAL_NOTICE =
  "Tidebound is an unofficial app, not affiliated with or endorsed by BART.";

export const DATA_ATTRIBUTION = "Schedules and live data from BART's public feeds.";

export const OSM_ATTRIBUTION = "© OpenStreetMap contributors";

export const APPROXIMATE_POSITION_TITLE = "Approximate position";

export const APPROXIMATE_POSITION_EXPLANATION =
  "BART doesn't publish train locations. Tidebound estimates them from schedules and live predictions.";

export const STOP_ALARM_LIMIT_COPY = "Keep this tab open. Phones may pause it in the background.";

export interface HomePromiseTab {
  id: "arrivals" | "tracking" | "alarms" | "sync";
  tabLabel: string;
  title: string;
  bullets: readonly [string, string, string];
  linkLabel: string;
  href: string;
  isExample: boolean;
}

export const HOME_COPY = {
  headline: "Track BART trains and sync rides.",
  lead: "Unofficial BART web app.",
  subcopy:
    "Live arrival predictions, individual train tracking, delay-proof stop alarms, and multi-station train syncing.",
  primaryAction: { label: "Plan a trip", href: "/plan" },
  secondaryAction: { label: "Start a sync", href: "/sync" },
  promises: [
    {
      id: "arrivals",
      tabLabel: "Arrivals",
      title: "Live arrival math",
      bullets: [
        "Countdowns from BART's live predictions, every 10 seconds",
        "Matched to the exact train",
        "Platform and car count included",
      ],
      linkLabel: "See departures",
      href: "/departures",
      isExample: false,
    },
    {
      id: "tracking",
      tabLabel: "Tracking",
      title: "Individual train tracking",
      bullets: [
        "Follow any active train on the network",
        "Live progress between stations from predictions",
        "Platform and next-stop countdown",
      ],
      linkLabel: "Open the map",
      href: "/map",
      isExample: false,
    },
    {
      id: "alarms",
      tabLabel: "Alarms",
      title: "Delay-proof stop alarms",
      bullets: [
        "Tied to your exact train, not a fixed timer",
        "Shifts automatically when delays happen",
        "Alerts you 1, 2, or 5 minutes before your stop",
      ],
      linkLabel: "Open the map",
      href: "/map",
      isExample: true,
    },
    {
      id: "sync",
      tabLabel: "Sync",
      title: "Multi-station train syncing",
      bullets: [
        "Riders from different stations, one train",
        "Finds the same train or best meeting station",
        "Updates calmly if delays shift the plan",
      ],
      linkLabel: "Start a sync",
      href: "/sync",
      isExample: true,
    },
  ] satisfies readonly HomePromiseTab[],
} as const;

export const SYNC_GLOSSARY = {
  itineraryPlan: "trip",
  itinerarySync: "plan",
  nexus: "meeting station",
  padding: "buffer",
  session: "sync",
  stale: "live data delayed",
} as const;

export type SyncBreakReasonKind =
  | "TRIP_CANCELED"
  | "TRIP_UNCONFIRMED_LIVE"
  | "STOP_SKIPPED"
  | "MISSED_TRANSFER"
  | "MISSED_MEET_TRAIN";

export function formatSyncBreakReason(
  kind: SyncBreakReasonKind,
  opts: { isSelf: boolean; stationName?: string; friendLabel?: string },
): string {
  const trainSubject = opts.isSelf
    ? "Your train"
    : opts.friendLabel
      ? `${opts.friendLabel}'s train`
      : "Your friend's train";
  const riderSubject = opts.isSelf ? "You" : opts.friendLabel ? opts.friendLabel : "Your friend";
  const station = opts.stationName ?? "this station";

  switch (kind) {
    case "TRIP_CANCELED":
      return `${trainSubject} was canceled.`;
    case "TRIP_UNCONFIRMED_LIVE":
      return `${trainSubject} isn't reporting live arrivals.`;
    case "STOP_SKIPPED":
      return `${trainSubject} will skip ${station}.`;
    case "MISSED_TRANSFER":
      return `Not enough time to change trains at ${station}.`;
    case "MISSED_MEET_TRAIN":
      return `${riderSubject} can't reach ${station} in time.`;
  }
}

export const ERROR_COPY = {
  offlineWithAge: (ageLabel: string) => `Can't reach Tidebound. Showing trains from ${ageLabel}.`,
  invalidOrExpiredSyncCode: "That code doesn't exist or has expired.",
  sameStations: "Pick two different stations.",
  noTripsFound: "No trains found in the next 4 hours. Try a different time.",
  notFound: "This page doesn't exist.",
} as const;

export const EMPTY_COPY = {
  noSavedStations: "No saved stations yet. Search for one to pin it here.",
  savedLocalNote: "Saved stations stay on this device.",
  noDeparturesAtPlatform: "No trains scheduled from this platform right now.",
  noAlerts: "No alerts right now.",
  noElevatorOutages: "No outages reported.",
} as const;

export const STORAGE_KEYS = {
  theme: "tidebound.theme",
  disclaimer: "tidebound.disclaimer",
  savedStations: "tidebound.savedStations",
  recentStations: "tidebound.recentStations",
  dismissedAlerts: "tidebound.dismissedAlerts",
  fareCategory: "tidebound.fareCategory",
  syncRiders: "tidebound.syncRiders",
  syncTokens: "tidebound.syncTokens",
  syncProgressQueue: "tidebound.syncProgressQueue",
  activeSync: "tidebound.activeSync",
  activeTrip: "tidebound.activeTrip",
  rideLogbook: "tidebound.rideLogbook",
  dismissedSyncReceipts: "tidebound.dismissedSyncReceipts",
  stopAlarms: "tidebound.stopAlarms",
  heroPlayed: "tidebound.heroPlayed",
  showHomeFeatures: "tidebound.showHomeFeatures",
  offlineOverlay: "tidebound.offlineOverlay",
  offlineAlerts: "tidebound.offlineAlerts",
  serverClockOffset: "tidebound.serverClockOffset",
  notificationPrefs: "tidebound.notificationPrefs",
  defaultAlarmLeadMin: "tidebound.defaultAlarmLeadMin",
  pageState: "tidebound.pageState",
} as const;

export const TAGLINE = "Ride smarter with Tidebound.";

export const SITE_METADATA = {
  defaultTitle: "Tidebound",
  // Search titles/descriptions name BART: nobody searches "Tidebound" yet.
  homeTitle: "Tidebound: Live BART Map, Departures & Trip Planner",
  defaultDescription:
    "Unofficial BART app with a live train map, real-time departures, trip planner with fares, and Train Sync to catch the same train as a friend.",
  syncTitle: "Join my Tidebound sync",
  syncDescription: (spacedCode: string) =>
    `Code ${spacedCode}. Pick your station and Tidebound puts everyone on the same train.`,
  stationTitle: (stationName: string) => `${stationName} BART Station: Live Departures & Timetable`,
  stationDescription: (stationName: string) =>
    `Live ${stationName} BART departures by platform, plus the full timetable.`,
  planTitle: (originName: string, destinationName: string) => `${originName} to ${destinationName}`,
  planDescription: "Trip times and fares on BART.",
} as const;
