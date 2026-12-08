import { toServiceClock } from "../packages/bart-math/src/index";
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";

import { buildContextOptions, pickStation, preAcceptDisclaimer } from "./helpers";
import { assertMobileLayoutHealthy } from "./layout-audit";

const API_BASE = `http://127.0.0.1:${process.env.E2E_API_PORT ?? "4399"}`;

function buildSyntheticOverrideModalHtml(brokenFlexShrink: boolean): string {
  const rowFlex = brokenFlexShrink ? "flex: 1 1 auto; height: 42px;" : "flex: 0 0 auto; min-height: 60px;";
  const rows = Array.from({ length: 6 }, (_, i) => {
    return `
      <button type="button" role="listitem" class="row">
        <div class="main">
          <div class="title">
            <span class="badge">YEL</span>
            <span class="dest">OAK Airport / Berryessa/North San Jose ${i + 1}</span>
          </div>
          <span class="sub">Yellow Line · Pl. 2 · +4m late · Extra long subtitle spilling</span>
        </div>
        <div class="meta">8:${10 + i} am</div>
      </button>
    `;
  }).join("");

  return `
    <!doctype html>
    <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <style>
          * { box-sizing: border-box; margin: 0; }
          body { font-family: sans-serif; background: #090b0e; color: #ededed; }
          [role="dialog"] {
            position: fixed;
            inset: 24px 12px 90px;
            display: flex;
            flex-direction: column;
            gap: 12px;
            background: #111318;
            padding: 16px;
          }
          .list {
            display: flex;
            flex-direction: column;
            gap: 8px;
            flex: 1 1 auto;
            min-height: 0;
            max-height: 240px;
            overflow-y: auto;
          }
          .row {
            width: 100%;
            ${rowFlex}
            padding: 10px 12px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            background: #1a1d23;
            color: #ededed;
            border: 1px solid #2e333b;
            font-size: 14px;
            text-align: left;
          }
          .main { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 auto; }
          .title { display: flex; align-items: center; gap: 6px; min-width: 0; }
          .badge { flex-shrink: 0; font-size: 11px; }
          .dest { font-size: 15px; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
          .sub { font-size: 13px; line-height: 22px; }
          .meta { flex-shrink: 0; }
        </style>
      </head>
      <body>
        <main>
          <div role="dialog" aria-modal="true" aria-label="Switch train">
            <button type="button" aria-label="Close train picker" style="min-height:36px;">Close</button>
            <div class="list" role="list">${rows}</div>
          </div>
        </main>
      </body>
    </html>
  `;
}

async function captureAuditError(fn: () => Promise<void>): Promise<string> {
  try {
    await fn();
    return "";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function seedMobileAppState(
  context: BrowserContext,
  opts: {
    savedStations?: string[];
    showHomeFeatures?: boolean;
    alarmServiceDate?: string;
    alarmSeed?: {
      tripId: string;
      lineId: string;
      headsign: string;
      stationId: string;
      arrivalSec: number;
      serviceDate: string;
    };
  } = {},
): Promise<void> {
  await preAcceptDisclaimer(context);
  await context.addInitScript((cfg) => {
    try {
      if (cfg.savedStations) {
        window.localStorage.setItem("tidebound.savedStations", JSON.stringify(cfg.savedStations));
      }
      if (cfg.showHomeFeatures !== undefined) {
        window.localStorage.setItem("tidebound.showHomeFeatures", cfg.showHomeFeatures ? "1" : "0");
      }
      if (cfg.alarmSeed || cfg.alarmServiceDate) {
        const now = Date.now();
        const arrivalSec = cfg.alarmSeed?.arrivalSec ?? 32000;
        window.localStorage.setItem(
          "tidebound.stopAlarms",
          JSON.stringify([
            {
              id: "e2e-alarm-1",
              tripId: cfg.alarmSeed?.tripId ?? "E2E-TRIP-1",
              lineId: cfg.alarmSeed?.lineId ?? "yellow",
              headsign: cfg.alarmSeed?.headsign ?? "OAK Airport / Berryessa/North San Jose",
              stationId: cfg.alarmSeed?.stationId ?? "EMBR",
              leadMinutes: 2,
              arrivalSec,
              delaySec: 240,
              alarmSec: arrivalSec - 120,
              serviceDate: cfg.alarmSeed?.serviceDate ?? cfg.alarmServiceDate,
              createdAtMs: now,
              state: "ARMED",
            },
          ]),
        );
      }
    } catch {
      // Ignore storage errors.
    }
  }, opts);
}

interface SeededRoomCreds {
  code: string;
  expiresAtMs: number;
  hostRiderId: string;
  hostRiderToken: string;
  guestRiderId: string;
  guestRiderToken: string;
}

async function createFourRiderRoom(request: APIRequestContext): Promise<SeededRoomCreds> {
  const createRes = await request.post(`${API_BASE}/v1/sync`, {
    data: {
      origin: "EMBR",
      destination: "DUBL",
      label: "Alexander Montgomery-West",
      priority: "meet-asap",
    },
  });
  expect(createRes.ok()).toBe(true);
  const created = (await createRes.json()) as {
    session: { code: string; expiresAtMs: number };
    riderId: string;
    riderToken: string;
  };
  const code = created.session.code;

  const guests: Array<{ origin: string; label: string }> = [
    { origin: "ROCK", label: "Bartholomew Berryessa-Rider" },
    { origin: "19TH", label: "Catherine Lake-Merritt" },
    { origin: "BAYF", label: "Dominique San-Leandro-North" },
  ];
  let guestRiderId = "";
  let guestRiderToken = "";
  for (let i = 0; i < guests.length; i++) {
    const joinRes = await request.post(`${API_BASE}/v1/sync/${code}/join`, {
      data: guests[i],
    });
    expect(joinRes.ok()).toBe(true);
    if (i === 0) {
      const firstGuest = (await joinRes.json()) as { riderId: string; riderToken: string };
      guestRiderId = firstGuest.riderId;
      guestRiderToken = firstGuest.riderToken;
    }
  }

  return {
    code,
    expiresAtMs: created.session.expiresAtMs,
    hostRiderId: created.riderId,
    hostRiderToken: created.riderToken,
    guestRiderId,
    guestRiderToken,
  };
}

async function injectSyncCredentials(
  context: BrowserContext,
  code: string,
  expiresAtMs: number,
  riderId: string,
  riderToken: string,
): Promise<void> {
  await context.addInitScript(
    ({ c, exp, id, tok }) => {
      try {
        window.localStorage.setItem("tidebound.syncRiders", JSON.stringify({ [c]: id }));
        window.localStorage.setItem("tidebound.syncTokens", JSON.stringify({ [c]: tok }));
        window.localStorage.setItem("tidebound.syncExpiry", JSON.stringify({ [c]: exp }));
        window.localStorage.setItem(
          "tidebound.activeSync",
          JSON.stringify({ code: c, expiresAtMs: exp }),
        );
      } catch {
        // Ignore storage errors.
      }
    },
    { c: code, exp: expiresAtMs, id: riderId, tok: riderToken },
  );
}

async function openRoomSettingsDialog(page: Page): Promise<void> {
  const roomSettingsBtn = page.getByRole("button", { name: /Room settings/i }).first();
  await expect(roomSettingsBtn).toBeVisible();
  await roomSettingsBtn.click();
  await expect(page.getByRole("dialog", { name: "Room settings" })).toBeVisible();
}

test.beforeEach(({ }, testInfo) => {
  test.skip((testInfo.project.use.viewport?.width ?? 1280) >= 768, "Mobile viewport only");
});

test.describe("Mobile layout audit self-test", () => {

  test("catches broken flex-shrink modal overflow and restores dialog scrollTop cleanly", async ({
    page,
  }) => {
    await page.setContent(buildSyntheticOverrideModalHtml(true));
    const brokenMsg = await captureAuditError(() =>
      assertMobileLayoutHealthy(page, "broken-override-modal", { scope: '[role="dialog"]' }),
    );
    expect(brokenMsg).toContain("[content-spill]");
    expect(brokenMsg).toContain("[child-overflows-parent]");

    await page.setContent(buildSyntheticOverrideModalHtml(false));
    await page.evaluate(() => {
      document.querySelector(".list")!.scrollTop = 18;
    });
    await assertMobileLayoutHealthy(page, "fixed-override-modal", { scope: '[role="dialog"]' });
    const restoredScroll = await page.evaluate(() => document.querySelector(".list")!.scrollTop);
    expect(restoredScroll).toBe(18);
  });

  test("catches horizontal overflow, sibling overlap, clipped/occluded controls, iOS zoom, and squished buttons", async ({
    page,
  }) => {
    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <style>
            * { box-sizing: border-box; margin: 0; }
            body { font-family: sans-serif; }
            .wide { width: 520px; height: 24px; }
            .grid { display: grid; grid-template-columns: 1fr; }
            .grid > div { grid-row: 1; grid-column: 1; height: 40px; }
            .nav { position: fixed; inset: 0 0 auto; height: 90px; z-index: 20; }
            [role="dialog"] { position: fixed; left: -10px; top: 10px; width: 420px; height: 200px; z-index: 5; }
          </style>
        </head>
        <body>
          <main>
            <div class="wide">Too wide</div>
            <div class="grid"><div>Card A</div><div>Card B</div></div>
            <input type="text" placeholder="Small font" style="font-size: 13px;" />
            <button type="button" style="height: 20px;">Tiny</button>
          </main>
          <nav class="nav">Fixed top nav</nav>
          <div role="dialog" aria-modal="true">
            <button type="button" style="position: fixed; top: 20px; left: 20px; height: 40px;">Covered</button>
          </div>
        </body>
      </html>
    `);

    const msg = await captureAuditError(() => assertMobileLayoutHealthy(page, "all-rules-broken"));
    expect(msg).toContain("[horizontal-overflow]");
    expect(msg).toContain("[sibling-overlap]");
    expect(msg).toContain("[dialog-clipped]");
    expect(msg).toContain("[control-occluded]");
    expect(msg).toContain("[ios-input-zoom]");
    expect(msg).toContain("[squished-control]");
  });
});

test.describe("Mobile layout & modal overlap audit", () => {
  test("audits DisclaimerModal and Home dashboard (/)", async ({ page }) => {
    // 1. DisclaimerModal on first visit before accepting
    await page.goto("/", { waitUntil: "load" });
    const acceptBtn = page.getByRole("button", { name: "I understand" });
    await expect(acceptBtn).toBeVisible();
    await assertMobileLayoutHealthy(page, "DisclaimerModal dialog", { scope: '[role="dialog"]' });
    await assertMobileLayoutHealthy(page, "DisclaimerModal full page");
    await acceptBtn.click();
    await expect(acceptBtn).toBeHidden();
    await assertMobileLayoutHealthy(page, "Home (/) default post-disclaimer");
  });

  test("audits Home, Departures (unsaved & saved + SavedStationsSheet), Stations, Alerts, Notifications, and Settings", async ({
    context,
    request,
  }) => {
    const trainsRes = await request.get(`${API_BASE}/v1/trains`);
    expect(trainsRes.ok()).toBe(true);
    const trainsBody = (await trainsRes.json()) as {
      trains: Array<{ tripId: string; lineId: string; headsign: string }>;
      snapshot: { updatedAtMs: number | null; ageMs: number | null };
    };
    const snapClock = toServiceClock(
      new Date((trainsBody.snapshot.updatedAtMs ?? Date.now()) + (trainsBody.snapshot.ageMs ?? 0)),
    );
    let alarmSeed:
      | {
          tripId: string;
          lineId: string;
          headsign: string;
          stationId: string;
          arrivalSec: number;
          serviceDate: string;
        }
      | undefined;
    for (const tr of trainsBody.trains.slice(0, 15)) {
      const detailRes = await request.get(`${API_BASE}/v1/trains/${encodeURIComponent(tr.tripId)}`);
      if (!detailRes.ok()) continue;
      const detail = (await detailRes.json()) as {
        train: {
          tripId: string;
          lineId: string;
          headsign: string;
          upcomingStops: Array<{ stationId: string; arrivalSec: number; skipped?: boolean }>;
        };
      };
      const stop = detail.train.upcomingStops.find(
        (s) => !s.skipped && s.arrivalSec - snapClock.timeSec >= 420,
      );
      if (stop) {
        alarmSeed = {
          tripId: detail.train.tripId,
          lineId: detail.train.lineId,
          headsign: detail.train.headsign,
          stationId: stop.stationId,
          arrivalSec: stop.arrivalSec,
          serviceDate: snapClock.serviceDate,
        };
        break;
      }
    }
    expect(alarmSeed).toBeDefined();

    await seedMobileAppState(context, {
      savedStations: ["EMBR", "ROCK", "BAYF"],
      showHomeFeatures: true,
      alarmSeed,
    });
    const page = await context.newPage();

    // Home (/) with carousel, advisory bar, and expanded What Tidebound does
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByText(/What Tidebound does/i)).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Tidebound features" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Home (/)");

    // Departures (/departures): saved state ("Unsave") + browse-unsaved SavedStationsSheet + unsaved state ("Save")
    await page.goto("/departures", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Unsave Embarcadero" })).toBeVisible();
    await expect(page.getByText(/Platform \d+/).first()).toBeVisible();
    await assertMobileLayoutHealthy(page, "Departures (/departures saved)");

    await page.getByRole("button", { name: "Switch station" }).click();
    await expect(page.getByRole("dialog", { name: "Switch station" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "SavedStationsSheet (browse-unsaved)", {
      scope: '[role="dialog"]',
    });
    await pickStation(
      page,
      page.getByRole("dialog", { name: "Switch station" }),
      "View any station",
      "LAKE",
      /Lake Merritt/i,
    );
    await expect(page.getByRole("button", { name: "Save Lake Merritt" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Departures (/departures unsaved)");

    // Stations directory (/stations) & detail (/stations/LAKE with elevator alert)
    await page.goto("/stations", { waitUntil: "domcontentloaded" });
    await page.getByLabel(/Filter stations/i).fill("Berry");
    await expect(page.getByText(/Berryessa/i).first()).toBeVisible();
    await assertMobileLayoutHealthy(page, "Stations directory (/stations)");

    await page.goto("/stations/LAKE", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: /Lake Merritt/i })).toBeVisible();
    await expect(page.getByText(/Lake Merritt elevator out of service/i).first()).toBeVisible();
    await expect(page.getByText(/Platform \d+/).first()).toBeVisible();
    await assertMobileLayoutHealthy(page, "Station detail (/stations/LAKE)");

    // Alerts (/alerts) & Notifications (/notifications)
    await page.goto("/alerts", { waitUntil: "domcontentloaded" });
    await expect(page.getByText(/Yellow line trains running/i)).toBeVisible();
    await assertMobileLayoutHealthy(page, "Alerts (/alerts)");

    await page.goto("/notifications", { waitUntil: "domcontentloaded" });
    const leadGroup = page.getByRole("tablist", { name: /^Alert lead time for /i }).first();
    await expect(leadGroup).toBeVisible();
    await assertMobileLayoutHealthy(page, "Notifications (/notifications)");
    await leadGroup.getByRole("tab", { name: "5 min" }).click();
    await expect(page.getByText(/\(5 min lead\)/i)).toBeVisible();
    await assertMobileLayoutHealthy(page, "Notifications (/notifications lead-time edited)");

    // Settings (/settings) + SavedStationsSheet edit/reorder (defaultEditMode) + view mode + Export/Import preview
    await page.goto("/settings", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Show code" }).click();
    await expect(page.getByRole("button", { name: "Hide code" })).toBeVisible();
    const exportedCode = await page.getByLabel("Encoded settings backup").inputValue();
    await page.getByLabel("Import backup code").fill(exportedCode);
    await page.getByRole("button", { name: "Preview import" }).click();
    await expect(page.getByRole("button", { name: "Apply import" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Settings (/settings export + import preview)");

    await page.getByRole("button", { name: "Manage" }).click();
    const settingsSheet = page.getByRole("dialog", { name: "Saved stations" });
    await expect(settingsSheet).toBeVisible();
    await assertMobileLayoutHealthy(page, "SavedStationsSheet (Settings edit/reorder)", {
      scope: '[role="dialog"]',
    });
    await settingsSheet.getByRole("button", { name: "Done" }).click();
    await assertMobileLayoutHealthy(page, "SavedStationsSheet (Settings view)", {
      scope: '[role="dialog"]',
    });
  });

  test("audits Trip Planner (/plan) + StationPicker BottomSheet + Live Map (/map) sheet snaps", async ({
    context,
  }) => {
    await seedMobileAppState(context, { savedStations: ["ROCK", "EMBR", "BAYF"] });
    const page = await context.newPage();

    // Plan (/plan) -> open mobile search form (Depart at date/time inputs) -> StationPicker BottomSheet search for Berryessa
    await page.goto("/plan", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Edit trip origin and destination" }).click();
    const tripDialog = page.getByRole("dialog", { name: "Trip search" });
    await expect(tripDialog).toBeVisible();
    await tripDialog.getByRole("tab", { name: "Depart at" }).click();
    await expect(tripDialog.getByLabel("Date", { exact: true })).toBeVisible();
    await expect(tripDialog.getByLabel("Time", { exact: true })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Plan (/plan mobile form + Depart at)", {
      scope: '[role="dialog"]',
    });
    await tripDialog.getByRole("tab", { name: "Leave now" }).click();
    await page.getByRole("combobox", { name: "From" }).click();
    const pickerSearch = page.getByRole("combobox", { name: /^Search From$/i });
    await expect(pickerSearch).toBeVisible();
    await pickerSearch.fill("Berryessa");
    await expect(page.getByRole("option", { name: /Berryessa/i }).first()).toBeVisible();
    await assertMobileLayoutHealthy(page, "StationPicker BottomSheet (Berryessa)", {
      scope: '[role="dialog"]',
    });
    await page.getByRole("option", { name: /Berryessa/i }).first().click();
    await pickStation(page, page, "To", "Dublin", /Dublin\s*\/\s*Pleasanton/i);
    await page.getByRole("button", { name: "Done" }).click();

    await expect(page.getByText("Other fares").first()).toBeVisible();
    await page.getByText("Other fares").first().click();
    await assertMobileLayoutHealthy(page, "Plan (/plan expanded itinerary + fares)");

    // Start trip -> /trip live view -> /sync mutual-exclusivity gate -> discard cleanly
    const startTripBtn = page.getByRole("button", { name: "Start trip" }).first();
    await expect(startTripBtn).toBeVisible();
    await startTripBtn.click();
    await expect(page).toHaveURL(/\/trip$/);
    await expect(page.getByRole("switch", { name: "Auto stop alarm" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Active trip (/trip live)");

    await page.goto("/sync", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByText(/End your active trip before starting or joining a Train Sync/i),
    ).toBeVisible();
    await assertMobileLayoutHealthy(page, "Train Sync (/sync blocked by active trip)");

    await page.goto("/trip", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "End trip" }).click();
    await page.getByRole("button", { name: "Discard trip" }).click();
    await expect(page.getByRole("heading", { name: "No active trip" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Active trip (/trip empty)");

    // Ride logbook (/plan/logbook) empty -> seeded rides + expanded Stations & lines + receipt
    await page.goto("/plan/logbook", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Ride logbook" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Ride logbook (/plan/logbook empty)");

    await page.evaluate(() => {
      const sampleRides = [
        {
          id: "solo:e2e-1",
          version: 1,
          mode: "solo",
          serviceDate: "20261206",
          startedAtMs: 1796580000000,
          completedAtMs: 1796581800000,
          originStationId: "ROCK",
          destinationStationId: "EMBR",
          legs: [
            {
              lineId: "yellow",
              routeId: "R-Y",
              tripId: "T-E2E-1",
              headsign: "SFO",
              originStationId: "ROCK",
              destinationStationId: "EMBR",
              scheduledDepartureSec: 30600,
              actualDepartureSec: 30600,
              scheduledArrivalSec: 32100,
              actualArrivalSec: 32160,
              departureDelaySec: 0,
              arrivalDelaySec: 60,
              stopCount: 5,
              intermediateStationIds: ["MCAR", "19TH", "12TH", "WOAK"],
              distanceM: 16093.44,
            },
          ],
          totalDistanceM: 16093.44,
          totalDurationSec: 1560,
          totalDelaySec: 60,
          transferCount: 0,
          fareCents: 465,
          fareCategory: "clipper",
          completionKind: "arrived",
          source: "web-manual",
        },
        {
          id: "sync:K7P4M2:20261205:r-1",
          version: 1,
          mode: "sync",
          syncRiderCount: 2,
          serviceDate: "20261205",
          startedAtMs: 1796500000000,
          completedAtMs: 1796501500000,
          originStationId: "DBRK",
          destinationStationId: "LAKE",
          legs: [
            {
              lineId: "orange",
              routeId: "R-O",
              tripId: "T-E2E-2",
              headsign: "Berryessa",
              originStationId: "DBRK",
              destinationStationId: "LAKE",
              scheduledDepartureSec: 36000,
              actualDepartureSec: 36000,
              scheduledArrivalSec: 37200,
              actualArrivalSec: 37500,
              departureDelaySec: 0,
              arrivalDelaySec: 300,
              stopCount: 5,
              intermediateStationIds: ["ASHB", "MCAR", "19TH", "12TH"],
              distanceM: 8046.72,
            },
          ],
          totalDistanceM: 8046.72,
          totalDurationSec: 1500,
          totalDelaySec: 300,
          transferCount: 0,
          fareCents: 345,
          fareCategory: "clipper",
          completionKind: "arrived",
          source: "web-manual",
        },
      ];
      window.localStorage.setItem("tidebound.rideLogbook", JSON.stringify(sampleRides));
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByText("15.0 mi")).toBeVisible();
    await assertMobileLayoutHealthy(page, "Ride logbook (/plan/logbook populated)");

    await page.getByRole("button", { name: /Stations & lines/i }).click();
    await expect(page.getByText("West Oakland")).toBeVisible();
    await assertMobileLayoutHealthy(page, "Ride logbook (/plan/logbook stations & lines expanded)");

    await page.getByRole("button", { name: /Rockridge to Embarcadero/i }).click();
    await expect(page.getByRole("link", { name: "Ride again" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Ride logbook (/plan/logbook receipt expanded)");

    await page.evaluate(() => window.localStorage.removeItem("tidebound.rideLogbook"));

    // Map (/map) peek -> half -> full -> selected train -> station quickview
    await page.goto("/map", { waitUntil: "domcontentloaded" });
    const panel = page.getByRole("complementary", { name: "Train map details" });
    await expect(panel.getByText(/\d+ trains?/i).first()).toBeVisible();
    await assertMobileLayoutHealthy(page, "Map (/map sheet peek)");

    const resizeHandle = page.getByRole("button", { name: "Resize the panel" });
    await resizeHandle.click(); // peek -> half
    await assertMobileLayoutHealthy(page, "Map (/map sheet half)");

    await resizeHandle.click(); // half -> full
    await assertMobileLayoutHealthy(page, "Map (/map sheet full)");

    await panel.getByRole("button", { name: "Show as list" }).click();
    const trainList = panel.getByRole("list", { name: "Active trains" });
    await expect(trainList).toBeVisible();
    await trainList.getByRole("listitem").first().click();
    await expect(panel.getByRole("button", { name: "Follow train" })).toBeVisible();
    await assertMobileLayoutHealthy(page, "Map (/map selected train)");

    const showAllStopsBtn = panel.getByRole("button", { name: /Show all \d+ stops/i });
    if (await showAllStopsBtn.isVisible().catch(() => false)) {
      await showAllStopsBtn.click();
      await assertMobileLayoutHealthy(page, "Map (/map selected train expanded stops)");
    }

    const enabledBellBtn = panel.locator('button[aria-label^="Set stop alarm for "]:not(:disabled)').first();
    if (await enabledBellBtn.isVisible().catch(() => false)) {
      await enabledBellBtn.click();
      const changeAlarmBtn = page.getByRole("button", { name: "Change" });
      await expect(changeAlarmBtn).toBeVisible();
      await changeAlarmBtn.click();
      const alarmDialog = page.getByRole("dialog", { name: "Change stop alarm" });
      await expect(alarmDialog).toBeVisible();
      await assertMobileLayoutHealthy(page, "Map (Change stop alarm dialog)", {
        scope: '[role="dialog"]',
      });
      await assertMobileLayoutHealthy(page, "Map (Change stop alarm full page)");
      await alarmDialog.getByRole("button", { name: "Done" }).click();
      await expect(alarmDialog).toBeHidden();
    }

    await page.goto("/map?station=EMBR", { waitUntil: "domcontentloaded" });
    await expect(panel.getByText("Embarcadero").first()).toBeVisible();
    await assertMobileLayoutHealthy(page, "Map (/map?station=EMBR quickview)");
  });

  test("audits Train Sync (/sync), 4-rider /sync/[code], Switch train, RoomSettingsModal, BufferModal, EditSelfForm, and Suggest", async ({
    browser,
    request,
  }, testInfo) => {
    const alertsMetaRes = await request.get(`${API_BASE}/v1/alerts`);
    expect(alertsMetaRes.ok()).toBe(true);
    const alertsMeta = (await alertsMetaRes.json()) as { snapshot: { updatedAtMs: number | null } };
    const alarmServiceDate = toServiceClock(
      new Date(alertsMeta.snapshot.updatedAtMs ?? Date.now()),
    ).serviceDate;

    const room = await createFourRiderRoom(request);
    const contextOptions = buildContextOptions(testInfo);

    const hostContext = await browser.newContext(contextOptions);
    await seedMobileAppState(hostContext, { alarmServiceDate });
    await injectSyncCredentials(
      hostContext,
      room.code,
      room.expiresAtMs,
      room.hostRiderId,
      room.hostRiderToken,
    );
    const hostPage = await hostContext.newPage();

    const guestContext = await browser.newContext(contextOptions);
    await seedMobileAppState(guestContext, { alarmServiceDate });
    await injectSyncCredentials(
      guestContext,
      room.code,
      room.expiresAtMs,
      room.guestRiderId,
      room.guestRiderToken,
    );
    const guestPage = await guestContext.newPage();

    try {
      // 1. /sync Start & Join mobile tabs + More options (Meeting station, Auto mode, buffer counters)
      await hostPage.goto("/sync", { waitUntil: "domcontentloaded" });
      const startForm = hostPage.locator("form").first();
      await pickStation(hostPage, startForm, "Your station", "ROCK", /Rockridge/i);
      await pickStation(hostPage, startForm, "Where are you going", "EMBR", /Embarcadero/i);
      await hostPage.getByRole("button", { name: /More options/i }).click();
      await expect(hostPage.getByRole("combobox", { name: /Meeting station/i })).toBeVisible();
      await expect(hostPage.getByRole("tablist", { name: "Auto route priority" })).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "Train Sync (/sync Start + More options)");

      await hostPage.getByRole("tab", { name: "Join" }).click();
      await expect(hostPage.getByLabel("Sync code or link")).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "Train Sync (/sync Join)");

      // 2. Active 4-rider room as Host (EMBR)
      await hostPage.goto(`/sync/${room.code}`, { waitUntil: "domcontentloaded" });
      await expect(hostPage.getByText("Riders (4/4)")).toBeVisible();
      await expect(hostPage.getByText("Group route")).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "Sync room (/sync/[code] 4-rider Host)");

      // Inline EditSelfForm inside Host rider card
      await hostPage.getByRole("button", { name: "Edit" }).first().click();
      await expect(hostPage.getByLabel("Your name")).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "Sync room (EditSelfForm inline)");
      await hostPage.getByRole("button", { name: "Cancel" }).first().click();

      // OverrideTrainModal ("Switch train") with >= 6 candidate trains & long headsigns
      const overrideTrigger = hostPage.getByRole("button", { name: /Already on a .*train\?/i });
      await expect(overrideTrigger).toBeVisible();
      await overrideTrigger.click();
      const overrideDialog = hostPage.getByRole("dialog", { name: "Switch train" });
      await expect(overrideDialog).toBeVisible();
      const candidateRows = overrideDialog.getByRole("listitem");
      await expect(candidateRows.first()).toBeVisible();
      expect(await candidateRows.count()).toBeGreaterThanOrEqual(6);
      await expect(overrideDialog.getByText(/\+\d+m late/i).first()).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "OverrideTrainModal (Switch train)", {
        scope: '[role="dialog"]',
      });
      await assertMobileLayoutHealthy(hostPage, "OverrideTrainModal full page");
      await overrideDialog.getByRole("button", { name: "Close train picker" }).click();

      // RoomSettingsModal (Host: Auto mode, Meeting station, Confirm end sync) + BufferModal
      await openRoomSettingsDialog(hostPage);
      await assertMobileLayoutHealthy(hostPage, "RoomSettingsModal (Host)", {
        scope: '[role="dialog"]',
      });
      await hostPage.getByRole("button", { name: "End sync for all" }).click();
      await expect(hostPage.getByRole("button", { name: "Confirm end sync" })).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "RoomSettingsModal (Confirm end sync inline)", {
        scope: '[role="dialog"]',
      });
      await hostPage.getByRole("button", { name: "Cancel" }).click();
      // Target Meeting buffer's "Change" button specifically (second "Change" after Destination).
      await hostPage.getByRole("dialog", { name: "Room settings" }).getByRole("button", { name: "Change" }).last().click();
      const bufferDialog = hostPage.getByRole("dialog", { name: "Meeting buffer" });
      await expect(bufferDialog).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "BufferModal", { scope: '[role="dialog"]' });
      await bufferDialog.getByRole("button", { name: "Close buffer dialog" }).click();

      // 3. Guest context: RoomSettingsModal + inline Suggest destination form
      await guestPage.goto(`/sync/${room.code}`, { waitUntil: "domcontentloaded" });
      await expect(guestPage.getByText("Riders (4/4)")).toBeVisible();
      await openRoomSettingsDialog(guestPage);
      await guestPage.getByRole("dialog", { name: "Room settings" }).getByRole("button", { name: "Suggest" }).click();
      await expect(guestPage.getByRole("button", { name: "Send to host" })).toBeVisible();
      await assertMobileLayoutHealthy(guestPage, "RoomSettingsModal (Guest Suggest inline)", {
        scope: '[role="dialog"]',
      });
      await guestPage.getByRole("button", { name: "Close room settings" }).click();

      // Active Train Sync upcoming cards on / and alert cards on /notifications (while guest is still unboarded)
      await guestPage.goto("/", { waitUntil: "domcontentloaded" });
      await expect(guestPage.getByRole("region", { name: "Nearest upcoming alert" })).toBeVisible();
      await assertMobileLayoutHealthy(guestPage, "Home (/ with active sync + stop alarm)");

      await guestPage.goto("/notifications", { waitUntil: "domcontentloaded" });
      await expect(guestPage.getByText(/Boarding alert|Transfer alert/i).first()).toBeVisible();
      await assertMobileLayoutHealthy(
        guestPage,
        "Notifications (/notifications with active sync)",
      );

      // 4. Car selector while Boarded (board deterministically via Switch train if >10m from departure)
      const boardedBtn = hostPage.getByRole("button", { name: "Boarded" }).first();
      if (await boardedBtn.isVisible().catch(() => false)) {
        await boardedBtn.click();
      } else {
        await hostPage.getByRole("button", { name: /Already on a .*train\?/i }).click();
        const picker = hostPage.getByRole("dialog", { name: "Switch train" });
        await expect(picker).toBeVisible();
        await picker.getByRole("listitem").first().click();
        await expect(picker).toBeHidden();
      }
      await expect(hostPage.getByLabel("Car:")).toBeVisible();
      await assertMobileLayoutHealthy(hostPage, "Sync room (Boarded + Car picker)");
    } finally {
      await hostContext.close();
      await guestContext.close();
      await request
        .delete(`${API_BASE}/v1/sync/${room.code}`, {
          headers: { "x-rider-token": room.hostRiderToken },
        })
        .catch(() => {});
    }
  });
});
