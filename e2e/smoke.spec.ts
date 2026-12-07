import { expect, test, type ConsoleMessage } from "@playwright/test";

import { dismissDisclaimerIfVisible, isBenignWebKitPrefetchError } from "./helpers";

const ROUTES: ReadonlyArray<{
  path: string;
  landmarkText: RegExp;
}> = [
  { path: "/", landmarkText: /Tidebound live BART dashboard/i },
  { path: "/map", landmarkText: /trains?( running)?/i },
  { path: "/departures", landmarkText: /Departures/i },
  { path: "/plan", landmarkText: /Plan a trip/i },
  { path: "/alerts", landmarkText: /Alerts/i },
  { path: "/sync", landmarkText: /Train Sync/i },
  { path: "/settings", landmarkText: /Settings/i },
];

function isExpectedMissingResourceError(msg: ConsoleMessage): boolean {
  const url = msg.location().url ?? "";
  return (
    url.includes(".pmtiles") ||
    url.includes("/_vercel/insights/script.js") ||
    msg.text().includes("bay-area.pmtiles")
  );
}

test.describe("Smoke suite", () => {
  test("renders main content cleanly across core routes without errors", async ({ page }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    page.on("pageerror", (err) => {
      if (isBenignWebKitPrefetchError(err)) return;
      pageErrors.push(err.message);
    });
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      if (isExpectedMissingResourceError(msg)) return;
      consoleErrors.push(`${msg.text()} (${msg.location().url || "unknown"})`);
    });

    for (const route of ROUTES) {
      const mapWorkerResponse =
        route.path === "/map"
          ? page
              .waitForResponse((res) => res.url().includes("maplibre-gl-worker.mjs"), {
                timeout: 5_000,
              })
              .catch(() => null)
          : null;
      await page.goto(route.path, {
        waitUntil: route.path === "/map" ? "load" : "domcontentloaded",
      });
      await dismissDisclaimerIfVisible(page);

      const main = page.locator("main");
      await expect(main).toBeVisible();
      await expect(main).toContainText(route.landmarkText);
      if (route.path === "/map") {
        await expect(page.locator("canvas.maplibregl-canvas").first()).toBeVisible();
        if (mapWorkerResponse) await mapWorkerResponse;
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      }
    }

    expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join(" | ")}`).toEqual([]);
    expect(consoleErrors, `Unexpected console.errors: ${consoleErrors.join(" | ")}`).toEqual([]);
  });
});
