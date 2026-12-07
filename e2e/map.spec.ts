import { expect, test } from "@playwright/test";

import { pickStation, preAcceptDisclaimer } from "./helpers";

test.describe("Live Map", () => {
  test("loads map UI, inspects train list controls, and renders selected station departures", async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: testInfo.project.use.viewport,
      hasTouch: testInfo.project.use.hasTouch,
      isMobile: testInfo.project.use.isMobile,
      baseURL: testInfo.project.use.baseURL,
    });
    await preAcceptDisclaimer(context);
    const page = await context.newPage();

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    try {
      const isMobile = (testInfo.project.use.viewport?.width ?? 1280) < 768;
      const panel = page.getByRole("complementary", {
        name: isMobile ? "Train map details" : "Train map panel",
      });

      await page.goto("/map", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("region", { name: "Bay Area BART train map" })).toBeVisible();
      await expect(panel.getByText(/\d+ trains?/i).first()).toBeVisible();

      // Open train list via desktop or mobile controls and select an active train.
      if (isMobile) {
        await panel.getByRole("button", { name: "List" }).click();
      } else {
        await panel.getByRole("button", { name: "Show as list" }).click();
      }
      const list = panel.getByRole("list", { name: "Active trains" });
      await expect(list).toBeVisible();
      const firstTrain = list.getByRole("listitem").first();
      await expect(firstTrain).toBeVisible();
      await firstTrain.click();
      await expect(panel.getByRole("button", { name: "Follow train" })).toBeVisible();

      // Select a station via map query control and verify station departures sheet/panel details render.
      await page.goto("/map?station=EMBR", { waitUntil: "domcontentloaded" });
      await expect(panel.getByText("Embarcadero").first()).toBeVisible();
      await expect(panel.getByRole("link", { name: /Timetable & details/i })).toBeVisible();
      await expect(panel.getByText(/Platform \d+/).first()).toBeVisible();

      expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join(" | ")}`).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("keeps the MapLibre canvas mounted across client-side navigation away from /map and back", async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: testInfo.project.use.viewport,
      hasTouch: testInfo.project.use.hasTouch,
      isMobile: testInfo.project.use.isMobile,
      baseURL: testInfo.project.use.baseURL,
    });
    await preAcceptDisclaimer(context);
    const page = await context.newPage();

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    try {
      const isMobile = (testInfo.project.use.viewport?.width ?? 1280) < 768;
      const panel = page.getByRole("complementary", {
        name: isMobile ? "Train map details" : "Train map panel",
      });

      await page.goto("/map", { waitUntil: "domcontentloaded" });
      const mapRegion = page.getByRole("region", { name: "Bay Area BART train map" });
      await expect(mapRegion).toBeVisible();
      const canvas = mapRegion.locator("canvas").first();
      await expect(canvas).toBeVisible();

      // Stamp the live MapLibre canvas node and choose a line filter to verify state & DOM survive route swaps.
      await canvas.evaluate((el) => {
        (el as unknown as { __tideboundKeepAlive?: boolean }).__tideboundKeepAlive = true;
      });
      if (isMobile) {
        await panel.getByRole("button", { name: "Filter" }).click();
      }
      await panel.getByRole("button", { name: "Yellow", exact: true }).click();

      // Navigate away to /departures via client-side link.
      if (isMobile) {
        await page.getByRole("navigation", { name: "Primary mobile" }).getByRole("link", { name: "Arrivals" }).click();
      } else {
        await page.getByRole("banner").getByRole("link", { name: "Departures" }).click();
      }
      await expect(page).toHaveURL(/\/departures/);
      await expect(page.getByRole("combobox", { name: "Choose a station" })).toBeVisible();
      // Hidden keep-alive map must not leak into the accessibility tree off /map.
      await expect(page.getByRole("region", { name: "Bay Area BART train map" })).toHaveCount(0);

      // Navigate back to /map via client-side link: same canvas node and line filter remain intact.
      if (isMobile) {
        await page.getByRole("navigation", { name: "Primary mobile" }).getByRole("link", { name: "Map" }).click();
      } else {
        await page.getByRole("banner").getByRole("link", { name: "Map" }).click();
      }
      await expect(page).toHaveURL(/\/map/);
      await expect(mapRegion).toBeVisible();
      const preserved = await canvas.evaluate(
        (el) => (el as unknown as { __tideboundKeepAlive?: boolean }).__tideboundKeepAlive === true,
      );
      expect(preserved).toBe(true);
      await expect(panel.getByRole("button", { name: "Yellow", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // Deep-linking to /map?train=... from /departures via client-side click reuses the same canvas and selects the train.
      if (isMobile) {
        await page.getByRole("navigation", { name: "Primary mobile" }).getByRole("link", { name: "Arrivals" }).click();
      } else {
        await page.getByRole("banner").getByRole("link", { name: "Departures" }).click();
      }
      await expect(page).toHaveURL(/\/departures/);
      await pickStation(page, page, "Choose a station", "EMBR", /Embarcadero/i);
      const firstFollowLink = page.locator('a[href^="/map?train="]').first();
      await expect(firstFollowLink).toBeVisible();
      await firstFollowLink.click();
      await expect(page).toHaveURL(/\/map/);
      await expect(mapRegion).toBeVisible();
      const preservedAfterDeepLink = await canvas.evaluate(
        (el) => (el as unknown as { __tideboundKeepAlive?: boolean }).__tideboundKeepAlive === true,
      );
      expect(preservedAfterDeepLink).toBe(true);
      await expect(panel.getByRole("button", { name: "Following", exact: true })).toBeVisible();

      expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join(" | ")}`).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
