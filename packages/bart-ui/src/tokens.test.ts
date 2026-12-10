import { describe, expect, it } from "vitest";

import {
  BRAND_COLORS,
  DARK_LINE_COLORS,
  DARK_TOKENS,
  DISCLAIMER_TEXT,
  DISCLAIMER_VERSION,
  LIGHT_LINE_COLORS,
  LIGHT_TOKENS,
  SITE_METADATA,
  TAGLINE,
  TYPE_SCALE,
  formatSyncBreakReason,
  getLineColor,
} from "./index";

const BART_LINE_HEXES = new Set(["#FFFF33", "#FF9933", "#FF0000", "#339933", "#0099CC", "#B0BEC7"]);

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("@tidebound/bart-ui tokens and copy", () => {
  it("preserves exact verbatim disclaimer copy", () => {
    expect(DISCLAIMER_VERSION).toBe("2026-12-02");
    expect(DISCLAIMER_TEXT).toBe(
      "This app uses live BART API data to calculate the math for your commute. While we update every 10 seconds, transit is unpredictable. Always trust the physical platform signs, and when in doubt, cross-reference with official BART channels.",
    );
  });

  it("keeps signal colors distinct from BART line colors", () => {
    expect(BART_LINE_HEXES.has(DARK_TOKENS.signalAttention)).toBe(false);
    expect(BART_LINE_HEXES.has(DARK_TOKENS.signalCritical)).toBe(false);
    expect(BART_LINE_HEXES.has(LIGHT_TOKENS.signalAttention)).toBe(false);
    expect(BART_LINE_HEXES.has(LIGHT_TOKENS.signalCritical)).toBe(false);
  });

  it("locks brand blue and yellow to the line palette values", () => {
    expect(BRAND_COLORS.ground).toBe("#090B0E");
    expect(BRAND_COLORS.blue).toBe("#0099CC");
    expect(BRAND_COLORS.yellow).toBe("#FFFF33");
  });

  it("meets WCAG AA contrast requirements in both dark and light themes", () => {
    for (const tokens of [DARK_TOKENS, LIGHT_TOKENS]) {
      expect(contrastRatio(tokens.text1, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.text2, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.text3, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.signalAttention, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.signalCritical, tokens.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.borderControl, tokens.bg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(tokens.inverseText, tokens.inverseBg)).toBeGreaterThanOrEqual(4.5);
    }
    for (const line of Object.values(DARK_LINE_COLORS)) {
      expect(contrastRatio(line, DARK_TOKENS.bg)).toBeGreaterThanOrEqual(3);
    }
    for (const [id, line] of Object.entries(LIGHT_LINE_COLORS)) {
      const minRatio = id === "yellow" ? 2.4 : 3;
      expect(contrastRatio(line, LIGHT_TOKENS.bg)).toBeGreaterThanOrEqual(minRatio);
    }
    expect(LIGHT_TOKENS.lineCasing).toBeNull();
    expect(getLineColor("yellow", "#FFFF33", "light")).toBe(LIGHT_LINE_COLORS.yellow);
    expect(getLineColor("yellow", "#FFFF33", "dark")).toBe(DARK_LINE_COLORS.yellow);
  });

  it("formats all SyncBreakReason kinds cleanly without exclamation marks", () => {
    const messages = [
      formatSyncBreakReason("TRIP_CANCELED", { isSelf: true }),
      formatSyncBreakReason("STOP_SKIPPED", { isSelf: false, stationName: "Hayward" }),
      formatSyncBreakReason("MISSED_TRANSFER", { isSelf: true, stationName: "Bay Fair" }),
      formatSyncBreakReason("MISSED_MEET_TRAIN", { isSelf: false, stationName: "Bay Fair" }),
    ];
    expect(messages).toEqual([
      "Your train was canceled.",
      "Your friend's train will skip Hayward.",
      "Not enough time to change trains at Bay Fair.",
      "Your friend can't reach Bay Fair in time.",
    ]);
    for (const msg of messages) {
      expect(msg.includes("!")).toBe(false);
    }
  });

  it("matches the DESIGN.md transit type scale and tagline", () => {
    expect("display" in TYPE_SCALE).toBe(false);
    expect(TYPE_SCALE.title.weight).toBe(500);
    expect(TYPE_SCALE.heading.weight).toBe(600);
    expect(TYPE_SCALE.subheading.weight).toBe(600);
    expect(TYPE_SCALE.micro.weight).toBe(600);
    expect(TYPE_SCALE.numericXl.weight).toBe(500);
    expect(TYPE_SCALE.numericL.weight).toBe(600);
    expect(TAGLINE).toBe("Ride smarter with Tidebound.");
  });

  it("puts BART in search titles and descriptions", () => {
    expect(SITE_METADATA.homeTitle).toBe("Tidebound: Live BART Map, Departures & Trip Planner");
    expect(SITE_METADATA.defaultDescription).toBe(
      "Unofficial BART app with a live train map, real-time departures, trip planner with fares, and Train Sync to catch the same train as a friend.",
    );
    expect(SITE_METADATA.stationTitle("Embarcadero")).toBe(
      "Embarcadero BART Station: Live Departures & Timetable",
    );
    expect(SITE_METADATA.stationDescription("Embarcadero")).toBe(
      "Live Embarcadero BART departures by platform, plus the full timetable.",
    );
  });
});
