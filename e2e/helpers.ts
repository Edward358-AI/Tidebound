import {
  expect,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

export const DISCLAIMER_STORAGE_KEY = "tidebound.disclaimer";
export const DISCLAIMER_VERSION = "2026-12-02";

export function isBenignWebKitPrefetchError(err: Error): boolean {
  // WebKit emits a benign "due to access control checks" pageerror when navigation aborts
  // an in-flight Next.js RSC prefetch or cross-origin localhost API request.
  return (
    err.message.includes("due to access control checks") &&
    (err.message.includes("?_rsc=") || err.message.includes("127.0.0.1:4399/v1/"))
  );
}

export function buildContextOptions(testInfo: TestInfo): BrowserContextOptions {
  return {
    viewport: testInfo.project.use.viewport,
    hasTouch: testInfo.project.use.hasTouch,
    isMobile: testInfo.project.use.isMobile,
    userAgent: testInfo.project.use.userAgent,
    deviceScaleFactor: testInfo.project.use.deviceScaleFactor,
    baseURL: testInfo.project.use.baseURL,
  };
}

export async function preAcceptDisclaimer(context: BrowserContext): Promise<void> {
  await context.addInitScript(
    ({ key, val }) => {
      try {
        if (!window.localStorage.getItem(key)) {
          window.localStorage.setItem(key, val);
        }
      } catch {
        // Ignore restricted storage contexts.
      }
    },
    { key: DISCLAIMER_STORAGE_KEY, val: DISCLAIMER_VERSION },
  );
}

export async function dismissDisclaimerIfVisible(page: Page): Promise<void> {
  const acceptBtn = page.getByRole("button", { name: "I understand" });
  if (await acceptBtn.isVisible().catch(() => false)) {
    await acceptBtn.click();
    await expect(acceptBtn).toBeHidden();
  }
}

export async function pickStation(
  page: Page,
  scope: Page | Locator,
  pickerLabel: string,
  searchQuery: string,
  optionPattern: RegExp,
): Promise<void> {
  await scope.getByRole("combobox", { name: pickerLabel }).click();
  const searchBox = page.getByRole("combobox", {
    name: new RegExp(`^Search ${pickerLabel}$`, "i"),
  });
  await expect(searchBox).toBeVisible();
  await searchBox.fill(searchQuery);
  await page.getByRole("option", { name: optionPattern }).first().click();
}
