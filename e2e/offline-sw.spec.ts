import { expect, test } from "@playwright/test";

import { pickStation, preAcceptDisclaimer } from "./helpers";

test.describe("Offline Service Worker", () => {
  test("serves cached /departures and estimated departures when offline", async ({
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

    const isMobile = (testInfo.project.use.viewport?.width ?? 1280) < 768;

    try {
      await page.goto("/departures");
      await expect(page.getByRole("combobox", { name: "Choose a station" })).toBeVisible();

      // Save Embarcadero so /departures persists a station board across reload.
      await pickStation(page, page, "Choose a station", "EMBR", /Embarcadero/i);
      await page.getByRole("button", { name: "Save Embarcadero" }).click();
      await expect(page.getByRole("button", { name: "Unsave Embarcadero" })).toBeVisible();
      const visibleBoard = isMobile
        ? page.getByRole("button", { name: /^Embarcadero/i })
        : page.getByRole("region", { name: "Selected station board" });
      await expect(visibleBoard).toContainText("Embarcadero");
      await expect(page.getByText(/Platform \d+/).first()).toBeVisible();

      // Wait for SW registration, then ensure an active SW controller intercepts warmTimer's lazy offline-engine chunk.
      await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
      });
      await page.reload({ waitUntil: "domcontentloaded" });

      await expect
        .poll(
          async () =>
            page.evaluate(async () => {
              if (!navigator.serviceWorker.controller) return false;
              const overlay = window.localStorage.getItem("tidebound.offlineOverlay");
              if (!overlay) return false;
              const cacheKeys = await caches.keys();
              const appCacheKey = cacheKeys.find((k) => k.startsWith("tidebound-"));
              if (!appCacheKey) return false;
              const cache = await caches.open(appCacheKey);
              const reqs = await cache.keys();
              const urls = reqs.map((r) => new URL(r.url).pathname);
              if (!urls.includes("/departures")) return false;
              // Wait for warmTimer (1.5s) to load & cache the lazy offline-engine chunk.
              for (const req of reqs) {
                if (!new URL(req.url).pathname.endsWith(".js")) continue;
                const res = await cache.match(req);
                if (!res) continue;
                const text = await res.text();
                if (text.includes("offline-trip-")) return true;
              }
              return false;
            }),
          { timeout: 15_000 },
        )
        .toBe(true);

      // Go offline and reload /departures.
      await context.setOffline(true);
      await page.reload({ waitUntil: "domcontentloaded" });

      expect(page.url()).toContain("/departures");
      await expect(visibleBoard).toContainText("Embarcadero");
      await expect(page.getByText(/No connection\./i)).toBeVisible();
      await expect(page.getByText(/Platform \d+/).first()).toBeVisible();
    } finally {
      await context.setOffline(false).catch(() => {});
      await context.close();
    }
  });
});
