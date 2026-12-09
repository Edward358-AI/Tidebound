import { describe, expect, it } from "vitest";

import { sanitizeAnalyticsEvent } from "./analytics";

describe("sanitizeAnalyticsEvent", () => {
  it("redacts Train Sync room codes from analytics URLs", () => {
    const out = sanitizeAnalyticsEvent({
      type: "pageview",
      url: "https://tidebound.org/sync/K7P4M2?foo=bar",
    });

    expect(out).toEqual({
      type: "pageview",
      url: "https://tidebound.org/sync/[code]",
    });
  });

  it("strips sync query params across all routes while preserving non-sync params", () => {
    expect(
      sanitizeAnalyticsEvent({
        type: "pageview",
        url: "https://tidebound.org/map?train=123&follow=1&sync=K7P4M2",
      }),
    ).toEqual({
      type: "pageview",
      url: "https://tidebound.org/map?train=123&follow=1",
    });

    expect(
      sanitizeAnalyticsEvent({
        type: "pageview",
        url: "https://tidebound.org/map?station=EMBR&SYNC=K7P4M2",
      }),
    ).toEqual({
      type: "pageview",
      url: "https://tidebound.org/map?station=EMBR",
    });
  });

  it("leaves non-sync URLs intact", () => {
    const out = sanitizeAnalyticsEvent({
      type: "pageview",
      url: "https://tidebound.org/plan?from=EMBR&to=DBRK",
    });

    expect(out).toEqual({
      type: "pageview",
      url: "https://tidebound.org/plan?from=EMBR&to=DBRK",
    });
  });
});
