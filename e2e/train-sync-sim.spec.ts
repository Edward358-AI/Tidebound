import {
  fares,
  lines,
  shapes,
  stations,
  timetable,
  transfers,
} from "../packages/bart-data/src/index";
import {
  planSync,
  serviceClockToEpochSec,
  toServiceClock,
  type BartStaticData,
} from "../packages/bart-math/src/index";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { buildContextOptions, pickStation, preAcceptDisclaimer } from "./helpers";

const API_BASE = `http://127.0.0.1:${process.env.E2E_API_PORT ?? "4399"}`;

const STATIC_DATA: BartStaticData = {
  stations,
  lines,
  timetable,
  fares,
  shapes,
  transfers,
};

interface E2ESyncRider {
  id: string;
  label: string;
  origin: string;
  progress?: string;
  activeLegIndex?: number;
  boardedTripId?: string | null;
  departedLegTripId?: string | null;
  skippedTripId?: string | null;
  manualOverride?: boolean;
}

interface E2ESyncLeg {
  tripId: string;
  originStationId: string;
  destinationStationId: string;
  departureSec: number;
  arrivalSec: number;
}

interface E2ESyncSession {
  code: string;
  status: string;
  destination?: string;
  isLocked: boolean;
  riders: E2ESyncRider[];
  itinerary: {
    riders: Array<{
      riderId: string;
      legs: E2ESyncLeg[];
    }>;
  } | null;
}

async function simReset(request: APIRequestContext): Promise<{ nowMs: number }> {
  const res = await request.post(`${API_BASE}/__sim/reset`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as { nowMs: number };
}

async function simTick(
  request: APIRequestContext,
  body: {
    deltaMs?: number;
    nowMs?: number;
    tripDelays?: Record<string, number> | null;
    canceledTripIds?: string[] | null;
    dropOriginStopTripIds?: string[] | null;
    excludedTripIds?: string[] | null;
  },
): Promise<{ nowMs: number; snapshotVersion: number }> {
  const res = await request.post(`${API_BASE}/__sim/tick`, { data: body });
  expect(res.ok()).toBe(true);
  return (await res.json()) as { nowMs: number; snapshotVersion: number };
}

async function fetchSyncSession(request: APIRequestContext, code: string): Promise<E2ESyncSession> {
  const res = await request.get(`${API_BASE}/v1/sync/${code}`);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { session: E2ESyncSession };
  return body.session;
}

async function createAndJoinSyncRoom(
  pageA: Page,
  pageB: Page,
  opts: {
    origAQuery: string;
    origAMatch: RegExp;
    destQuery: string;
    destMatch: RegExp;
    origBQuery: string;
    origBMatch: RegExp;
  },
): Promise<string> {
  await pageA.goto("/sync");
  const startForm = pageA.locator("form").first();
  await pickStation(pageA, startForm, "Your station", opts.origAQuery, opts.origAMatch);
  await pickStation(pageA, startForm, "Where are you going", opts.destQuery, opts.destMatch);
  await startForm.getByRole("button", { name: "Start a sync" }).click();

  await pageA.waitForURL(/\/sync\/([A-Z0-9]{6})$/);
  const match = /\/sync\/([A-Z0-9]{6})$/.exec(pageA.url());
  expect(match).not.toBeNull();
  const code = match![1]!;
  await expect(pageA.getByRole("heading", { name: /Waiting for riders/i })).toBeVisible();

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
  await pickStation(pageB, joinForm, "Your station", opts.origBQuery, opts.origBMatch);
  const joinBtn = joinForm.getByRole("button", { name: "Join sync" });
  await expect(joinBtn).toBeEnabled();
  await joinBtn.click();
  await pageB.waitForURL(new RegExp(`/sync/${code}$`));

  for (const p of [pageA, pageB]) {
    await expect(p.getByText("Riders (2/4)")).toBeVisible();
    await expect(p.getByRole("heading", { name: /^(In sync|Plan updated)$/i })).toBeVisible();
  }
  return code;
}

test.describe("Train Sync Layer-2 time-travel simulator E2E", () => {
  test.beforeEach(async ({ request }) => {
    await simReset(request);
  });

  test.afterEach(async ({ request }) => {
    await simReset(request);
  });

  test("Journey 1: fast-forwarded multi-leg trip (early board -> depart -> transfer -> arrive -> COMPLETED)", async ({
    browser,
    request,
  }, testInfo) => {
    const contextOptions = buildContextOptions(testInfo);
    const contextA = await browser.newContext(contextOptions);
    const contextB = await browser.newContext(contextOptions);
    await preAcceptDisclaimer(contextA);
    await preAcceptDisclaimer(contextB);

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      const code = await createAndJoinSyncRoom(pageA, pageB, {
        origAQuery: "DUBL",
        origAMatch: /Dublin\s*\/\s*Pleasanton/i,
        destQuery: "SFIA",
        destMatch: /San Francisco International Airport/i,
        origBQuery: "RICH",
        origBMatch: /Richmond/i,
      });

      const initial = await fetchSyncSession(request, code);
      const serviceDate = toServiceClock(
        new Date((await simTick(request, { deltaMs: 0 })).nowMs),
      ).serviceDate;
      const tickToSec = (targetSec: number) =>
        simTick(request, {
          nowMs: serviceClockToEpochSec({ serviceDate, timeSec: targetSec }) * 1000,
        });

      const aliceId = initial.riders[0]!.id;
      const aliceInitialLegs = initial.itinerary!.riders.find((r) => r.riderId === aliceId)!.legs;
      expect(aliceInitialLegs.length).toBeGreaterThanOrEqual(2);

      // Step Alice into early board on Leg 0 and confirm "Checked in" -> "Transfer in" transition
      await tickToSec(aliceInitialLegs[0]!.departureSec - 120);
      await expect(pageA.getByRole("button", { name: "Boarded" })).toBeVisible();
      await pageA.getByRole("button", { name: "Boarded" }).click();
      await expect(pageA.getByText(/Checked in ·/i).first()).toBeVisible();

      // Advance past Leg 0 departure -> train departs, copy upgrades from Checked in -> Transfer in
      await tickToSec(aliceInitialLegs[0]!.departureSec + 90);
      await expect(pageA.getByText(/Transfer in/i).first()).toBeVisible();

      // Drive remaining legs for both riders to completion
      let guard = 0;
      while (guard < 20) {
        guard += 1;
        const cur = await fetchSyncSession(request, code);
        if (cur.status === "COMPLETED") break;

        let nextSec: number | null = null;
        let actorIdx = -1;
        let actionLabel: "Boarded" | "Arrived" | null = null;

        for (let i = 0; i < cur.riders.length; i++) {
          const r = cur.riders[i]!;
          const rp = cur.itinerary?.riders.find((item) => item.riderId === r.id);
          const leg = rp?.legs[r.activeLegIndex ?? 0];
          if (!leg) continue;

          if (r.progress === "BOARDED" || r.progress === "ARRIVAL_PROMPT") {
            const isFinalLeg = (r.activeLegIndex ?? 0) >= rp.legs.length - 1;
            const candidateSec = isFinalLeg ? leg.arrivalSec - 30 : leg.arrivalSec + 10;
            if (nextSec === null || candidateSec < nextSec) {
              nextSec = candidateSec;
              actorIdx = i;
              actionLabel = isFinalLeg ? "Arrived" : null;
            }
          } else if (r.progress === "WAITING" || r.progress === "BOARDING_PROMPT") {
            const candidateSec = leg.departureSec - 60;
            if (nextSec === null || candidateSec < nextSec) {
              nextSec = candidateSec;
              actorIdx = i;
              actionLabel = "Boarded";
            }
          }
        }

        if (nextSec === null || actorIdx === -1) break;
        await tickToSec(nextSec);

        const refreshed = await fetchSyncSession(request, code);
        if (refreshed.status === "COMPLETED") break;
        if (!actionLabel) continue;
        const rAfter = refreshed.riders[actorIdx]!;
        const actorPage = actorIdx === 0 ? pageA : pageB;
        if (actionLabel === "Arrived" && rAfter.progress !== "ARRIVAL_PROMPT") {
          continue;
        }
        if (
          actionLabel === "Boarded" &&
          rAfter.progress !== "WAITING" &&
          rAfter.progress !== "BOARDING_PROMPT"
        ) {
          continue;
        }

        const btn = actorPage.getByRole("button", { name: actionLabel });
        await expect(btn).toBeVisible();
        await btn.click();
        await expect
          .poll(async () => {
            const updated = await fetchSyncSession(request, code);
            return updated.riders.map((x) => `${x.progress}:${x.activeLegIndex ?? 0}`).join(",");
          })
          .not.toBe(
            refreshed.riders.map((x) => `${x.progress}:${x.activeLegIndex ?? 0}`).join(","),
          );
      }

      const finalSession = await fetchSyncSession(request, code);
      expect(finalSession.status).toBe("COMPLETED");
      await expect(pageA.getByRole("heading", { name: /Everyone arrived/i })).toBeVisible();
      await expect(pageB.getByRole("heading", { name: /Everyone arrived/i })).toBeVisible();
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("Journey 2: Catch next sticks across delay and GTFS-RT dropped stop triggers ASSUMED_MISSED grace", async ({
    browser,
    request,
  }, testInfo) => {
    const contextOptions = buildContextOptions(testInfo);
    const contextA = await browser.newContext(contextOptions);
    const contextB = await browser.newContext(contextOptions);
    await preAcceptDisclaimer(contextA);
    await preAcceptDisclaimer(contextB);

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      // Jump to late-evening 20m-headway window so dep0 > 10m away makes "Catch next" visible
      const baseNowMs = (await simReset(request)).nowMs;
      const serviceDate = toServiceClock(new Date(baseNowMs)).serviceDate;
      const eveningProbeSec = 21 * 3600 + 30 * 60;
      const eveningPlan = planSync(
        STATIC_DATA,
        { updatedAtMs: 0, trips: {} },
        {
          riders: [
            { id: "r1", origin: "MCAR", earliestDepartureSec: eveningProbeSec },
            { id: "r2", origin: "19TH", earliestDepartureSec: eveningProbeSec },
          ],
          destination: "DBRK",
          serviceDate,
          timeSec: eveningProbeSec,
        },
      );
      expect(eveningPlan).toBeTruthy();
      const targetStartSec = eveningPlan!.riders[0]!.legs[0]!.departureSec - 13 * 60;
      await simTick(request, {
        nowMs: serviceClockToEpochSec({ serviceDate, timeSec: targetStartSec }) * 1000,
      });

      const code = await createAndJoinSyncRoom(pageA, pageB, {
        origAQuery: "MCAR",
        origAMatch: /MacArthur/i,
        destQuery: "DBRK",
        destMatch: /Downtown Berkeley/i,
        origBQuery: "19TH",
        origBMatch: /19th St/i,
      });

      const initial = await fetchSyncSession(request, code);
      const skippedTripId = initial.itinerary!.riders[0]!.legs[0]!.tripId;

      const catchNextBtn = pageA.getByRole("tab", { name: "Catch next" });
      await expect(catchNextBtn).toBeVisible();
      await catchNextBtn.click();

      await expect
        .poll(async () => (await fetchSyncSession(request, code)).riders[0]?.skippedTripId ?? null)
        .toBe(skippedTripId);

      // Delay the skipped trip by +60s and confirm rider A does NOT snap back
      await simTick(request, {
        deltaMs: 15_000,
        tripDelays: { [skippedTripId]: 60 },
      });
      const afterDelay = await fetchSyncSession(request, code);
      expect(afterDelay.riders[0]!.skippedTripId).toBe(skippedTripId);
      expect(afterDelay.itinerary!.riders[0]!.legs[0]!.tripId).not.toBe(skippedTripId);

      // Board Alice, then jump past Bob's departure with origin stop dropped -> ASSUMED_MISSED grace UI
      const bobId = afterDelay.riders[1]!.id;
      const aliceLeg = afterDelay.itinerary!.riders[0]!.legs[0]!;
      const bobLeg = afterDelay.itinerary!.riders.find((r) => r.riderId === bobId)!.legs[0]!;
      await simTick(request, {
        nowMs: serviceClockToEpochSec({ serviceDate, timeSec: aliceLeg.departureSec - 120 }) * 1000,
      });
      await pageA.getByRole("button", { name: "Boarded" }).click();
      await expect(pageA.getByText(/Checked in ·/i).first()).toBeVisible();

      await simTick(request, {
        nowMs: serviceClockToEpochSec({ serviceDate, timeSec: bobLeg.departureSec + 140 }) * 1000,
        dropOriginStopTripIds: [bobLeg.tripId],
      });

      await expect(pageB.getByText(/Looks like you missed the/i)).toBeVisible();
      await expect(pageB.getByRole("button", { name: "I actually made it" })).toBeVisible();
      await expect(pageB.getByRole("button", { name: "Switch to next train" })).toBeVisible();
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("Journey 3: host destination approval + manual override revert window and 3m lock-in expiry", async ({
    browser,
    request,
  }, testInfo) => {
    const contextOptions = buildContextOptions(testInfo);
    const contextA = await browser.newContext(contextOptions);
    const contextB = await browser.newContext(contextOptions);
    await preAcceptDisclaimer(contextA);
    await preAcceptDisclaimer(contextB);

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      const code = await createAndJoinSyncRoom(pageA, pageB, {
        origAQuery: "ROCK",
        origAMatch: /Rockridge/i,
        destQuery: "EMBR",
        destMatch: /Embarcadero/i,
        origBQuery: "19TH",
        origBMatch: /19th St/i,
      });

      // Guest suggests destination change -> Host approves
      const isMobileViewport = (testInfo.project.use.viewport?.width ?? 1280) < 1024;
      if (isMobileViewport) {
        await pageB
          .getByRole("button", { name: /Room settings/i })
          .first()
          .click();
        const dlgB = pageB.getByRole("dialog", { name: "Room settings" });
        await dlgB.getByRole("button", { name: "Suggest" }).click();
        await pickStation(pageB, dlgB, "Suggested destination", "POWL", /Powell/i);
        await dlgB.getByRole("button", { name: "Send to host" }).click();
        await pageB.getByRole("button", { name: "Close room settings" }).click();
      } else {
        await pageB.getByRole("button", { name: "Suggest" }).click();
        await pickStation(pageB, pageB, "Suggested destination", "POWL", /Powell/i);
        await pageB.getByRole("button", { name: "Send to host" }).click();
      }

      await expect(pageA.getByRole("button", { name: "Approve & replan" })).toBeVisible();
      await pageA.getByRole("button", { name: "Approve & replan" }).click();
      await expect
        .poll(async () => (await fetchSyncSession(request, code)).destination)
        .toBe("POWL");

      // Rider A opens manual train override picker and selects a candidate
      await pageA.getByRole("button", { name: /Already on a different train\?/i }).click();
      const overrideDlg = pageA.getByRole("dialog", { name: /Switch train/i });
      await expect(overrideDlg).toBeVisible();
      const candidateButtons = overrideDlg.locator('[role="listitem"]');
      await expect(candidateButtons.first()).toBeVisible();
      await candidateButtons.first().click();
      await expect(overrideDlg).toBeHidden();

      // Revert button is visible inside the 3-minute undo window
      const revertBtn = pageA.getByRole("button", { name: /^Revert train \(/i });
      await expect(revertBtn).toBeVisible();

      // Fast-forward +190s past the 3-minute undo deadline -> revert button disappears
      await simTick(request, { deltaMs: 190_000 });
      await expect(revertBtn).toBeHidden({ timeout: 15_000 });
      await expect(pageA.getByRole("button", { name: /Not on this train\?/i })).toBeHidden();
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
