/**
 * True when running fixture-only preview builds (explicit NEXT_PUBLIC_SAMPLE_DATA=true or a
 * production build without NEXT_PUBLIC_API_URL configured). When false, the app talks to
 * the Tidebound backend via NEXT_PUBLIC_API_URL (defaulting to http(s)://<host>:4000 in dev).
 */
export const SAMPLE_DATA_ONLY =
  process.env.NEXT_PUBLIC_SAMPLE_DATA === "true" ||
  (process.env.NODE_ENV === "production" && !process.env.NEXT_PUBLIC_API_URL);

/** Anchor service clock: 5:38 pm (63,480s) for deterministic, realistic fixture rendering. */
export const MOCK_NOW_SEC = 17 * 3600 + 38 * 60;

export const SYNC_PREVIEW_LINKS = [
  { code: "K7P4M2", label: "In sync (nexus)" },
  { code: "S6M2T4", label: "Same train" },
  { code: "N3X8M1", label: "Meet only" },
  { code: "A4D9R3", label: "Adjusted" },
  { code: "B2K7X5", label: "Broken" },
  { code: "W8T2N9", label: "Waiting" },
  { code: "EXPIRE", label: "Expired" },
] as const;
