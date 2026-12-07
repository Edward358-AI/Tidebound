import { expect, test } from "@playwright/test";

import { buildContextOptions, pickStation, preAcceptDisclaimer } from "./helpers";

test.describe("Train Sync realtime collaboration", () => {
  test("creates room, joins by code, receives itinerary, and syncs live updates across contexts", async ({
    browser,
  }, testInfo) => {
    const contextOptions = buildContextOptions(testInfo);

    const contextA = await browser.newContext(contextOptions);
    const contextB = await browser.newContext(contextOptions);
    await preAcceptDisclaimer(contextA);
    await preAcceptDisclaimer(contextB);

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      // 1. Host creates room: ROCK -> EMBR
      await pageA.goto("/sync");
      const startForm = pageA.locator("form").first();
      await pickStation(pageA, startForm, "Your station", "ROCK", /Rockridge/i);
      await pickStation(pageA, startForm, "Where are you going", "EMBR", /Embarcadero/i);
      await startForm.getByRole("button", { name: "Start a sync" }).click();

      await pageA.waitForURL(/\/sync\/([A-Z0-9]{6})$/);
      const match = /\/sync\/([A-Z0-9]{6})$/.exec(pageA.url());
      expect(match).not.toBeNull();
      const code = match![1]!;
      await expect(pageA.getByRole("heading", { name: /Waiting for riders/i })).toBeVisible();

      // 2. Rider 2 joins by 6-char code from 19TH
      await pageB.goto("/sync", { waitUntil: "load" });
      const joinTab = pageB.getByRole("tab", { name: "Join" });
      const joinForm = pageB.locator("form").nth(1);
      if (await joinTab.isVisible()) {
        await expect(async () => {
          await joinTab.click();
          await expect(joinTab).toHaveAttribute("aria-selected", "true", { timeout: 1000 });
          await expect(joinForm.getByLabel("Sync code or link")).toBeVisible({ timeout: 1000 });
        }).toPass({ timeout: 10_000 });
      }
      await joinForm.getByLabel("Sync code or link").fill(code);
      await pickStation(pageB, joinForm, "Your station", "19TH", /19th St/i);
      const joinBtn = joinForm.getByRole("button", { name: "Join sync" });
      await expect(joinBtn).toBeEnabled();
      await joinBtn.click();

      await pageB.waitForURL(new RegExp(`/sync/${code}$`));

      // 3. Both contexts receive the synced itinerary via live socket.io without refresh
      for (const p of [pageA, pageB]) {
        await expect(p.getByText("Riders (2/4)")).toBeVisible();
        await expect(p.getByRole("heading", { name: /^(In sync|Plan updated)$/i })).toBeVisible();
        await expect(p.getByText("Group route")).toBeVisible();
      }

      // 4. Live state mutation from Host -> Rider 2 without manual refresh
      // Host toggles Auto mode from "Meet ASAP" to "Fastest"
      const isMobileViewport = (testInfo.project.use.viewport?.width ?? 1280) < 1024;
      if (isMobileViewport) {
        await pageA
          .getByRole("button", { name: /Room settings/i })
          .first()
          .click();
        await pageA
          .getByRole("dialog", { name: "Room settings" })
          .getByRole("tab", { name: "Fastest" })
          .click();
        await pageA.getByRole("button", { name: "Close room settings" }).click();

        await pageB
          .getByRole("button", { name: /Room settings/i })
          .first()
          .click();
        await expect(
          pageB.getByRole("dialog", { name: "Room settings" }).getByText("Fastest arrival"),
        ).toBeVisible();
        await pageB.getByRole("button", { name: "Close room settings" }).click();
      } else {
        await pageA
          .getByRole("tablist", { name: "Auto route priority" })
          .getByRole("tab", { name: "Fastest" })
          .click();
        await expect(pageB.getByText("Fastest arrival")).toBeVisible();
      }

      // 5. Wall-clock-independent bidirectional mutation from Rider 2 -> Host via socket.io
      await pageB.getByRole("button", { name: "Edit" }).click();
      await pageB.getByLabel("Your name").fill("Sam");
      await pageB.getByRole("button", { name: "Save" }).click();
      await expect(pageA.getByRole("list", { name: "Riders" }).getByText("Sam")).toBeVisible();
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
