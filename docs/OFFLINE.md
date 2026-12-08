# Offline mode

**Status:** agreed with the maintainer on 2026-12-03 (`T-16`), revised on 2026-12-03 to match the
current Next.js 16 + MapLibre codebase. `T-17` through `T-23` are implemented (`c9be88c`,
`81057a2`, `71b7196`, `b035d9b`, and branch `neon`); `T-24` (live Transbay Tube check) remains in
[`TASKS.md`](../TASKS.md). [`PLAN.md`](PLAN.md) covers scope and status, and [`DESIGN.md`](DESIGN.md) covers the look. This file covers how Tidebound behaves with no
signal.

## 1. Why

Riders lose signal in the Transbay Tube and other spots with weak coverage. Those are often the
moments they most want to know when they'll arrive, or whether their stop is next. Today the app
shows "Offline" and stops updating.

With offline mode, the phone keeps computing answers from BART's schedule plus the last live
data it received, and it says plainly that they're estimates. `bart-math` already works this
way: every function takes the schedule plus a live "overlay" of per-train delays. Offline, the
phone passes the last overlay it saw.

## 2. Goals, non-goals, anti-goals

**Goals**

- Departures, the map, train details, trip planning, and stop alarms keep working with no
  signal.
- Everything shown offline is labeled as an estimate, along with how old its live data is.
- The small essentials save automatically. The large street map saves only when the rider asks.

**Non-goals**

- Coordinating Train Sync offline. The other rider's updates need the server.
- New alerts while offline.
- The native app (Phase 3).
- Alarms with the browser closed. They need the tab open, as they do today.

**Anti-goals** (failures even if everything technically works)

- Old data that looks live, such as a "Live" pill on data from before the signal dropped.
- Downloading tens of MB the rider didn't ask for.
- Anything about the rider leaving the device, or any new server storage (AGENTS.md rule 3).
- Transit logic written in the web app instead of `bart-math` (AGENTS.md rule 4).

## 3. What riders see offline

| Feature         | With no signal                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Departures      | Scheduled trains at the station, each shifted by the delay its train last had, with countdowns that keep ticking. One line above the rows reads: "No connection. Times are estimates from 4 min ago." |
| Map             | Trains keep moving from their last known spot at the schedule's pace, delay included. Street map: only if saved (§4.6). Otherwise, BART lines and stations on the plain background.                   |
| Train details   | Upcoming stops with estimated arrival times.                                                                                                                                                          |
| Trip planning   | Plans from the schedule plus the last known delays. Fares are exact, because the fare table is on the device.                                                                                         |
| Stop alarms     | Keep counting down to the estimated arrival at the rider's stop, and go off as usual.                                                                                                                 |
| Train Sync      | The rider's own instructions stay on screen, with the note: "You'll get the other rider's updates when you're back online."                                                                           |
| Alerts          | The last alerts received, marked "As of 8:42 am".                                                                                                                                                     |
| Pages and links | Every main page opens. A station page opens if the rider has visited it before.                                                                                                                       |

**Old delays fade out.** After 30 minutes with no new data, the app drops the old delays and uses
the plain schedule. A delay from an hour ago is more likely wrong than right. The 30 minutes is
measured on the device's own clock from when the data arrived, never by comparing against the
server's timestamp (see DESIGN.md §10.2).

**The freshness pill** gains two states (DESIGN.md §10.2 gets these in `T-20`):

| State                                       | Glyph                 | Text            | Tooltip                                         |
| ------------------------------------------- | --------------------- | --------------- | ----------------------------------------------- |
| No connection, delays under 30 min old      | ○ `--text-2`          | "Estimated"     | "No connection. Using delays from 4 min ago."   |
| No connection, no delays or older ones      | ○ `--text-2`          | "Schedule only" | "No connection. Times come from the timetable." |
| No connection, nothing to estimate (a sync) | ■ `--signal-critical` | "Offline"       | Unchanged                                       |

Estimated times show a "~" in front ("~4 min", "~8:42 am").

The maintainer approved the "Estimated" label. "Schedule only", the "~", and the 30-minute
cutoff are Claude's calls; change them here if they read wrong.

## 4. How it's built

### 4.1 Approaches considered

**Where offline answers come from**

- **Replay the server's last answers** from a cache. Rejected: they freeze. Countdowns stop
  and trains stop moving. They would also look fresh, because the freshness pill dates data by
  when the response arrived, so a replayed response looks new.
- **Compute them on the device** from the schedule and the last live delays. **Picked** (the
  maintainer's direction, 2026-12-03). `bart-math` is pure and already takes an overlay, so
  this mostly means running the same functions in the browser.
- **A native app with background refresh.** That's Phase 3, so it's out of scope here.

**What gets saved, and when.** The maintainer picked the mix:

- The pages, code, and schedule (about 1 MB) save automatically.
- The street map is a "Save offline map" button.

The other options were saving everything automatically (it uses storage and data without
asking) and making the rider save everything (most people won't think to before they need it).

**How the street map is stored**

- **One smaller PMTiles file, downloaded whole.** **Picked.** It takes one request and makes
  progress easy to show, and `pmtiles` reads it the same way it reads the online file.
- **Keeping tiles as the rider browses.** Rejected for two reasons:
  - The online map reads byte ranges of one 195 MB file, and the browser cache can't store
    those pieces (the Cache API refuses 206 partial responses).
  - It would only cover places the rider already looked at.

### 4.2 `bart-math`: departures from the schedule (`T-17` — landed in `c9be88c`)

Add a pure function, `deriveScheduledDepartures(data, overlay, { stationId, now, limit?,
windowSec? })`. It returns the upcoming departures at a station from the timetable:

- line, platform, and destination;
- scheduled and estimated departure time, in seconds since service-day midnight;
- the delay.

It applies the overlay the way the other functions do: a stop-level update first, otherwise the
trip-wide delay. It drops canceled trains and handles post-midnight trips. The web maps its
output to the departure board's rows.

Tests run against the checked-in dataset plus a synthetic overlay:

- an empty overlay returns the plain timetable;
- a delay shifts its trip;
- a canceled trip disappears;
- results are in time order.

### 4.3 Backend: send the raw delays (`T-18`)

Add `GET /v1/overlay`, which returns `{ overlay: RealtimeOverlay, snapshot: SnapshotMeta }` from
the snapshot store. It holds BART data only, nothing about riders.

- Document it in `apps/backend/README.md` and in PLAN.md §7.
- Measure its size on live data; it should be tens of KB gzipped.
- Pushing backend paths restarts the Northflank service and ends live syncs, so land it
  outside rush hour.

### 4.4 Service worker and manifest (`T-19`)

The service worker is a hand-written `apps/web/public/sw.js`, registered from the root layout in
production builds only. That's Claude's call: it's about a hundred lines, and Next serves
`public/` at the site root, so it needs no new dependency.

How it treats each kind of request:

- **Page loads (`navigate`) and Next.js App Router transitions (`RSC: 1`):** try the network
  first, and fall back to the saved copy after about 3 seconds, since weak signal often hangs
  instead of failing. On install it saves `/`, `/departures`, `/map`, `/plan`, `/alerts`,
  `/stations`, and `/sync`. Other pages are saved when visited. Because Next.js `<Link>`
  navigation fetches `RSC: 1` payloads against the same pathname instead of full HTML `navigate`
  requests, `sw.js` must keep HTML `navigate` cache keys separate from `RSC: 1` keys (either
  caching `RSC: 1` separately or letting it fail fast offline so Next.js falls back cleanly to the
  saved HTML page). Check that tapping an in-app link offline opens the destination page.
- **Hashed build files (`/_next/static/`), `/map/maplibre-gl-worker.mjs`, and `/map/fonts/*.ttf`:**
  use the saved copy first so the map worker and station-label fonts work with no signal.
- **Never saved:**
  - backend API calls and socket.io, because the app keeps its own copy of live data with
    its arrival time (§4.5), and a saved API response would look fresh to the freshness
    pill;
  - `.pmtiles` files, and any request for part of a file (a `206` byte range).

Each deploy installs a new worker, because a build-time env var set in
`apps/web/next.config.mjs` passes the build version in the registration URL (`/sw.js?v=…`).
When a new version activates, it deletes the caches from older builds.

The manifest (`app/manifest.ts`) has the name, the icons from `bart-ui/assets`, the dark theme
color, and `display: "standalone"`, so riders can add Tidebound to their home screen. On iPhone
that also protects what's saved: Safari clears a site's saved data after 7 days without a visit
unless the site is on the home screen.

The Privacy page gets a line saying Tidebound saves its pages and BART's schedule on the device
for offline use, and that nothing about the rider leaves the device.

### 4.5 Offline estimates in the web app (`T-20`, `T-21`)

**Keeping the last live data**

- While online, fetch `/v1/overlay` when the page loads and once a minute after that.
- Store the overlay in `localStorage` with its arrival time (device clock), the server's
  `ageMs`, and the clock offset. Store the last alerts the same way.

**The clock.** Offline "now" is the device clock plus the offset measured at the last response:
server time (`updatedAtMs + ageMs`) minus device time at arrival. Online countdowns already work
this way (`apps/web/src/lib/server-clock.ts`); offline mode persists `offsetMs` in `localStorage`
so a page reload with no signal still keeps an accurate clock and doesn't skew estimates.

**When a live request fails** (`useLiveDepartures`, `useLiveTrains`, and `useLiveTrainDetail` in
`apps/web/src/lib/live-data.tsx`):

- Compute the answer on the device with `deriveScheduledDepartures`, `deriveTrainPositions`, or
  `deriveUpcomingStops`. They take the bundled timetable plus the stored overlay, or
  `EMPTY_OVERLAY` if the stored one is missing or more than 30 minutes old.
- Poll with chained `setTimeout` calls scheduled after each attempt settles (rather than a blind
  `setInterval` aborting slow in-flight requests), retrying every 10 seconds (or recomputing every
  10 seconds locally while offline). Count a request taking more than about 5 seconds as failed,
  since weak signal often hangs, so the fallback triggers reliably.
- Switch back to live answers as soon as a request succeeds.
- The schedule has no train lengths, so estimated departure rows leave them out.

**Saving the code ahead of time.** Keep on-device estimation (`bart-math` with the timetable and
fares) behind a dedicated lazy-loaded `offline-engine.ts` module and warm it after the first page
loads, so the service worker caches it before signal drops while keeping it off the initial
critical path once `@tidebound/bart-data` subpath exports (tracked in `docs/PERFORMANCE.md`)
land.

**`T-21` covers the rest:**

- `PlanView` falls back to `planTrip` on the device.
- `StopAlarmMonitor` falls back to `deriveUpcomingStops` when the socket is down.
- Train Sync shows the note from §3.

**`T-20` updates DESIGN.md §10.2** with the new pill states and the "~".

### 4.6 The saved street map (`T-22`, `T-23`)

**The file (`T-22`)**

- Cut from `bay-area.pmtiles` with `pmtiles extract`, keeping zoom levels up to 14:
  `pmtiles extract public/map/bay-area.pmtiles public/map/bay-area-offline.pmtiles --bbox=-122.4916,37.3505,-121.7576,38.0369 --maxzoom=14`.
- The bounding box covers every BART station plus about 2 km, derived from `bart-data`'s 50
  stations (`west -122.4916, south 37.3505, east -121.7576, north 38.0369`).
- Measured archive size: **43.7 MB** (`43,736,592` bytes, 1,908 tiles across zooms 0–14) — smaller
  than the ~77 MB full-Bay zoom-14 extract.
- Upload `bay-area-offline.pmtiles` to R2 beside `bay-area.pmtiles` and set its URL as
  `NEXT_PUBLIC_MAP_OFFLINE_TILES_URL` (in Vercel and `.env.example`).

MapLibre stretches zoom-14 tiles when the rider zooms in further, so streets stay readable.

**The control (`T-23`).** It lives on `/settings` (`#settings-offline-heading`), while `/map`'s panel footer shows a compact status summary linking directly to Settings:

1. Before saving, it reads "Save offline map (… MB)" with the real size.
2. While saving, it shows progress and a Cancel button.
3. Once saved, it reads "Offline map saved", with a Remove button.

- It calls `navigator.storage.persist()` before saving.
- On iPhone Safari, when Tidebound isn't on the home screen, add: "Safari may delete it after a
  week without a visit. Add Tidebound to your Home Screen to keep it."
- The file goes in Cache Storage or the browser's private file storage (OPFS), whichever the
  builder finds works on iPhone Safari. Drawing the map must not read the whole file into
  memory.

**Background & resumable downloading (`offline-map.ts` + `sw.js`)**

- Download state lives in a module-level singleton in `apps/web/src/lib/offline-map.ts` with a
  global `<OfflineMapMonitor />` in `AppShell`, so switching off `/settings` (e.g., to `/map` or
  `/departures`) never aborts or hides progress, and a completion toast still fires when saved.
- **Tier 1 — Background Fetch (`registration.backgroundFetch`)** on Chromium / Android Chrome PWAs:
  delegates the transfer to the OS via `sw.js` (`backgroundfetchsuccess` / `fail` / `abort` /
  `click`) so the download completes even if the user locks their phone or closes the app, and
  re-attaches live progress automatically on reload.
- **Tier 2 & 3 — Resumable Service Worker / page 4 MB HTTP `Range` chunks** on Safari, Firefox,
  or environments without Background Fetch: runs in `sw.js` (`OFFLINE_MAP_START`, surviving route
  reloads) with a page-level fallback, persisting finished chunks in `offline-map-parts-v1` with
  `ETag` / `Last-Modified` validation, exponential-backoff retries, `visibilitychange` / `online`
  auto-resume after phone sleep, and clean `Paused (X%)` recovery or >24 h stale cleanup on
  cold reload.
- **Integrity & quota checks:** verifies `navigator.storage.estimate()` before starting, checks
  byte length against `content-length` / `content-range`, validates `"PMTiles"` magic bytes inside `sw.js` (Tiers 1 & 2) and both magic bytes + `PMTiles.getHeader()` in the Tier 3 page fallback before committing atomically to `offline-map-v1`.

**Drawing the map from it**

- **Tile by tile:** ask the online file first, and use the saved file when that fails. Both
  are opened as `PMTiles` instances behind one `pmtiles://` protocol handler. Two different
  files can't share byte offsets, so the fallback has to happen per tile, not per byte range.
- **With no saved map and no signal**, tile requests fail and the BART lines and stations
  still show on the plain background. Check that failed tiles don't throw errors or blank the
  map.

**Also in `T-23`:**

- The Privacy page mentions the saved map.
- DESIGN.md §11.5 gets the button's spec.

**Risk:** the R2 `r2.dev` address is rate-limited, and Cloudflare advises against using it in
production. Many riders saving a large file at once could hit that limit. A custom domain fixes
this if needed.

## 5. Checking it

- **Unit tests:**
  - `T-17`'s invariants;
  - the web's overlay aging and clock offset (small tests next to the code).
- **In a browser,** with DevTools set to Offline on a production build (`next build` then
  `next start`):
  1. Every main page opens.
  2. Departures and trains keep moving.
  3. The pill reads "Estimated". Fake an old stored time and it reads "Schedule only".
  4. Back online, it returns to "Live" within one poll.
- **Devices:** iPhone Safari and Android Chrome, both installed to the home screen and not.
  The device and ride checks are tracked in [`REAL-WORLD.md`](REAL-WORLD.md).
- **`T-24`:** the maintainer rides through the Transbay Tube with departures, the map, and a
  stop alarm open, and files what breaks.
