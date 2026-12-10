# Tidebound — Project Plan

**Last updated:** 2026-12-08 · **Canonical:** this file is the source of truth for scope, architecture,
status, and decisions. The maintainer's published plan page renders the same content from
[`docs/plan.html`](plan.html); keep the two in sync. The original 2026-08-10 plan is preserved
in git history.

Tidebound is an unofficial BART (Bay Area Rapid Transit) utility app: trip planning, fares,
timetables, live departures, a live train map, service alerts, and the flagship **Train Sync**.
Train Sync coordinates two riders from different origins so they end up on the same train, or
meet at a transfer station, and re-plans live as delays happen.

---

## 1. Status

| Workstream                                  | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Commit / date                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Phase 0: monorepo scaffold                  | ✅ done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `dec7651` · 2026-08-10             |
| Node 24 toolchain                           | ✅ done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `0aff20b` · 2026-08-27             |
| Phase 1a: GTFS data pipeline (`bart-data`)  | ✅ done (BART's `_v04` file, service through `2027-01-10`; `segment-profiles.json` + Pass A/B `calibrate-profiles` `T-56`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `97a3bb6` / `98fa576` · 2026-12-05 |
| Phase 1b: transit logic (`bart-math`)       | ✅ done (`deriveUpcomingStops`, `deriveDisruptions` + missing-corridor-flow closures / `matchDisruptionAlerts` `T-29`, `deriveHeldTrains` `T-32`, `deriveLineHealth` `T-39`, `diagnoseSyncAvailability`, `lockedTrip`, `sync-progress` `T-50`–`T-53`, `active-trip` & `ride-log` (`docs/ACTIVE-TRIP.md`), `kinematics.ts` ATO/curvature tracking + ETD pin + padding compensation `T-40`/`T-56`, `unscheduled.ts` `ADDED` trip synthesis, departure gap/last-train cues `T-34`, timed transfer margins & `TransferRisk` `T-35`, and `avoidTransferStations` elevator filtering `T-38`)                                                | `neon` · 2026-12-08                |
| Phase 1c: backend engine (`apps/backend`)   | ✅ done (live BART feeds verified; `upcomingStops`, `DisruptionWatcher`, stuck-`"Leaving"` held-train detection, `etdPinnedStations`/`observedDepartures`, Web Push arrival + `T-10m` boarding alarms + `STATE_DIR` persistence, Train Sync v2 4-rider Host/check-in engine, `T-43` gzip/CORS/snapshot caching + weak `ETag`/`304`, `T-54`/`T-55` idle auto-pause, 0-observer skip/lazy catch-up & tiered TTL cleanup, `T-39` `lineHealth` on `/v1/alerts`, and `T-34`/`T-35`/`T-38` departure cues, transfer margins & `avoidElevatorOutages` routing)                                                                               | 2026-12-08                         |
| Phase 2: web portal (`apps/web`)            | ✅ live (`apps/backend` REST + `socket.io`, stop alarms, forward dead-reckoning + wake snap/fade & micro-location `T-40`, T-09–T-15 visual fixes, shared-track offsets, map disruptions `T-29`, `Held (+Nm)` `T-32`, offline mode `T-17`–`T-23`, `T-43` `httpAgeMs` cache clock compensation, `T-54`/`T-55` `Sync paused` + expiry copy, Train Sync v2 Slices A–D, `T-39` Line Health strip on `/alerts`, `T-42` linear schematic strip on `/map`, `T-34`/`T-35`/`T-38` trailing gaps, last-train/transfer-risk cues & elevator-aware planning, and Guided Active Trip `/trip` + `/map` pin + on-device Ride Logbook `/plan/logbook`) | 2026-12-08                         |
| Web deploy                                  | ✅ live at https://tidebound.org with live BART data (Vercel; map tiles on Cloudflare R2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 2026-12-03                         |
| Backend deploy                              | ✅ live on Northflank's free Sandbox, one always-on instance (settings in `apps/backend/README.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `a55974b` · 2026-12-03             |
| Design spec ([`docs/DESIGN.md`](DESIGN.md)) | ✅ settled (`2026-12-02`); `/` dashboard + footer slogan + typography draft (`2026-12-03`) pending build                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2026-12-03                         |
| Brand kit / logo (`packages/bart-ui`)       | ✅ scaffolded (`tokens.css`, `tokens.ts`, `copy.ts`, optimized SVGs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 2026-12-02                         |
| Sync-flow UX                                | ✅ settled in `docs/DESIGN.md` §11.2 (auto-plan on join confirmed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 2026-12-02                         |

CI is green on every commit. No work happened between 2026-09-22 and 2026-11-19, so the
September/October timeline below was missed and has been revised.

### Next actions, in order

1. **Legal copy final read**: the Privacy / Terms pages were checked against the live-wired code on
   2026-12-03; the maintainer gives them a final read before public launch.
2. **Offline mode** (`T-17`–`T-23` built; `T-24` Transbay Tube check remaining): see [`docs/OFFLINE.md`](OFFLINE.md).
3. **Schedule refresh** (automated by `T-28`): the daily `Refresh schedule` job lands
   BART's next file on its own. The current dataset expires `2027-01-10`; from 7 days before
   that, the job fails (and GitHub emails the maintainer) until BART posts a newer file.

## 2. Timeline (revised 2026-11-19)

| Window                        | Goal                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------- |
| Late Nov – mid Dec 2026       | Phase 1b: `bart-math` complete with tests                                       |
| Mid Dec 2026 – early Jan 2027 | Phase 1c backend + Phase 2 web portal (winter break is the main build window)   |
| **By 2027-01-10**             | Web app deployed, on refreshed GTFS data (the current dataset expires that day) |
| Spring 2027                   | Phase 3 mobile app                                                              |
| Later                         | Phase 4 optimization                                                            |

"Done" for the web milestone means a deployed web app with every base function (timetables,
trip planner, fares, live departures, map, alerts) plus manual Train Sync working end to end.

_History:_ the first target, set 2026-08-27, was the web app deployed by the end of September
with a freeze around 2026-10-15. It was missed because no work happened that autumn.

## 3. Product scope

- **Feature parity with the official BART app, except parking payments:** timetables, trip
  planner, fare calculator, live departures, service advisories, elevator/escalator status,
  station details, and a system map.
- **Live train tracking:** where a train is right now, when it arrives, and following a specific
  train (see §6.3–6.4).
- **Train Sync** (flagship): two riders, two origins, one train or one meeting point,
  re-planned live as delays happen. On the web it uses manual input (each rider enters their
  station). On mobile it becomes automatic (geofencing, boarding detection, push).
- **Delay-proof stop alarms:** an alarm tied to a specific train that moves when the train
  runs late. On the web it works while the tab is open. The background version is mobile.
- **Ride logging ("Start a ride", mobile-only):** Strava-style BART trip recording kept
  strictly on the device (no accounts, no server uploads). Near a station, the app can suggest
  starting a ride automatically; during the ride, it snaps progress to GTFS track shapes (rather
  than noisy underground GPS breadcrumbs) and surfaces live next-stop ETA, delay, and alarm status
  as an **iOS Live Activity** and **Android Live Update / ongoing notification**; afterward it
  saves a ride receipt and station-completion logbook locally. Shipping this requires updating
  Privacy and Terms for on-device GPS ride tracking.
- **Web vs. mobile:** browsers can't do background GPS, boarding detection, ride logging, lock-screen
  Live Activities / push notifications, or offline dead reckoning, so those are mobile-only by
  design. The web app is a complete product in its own right, not a cut-down one.
- **Required disclaimer** (exact copy, shown on first launch of web and mobile before use,
  stored once as a constant):

  > "This app uses live BART API data to calculate the math for your commute. While we update
  > every 10 seconds, transit is unpredictable. Always trust the physical platform signs, and
  > when in doubt, cross-reference with official BART channels."

### Branding and legal

- **BART's logo, trademarks, and copyrighted system-map graphic are never used in any form.**
  The map is our own design, drawn from GTFS shapes. The app presents as unofficial: "not
  affiliated with or endorsed by BART" in the footer and store listings.
- **Privacy policy and Terms of Service are required before public launch** (exit criterion
  for Phase 2).
- **The server holds zero personal data.** There are no accounts. Saved home/work stations,
  favorites, and preferences live only on the device (localStorage on web, AsyncStorage on
  mobile). Sync sessions are anonymous share codes that expire.

## 4. Architecture

```
/ (Tidebound)                  Turborepo + pnpm workspaces, TypeScript strict, Node 26
├── .github/workflows/ci.yml       pnpm install → turbo lint typecheck test build
├── docs/                          PLAN.md (this file), plan.html, DESIGN.md, OFFLINE.md, design/, archive/
├── apps/
│   ├── backend/                   Express + socket.io; single process, no external services
│   ├── web/                       Phase 2 (Next.js App Router web portal)
│   └── mobile/                    Phase 3 (Expo), not yet created
└── packages/
    ├── bart-config/               shared tsconfig, ESLint flat config, Prettier
    ├── bart-data/                 GTFS refresh pipeline + checked-in generated dataset   ✅
    ├── bart-math/                 pure transit logic (Phase 1b)                           ✅
    └── bart-ui/                   brand tokens, copy, disclaimer, optimized logo assets   ✅
```

**Principles**

1. **All transit logic lives in `bart-math` as pure, deterministic functions:**
   `(staticData, realtimeSnapshot, params) → result`. Backend, web, and mobile share one
   implementation, and tests run on fixtures with no network. Mobile later reuses
   `bart-math` and `bart-data` unchanged.
2. **The backend has zero infrastructure:** one Node process with an in-process poller. Its
   only state is the realtime snapshot (in memory), anonymous sync sessions (in memory, with
   time-to-live), and append-only log files. There is no Redis, no Postgres, and no Docker.
   Storage sits behind small interfaces (`SnapshotStore`, `SessionStore`), so Redis can be
   dropped in if scale ever requires more than one instance.
3. **BART's scale makes "advanced" things cheap.** About 50 stations, 40–60 active trains,
   and 6,644 trips across all service calendars mean that re-deriving every train position, re-checking
   every transfer, and re-planning every sync session every 10 seconds are small loops.
   Prefer simple exhaustive computation over clever caching.
4. **Clients never call BART directly.** The server polls once every 10 seconds no matter how
   many users there are.

## 5. Data sources and the `bart-data` dataset

### Sources

- **GTFS static:** `https://www.bart.gov/dev/schedules/google_transit.zip`. This is the source
  of truth for stations, platforms, timetable, fares, shapes, and transfers. It's ingested by
  `pnpm refresh-data`. The permalink redirects to a dated file such as
  `google_transit_20260810-20270108_v04.zip` (service period, then revision), which
  `meta.sourceFile` records. The zip's own `feed_version` stays `72` across revisions.
  A daily GitHub job (`.github/workflows/refresh-schedule.yml`, 2:30 AM Pacific) asks the
  permalink where it points. When the file name changes, it runs `pnpm refresh-data` and
  `pnpm check` and lands the result on `main`. BART writes planned shutdowns, bus bridges,
  and reduced-service days into these files, so the app follows them without code changes.
- **GTFS-RT:** `https://api.bart.gov/gtfsrt/tripupdate.aspx` (TripUpdates) and `.../alerts.aspx`
  (service alerts). Both are protobuf; decode with `gtfs-realtime-bindings`. **BART publishes no
  VehiclePositions feed**, so train positions are derived (§6.3). Verify the feed inventory
  when Phase 1c starts.
- **Legacy API:** `https://api.bart.gov/api/`, with `&json=y` for JSON. It provides `etd.aspx`
  (live departures per station, with platform numbers), `sched.aspx?cmd=fare` (fares, used for
  manual spot checks only), and the elevator advisories (`bsa.aspx`, `cmd=elev`; verify in
  Phase 1c). It needs `BART_API_KEY` from the gitignored `.env`; the public demo key in
  `.env.example` works for development.
- **Planned advisories:** bart.gov's RSS feeds for planned service, elevator, and escalator
  work (`https://www.bart.gov/rss/news/planned-*-advisories.xml`). The feeds give titles,
  links, and posting dates only, so the alerts page lists them as links to bart.gov.
- **Polling etiquette:** TripUpdates and ETD every 10 seconds, alerts every 60 seconds.
  Planned advisories every 15 minutes.
  Use jittered exponential backoff on failure. Always serve the last good snapshot along with
  its age rather than an error.

### Dataset facts (feed v72, generated 2026-12-03, `_v04`)

- **50 stations**, keyed by BART's four-letter abbreviation (e.g. `EMBR`, `MCAR`).
- **Stops are platform-level:** 109 platforms, each with a GTFS `stop_id` (e.g. `A10-1`) and a
  rider-facing `platform_code`. The platform mapping comes straight from GTFS, so no
  hand-curated file is needed. Live ETD platform numbers still override it during
  single-tracking and maintenance.
- **132 station entrance coordinates** are included (useful for mobile geofencing later).
- **8 lines:** six rail lines (Yellow `#FFFF33`, Orange `#FF9933`, Green `#339933`, Red
  `#FF0000`, Blue `#0099CC`, and the Grey OAK airport connector `#B0BEC7`, which has no
  realtime) plus two bus-bridge routes currently in the feed. Colors and text colors come
  from GTFS `route_color` and are the app's line palette.
- **Timetable:** 14 service calendars and 6,644 trips (81,020 stop times). Times are seconds
  since midnight of the service day, and can exceed 86,400 for post-midnight trips. Service
  calendars run 2026-08-10 → **2027-01-10**. `feed_info`'s published end date is stale;
  the calendars are authoritative.
- **Fares:** a complete 50×50 origin–destination matrix in **integer cents**, with prices for
  each rider category straight from the feed (`clipper` base, `youth`, `senior`, `start`).
  There is no hand-coded discount math, and the feed has no paper-ticket surcharge.
- **Shapes** (track geometry with distance markers) and **40 platform-level transfer rules**.
- Format details are in [`packages/bart-data/README.md`](../packages/bart-data/README.md).

## 6. Phase 1b — `bart-math`

These are all pure functions, unit-tested against the checked-in dataset plus synthetic delay
overlays. **Never hard-code stations or transfer points;** derive them from data. Implemented in
`packages/bart-math/src/` across `types.ts`, `time.ts`, `index-data.ts`, `fares.ts`,
`planner.ts`, `positions.ts`, `departures.ts`, `resolve.ts`, and `sync.ts`. Full module/API reference is in
[`packages/bart-math/README.md`](../packages/bart-math/README.md).

1. **Fares:** `calculateFare(fares, orig, dest, category)`, a lookup in `fares.od` → `fares.fares`
   (plus `calculateAllFares` and `formatCents`). A manual spot-check script (not run in CI) can
   compare samples against `sched.aspx?cmd=fare`.
2. **Trip planner:** `planTrip(data, overlay, params)` — timetable routing with transfers, in
   `departAt` and `arriveBy` modes. Transfer stations (MacArthur, 19th St, Bay Fair, Balboa Park,
   Coliseum…) come from the data. It always plans on **timetable + realtime delay overlay**,
   never the raw schedule. Transfers use the platform-level rules in `transfers.json`.
3. **Train positions (stateless tracking):** `deriveTrainPositions(data, overlay, now)` and
   `deriveTrainPosition(data, overlay, tripId, now)`. Positions are never stored; they're
   recomputed from (timetable + overlay + clock). The full active set is derived on every
   snapshot. Implemented with [`docs/TRAIN-TRACKING.md`](TRAIN-TRACKING.md) Layers 1–2 (`T-40` / `T-56`):
   precomputed curvature/ATO `d(t)` speed profiles (`kinematics.ts`), modeled intermediate dwells
   (`30 s` / `36 s`, overridden by calibrated `originDwellSec`), 3-phase ETD `"Leaving"` +
   GTFS-RT `stopTimeUpdate[0]` berth pins, first-clear `observedDepartures`, same-track `>= 220 m`
   non-overtaking clamps, `formatTrainMicroLocation`, and bounded timetable-padding compensation
   from `segment-profiles.json` mapped along GTFS track shapes (with a 500 m linear fallback for
   bus bridges and out-of-shape legs). All positions carry `approximate: true`.
   A trip's `trip_id` is the train's identity for riders.
   `deriveScheduledDepartures(data, overlay, { stationId, now, lineIds? })` lists a station's
   upcoming departures from the timetable with delays applied. It fills the OAK connector's
   board, which BART's ETD countdowns leave empty, and backs offline mode.
4. **Arrival resolution:** `resolveDeparture(data, overlay, params)` and
   `resolveDepartures(data, overlay, params)`. Matches each live ETD estimate (destination,
   minutes, platform; no trip id) to the TripUpdate or scheduled trip it belongs to using 1-to-1
   Hungarian matching. It's what turns "the train in 15 min on platform 1" into a specific train.
   The main test target is **bunching**: two same-line trains a few minutes apart at rush hour.
5. **Train Sync:**
   `planSync(data, overlay, { riders: [{ id, origin }…], destination?, nexusHint?, serviceDate, timeSec, padding })`
   → `SyncItinerary | null`.
   - Candidates are every reachable transfer nexus **plus the same-train case** (rider B
     boards the train rider A is already on).
   - For each candidate, work backwards from the nexus to find departures from each rider's
     origin that arrive inside the padding window. Score by total wait plus arrival spread.
   - Output per-rider instructions: depart time, line and train identity, transfer steps,
     and meeting point.
   - `replanSync(data, newOverlay, itinerary)` → `SYNC_OK | ADJUSTED | BROKEN(newItinerary)`.
     It **re-checks every leg's transfer margin**, not just the meet time. Use
     **hysteresis** so the plan doesn't flap: keep the current itinerary unless it becomes
     infeasible or a rival beats it by a real margin (about 3 minutes or more).
   - Required test scenarios: same train; meeting at a transfer station; a delay causing
     `ADJUSTED`; a missed connection causing `BROKEN` and a replan; oscillating delays that
     must not cause flapping. The motivating real case: an Orange (Richmond) train scheduled
     1 minute ahead of a Blue (Daly City) train at Bay Fair arrived 5–6 minutes behind it.

### Schedule realism

The static timetable is a skeleton, not the truth. Near-term truth is BART's GTFS-RT per-stop
predictions, which also match the platform signs. A trip's last known delay carries forward
through its remaining stops. Beyond the realtime horizon, trips follow the static schedule.
**BART's predictions are the primary source.** Learned corrections (`T-56` offline-compiled
`segment-profiles.json` for median run times, dwell times, curve speeds, and timetable-padding
compensation in [`docs/TRAIN-TRACKING.md`](TRAIN-TRACKING.md), plus Phase 4 transfer-reliability
scores such as "this 3-minute Bay Fair transfer fails X% of weekday evenings") build on logged data
without runtime DBs or PII.

## 7. Phase 1c — `apps/backend`

Express + TypeScript + socket.io, with Zod validation on every input. Full API & wire protocol
reference is in [`apps/backend/README.md`](../apps/backend/README.md).

- **Cleanup first:** done on 2026-11-19. `docker-compose.yml`, `DATABASE_URL`, and `REDIS_URL`
  were removed. Don't add Drizzle, Postgres, or `ioredis`.
- **Poller** (runs in-process): fetches TripUpdates and ETD every 10 seconds and alerts every
  60 seconds, normalizes them, and writes a versioned snapshot with `updatedAt` to
  `SnapshotStore` (in memory).
- **Raw logging from day one:** every raw response (TripUpdates, ETD, alerts) is appended to
  log files before any processing. The logs are for spotting patterns later and for building
  Phase 4's learned corrections.
- **Alerts annotate; TripUpdates actuate.** Alerts are mapped to specific lines and stations via
  `informed_entity`, shown prominently, and any trip plan touching an affected line gets a
  warning. Automatic rerouting only ever uses TripUpdates; free-text advisories are never
  parsed into routing.
- **REST (`/v1`):** `GET /stations`, `GET /fare?orig&dest&category`,
  `GET /departures/:station`, `POST /trip`, `GET /trains`, `GET /trains/:tripId`,
  `GET /alerts`, and `GET /overlay`. Every realtime response includes the snapshot's age.
- **Sync sessions** (`SessionStore` in memory, 6-character share code, tiered TTL: 35 min while solo `WAITING`, up to 4 hours once a 2nd rider joins, 25 min post-`COMPLETED`; evicts oldest solo `WAITING`/`COMPLETED` rooms before returning `503` at the `1,000`-room cap): `POST /sync`, `POST /sync/:code/join`, `GET /sync/:code`, `POST /sync/:code/plan`.
- **Realtime:** one socket.io room per sync code. Observed rooms (`> 0` connected sockets or `> 0` Web Push watchers) re-run `replanSync` on snapshot updates / 10s ticks and auto-pause (`PAUSED`) after 2 consecutive unconfirmed auto-misses with `0` boarded riders (1-tap `Resume sync` via `POST /sync/:code/plan`); unobserved rooms skip background replans and catch up lazily on `sync:subscribe` or `GET /sync/:code`. Clients can also subscribe to follow a single train (`tripId`).
- **Web Push (`/v1/push/*`):** `WebPushService` stores VAPID-subscribed browser/PWA endpoints (`4h` max TTL, capped at `15` per sync room) for stop-alarm delay/fire/cancel alerts and Train Sync updates.
- **Routine-restart persistence (`STATE_DIR`):** when `STATE_DIR` (e.g., `/data` on Northflank) is mounted, `sessions.json` and `push-state.json` survive routine server restarts without adding a database. If `STATE_DIR` is unset, active sync sessions and push registrations stay purely in memory.

## 8. Phase 2 — `apps/web`

Next.js App Router, consuming `bart-math`, `bart-data`, and `bart-ui`.

- **Features:**
  - Trip planner and fare calculator.
  - Timetables.
  - Live departures.
  - Live train map: MapLibre with GTFS shapes in our own style, over a **self-hosted street
    map** (a Bay Area OpenStreetMap extract in one PMTiles file, so no third-party tile
    service sees visitors).
  - Stop alarms (in-tab plus optional Web Push background alerts for installed PWAs via `/settings`).
  - Offline mode (implemented, [`docs/OFFLINE.md`](OFFLINE.md)). With no signal, departures, the
    map, trip planning, and stop alarms keep working as labeled estimates from the schedule
    and the last live delays. Riders can save the street map for offline use.
  - Alerts banner, line badges, station pages, and a `/stations` list to browse them (A–Z,
    or in order along each line).
  - Train Sync in manual mode: create or join by code, plan automatically when the second
    rider joins, live socket.io updates.
  - A first-visit disclaimer modal (flag in localStorage).
  - Saved stations stored locally, which riders can reorder and remove (with undo).
  - Link previews (Open Graph cards) for shared links. A sync preview shows only the code,
    never riders' names or stations.
- **Design direction** (set by the maintainer). The full spec, covering tokens, motion,
  components, page layouts, and copy, is [`docs/DESIGN.md`](DESIGN.md):
  - **References:** vercel.com, tailscale.com, x.company (the three added or reaffirmed
    2026-12-02), replit.com, and a BART system-map tote bag (black canvas, thin route lines,
    tiny white labels).
  - **Look:** dark by default (true-black background, off-white text), with a light theme the
    rider can switch to with a one-click toggle. Monochrome base, color used sparingly. Crisp
    1px hairline borders, generous whitespace, zero ambient gradients. Radii follow a hierarchy
    with a 6px base: 6px controls, 12px cards, 20px large containers, and pill buttons.
  - **Motion:** one orchestrated opening on the home dashboard (the network card draws itself),
    plus motion that shows what changed in live data. Reduced motion is respected.
  - **Logo:** locked 2026-12-02 (SVG masters in [`docs/design/`](design/)). Its blue and
    yellow are the exact Blue and Yellow line colors, so they appear only inside the mark.
  - **Home `/` & slogan:** opens straight into a quick-look dashboard (home-only advisory bar on
    desktop & mobile, line-status strip, compact trip/sync bar, swipeable saved-station
    departure carousel with random-station fallback, live network card) above a collapsible
    `"What Tidebound does"` feature showcase. Tagline/footer slogan & link-preview copy: `"Ride smarter with Tidebound."`
  - **Type:** Manrope (`--font-sans`) + JetBrains Mono (`--font-mono`) via `next/font/google`
    (self-hosted at build). Tabular figures (`tabular-nums`) for every time, countdown, platform,
    headway, fare, and share code; crisp 500–600 weights for station and line signage.
  - **Color:** line colors from `bart-data` are the _only_ accent color, and each always means
    its own line. Sync states (`SYNC_OK` / `ADJUSTED` / `BROKEN`) get their **own separate**
    color set, so a "broken" red is never confused with the Red Line.
  - **Motif:** thin route strokes and station dots used as structure, diagrammatic rather than
    decorative.
  - **Banned:** gradients, glassmorphism, grids of icon cards.
- **Brand kit** (`bart-ui`): logo system (wordmark plus app icon in dark, light, and
  single-color versions, clearly distinct from BART's roundel), type roles, color tokens,
  motif, and a terse signage-style writing voice ("Board in 4 min"). `bart-ui` holds only
  platform-neutral tokens, copy, and assets so the Expo app can reuse them.
- **Sync-flow UX:** settled in `docs/DESIGN.md` §11.2. It covers creating or joining by code
  or link, a waiting state, auto-plan when the second rider joins, a status banner, a merge
  diagram, and silent handling of small `ADJUSTED` shifts.
- **Deploy (live since 2026-12-03):**
  - **Web app:** Vercel (`apps/web/README.md`), live at https://tidebound.org (with a sample-data preview mode whenever `NEXT_PUBLIC_API_URL` is unset).
  - **Map tiles:** the PMTiles bay-area extract on Cloudflare R2 served via `map.tidebound.org` (range requests, no bandwidth fees).
  - **Backend:** live on Northflank's free Sandbox (`apps/backend/README.md`), one always-on Node process with optional `/data` (`STATE_DIR`) persistent volume. Vercel can't run the poller or `socket.io`.
  - The map credits OpenStreetMap, as its license (ODbL) requires. Both the privacy policy and
    Terms of Service must exist before public launch (drafted 2026-12-02).
- Playwright smoke tests.

## 9. Phase 3 — mobile (Expo) and Phase 4

- **Phase 3:** needs an EAS dev build, because background location and native lock-screen
  widgets don't work in Expo Go.
  The UI follows the streamlined `< 768px` mobile specification in `docs/DESIGN.md` §10–§11
  (shared with mobile web: `48px` route header + borderless freshness dot, `56px` bottom tabs with
  alerts attention dot, slide-up `BottomSheet` controls, edge-to-edge hairline lists without nested
  card frames, and a `peek`-first live map). Under the hood, it's a background-task state machine
  that moves through these steps: circular geofences (250 m, including an automatic suggestion to
  start a ride when near a station) → boarding detection (ETD departure plus GPS velocity and
  bearing along the track) → active ride & automated sync with push notifications → lock-screen
  progress via an **iOS Live Activity** (ActivityKit / Dynamic Island) and **Android Live Update /
  ongoing notification** → a locally scheduled alert about 90 seconds before arrival (so it still
  fires when Android's Doze mode is active) → "Tube Mode" (offline dead reckoning from cached ETAs
  plus clock and accelerometer). Completed rides snap to GTFS shapes and save locally as receipts
  and a personal station/line logbook (computed via pure helpers in `bart-math`; requires
  updating Privacy and Terms before mobile launch). When on-device GPS permission is granted, the
  mobile app's home dashboard (`Live departures` card) also automatically defaults to the nearest
  station (computed strictly on-device against `bart-data`; the web app stays location-free),
  paired with on-device walk-time pacing ("Can I catch this?": `Relax` / `Keep going` / `Hurry` /
  `Missed` using local GPS/step pace) and home-screen / Apple Watch departure widgets (with line
  filtering for starred stations). It
  shows the first-launch disclaimer before any permission prompt. Testing requires riding BART in
  person.
- **Phase 3 free iOS distribution & companion push relay (`iloader` + `push.tidebound.org`):**
  while Android release `.apk`s ship directly with full background GPS and push, free-signed iOS
  `.ipa` builds sideloaded standalone via `iloader` / SideStore (7-day Wi-Fi refresh, max 3 apps
  per Apple ID; not inside LiveContainer, which breaks Live Activities and restricts background
  location) still retain background GPS, geofences, boarding detection, Ride Logging, local ~90s
  stop alarms, Tube Mode, and local Live Activities—only Apple's remote APNs entitlement
  (`aps-environment`) and Universal Links stay locked behind the $99/year Apple Developer account.
  To get remote lock-screen alerts on sideloaded iPhones for $0, Phase 3 pairs the native `.ipa`
  with an iPhone-Safari-only **Home Screen companion web app** on a dedicated subdomain (e.g.,
  `push.tidebound.org`, served from `apps/web` with its own manifest and refusing non-iPhone-Safari
  browsers): the native app generates an anonymous pairing code, the user adds `push.tidebound.org`
  to their Home Screen and grants Web Push permission, and the companion registers
  `{ pairingCode, pushSubscription }` with `apps/backend`'s existing VAPID Web Push service. The
  native app links that same `pairingCode` on sync rooms so `apps/backend` delivers remote lock-screen
  alerts through Safari Web Push (requiring immediate `showNotification()` on every push; tapping the
  notification opens the alert with a user-tap `tidebound://` button back into the native app).
- **Phase 4 & Layer 3 tracking (`T-57`, [`docs/TRAIN-TRACKING.md`](TRAIN-TRACKING.md)):** tune the
  boarding-detection heuristics and geofence radii from field data; profile battery use; refine
  geofences with point-in-polygon checks at tricky stations; add the learned-data layer from raw
  logs (`T-56`); and add optional **Layer 3 crowdsourced live GPS assist** in the native mobile
  app once active rider volume exists: explicit opt-in only while `Boarded`, **on-device** track
  snapping sending solely `(tripId, trackDistM, speedMps, accuracyM)` (zero raw `lat`/`lng`, zero
  device/account IDs), ephemeral 60 s in-memory backend consensus + anti-spoofing plausibility
  gate (`> 38 m/s` / jump rejection), Privacy & Terms updates, and seamless fallback to Layers 1+2
  underground or when no opt-in riders are aboard. **No accounts.**

## 10. Verification

1. `pnpm check` (lint, typecheck, test, build) and `pnpm test:e2e` (Chromium & WebKit across Desktop/Mobile/Narrow, including time-traveled Train Sync journeys in `e2e/train-sync-sim.spec.ts`) are green locally and in CI.
2. `bart-math` suites cover: fares against known published fares; planner fixtures (same line,
   and cross-line with a transfer); positions; `resolveDeparture` bunching; and the sync
   scenarios listed in §6.
3. Layer 0 (`apps/backend/src/sync-sim/scenarios.test.ts` over recorded fixtures + single-pass 50-station synthesizer) and Layer 1 (`apps/web/src/lib/sync-sim-ui.test.ts` over `sync-view-model.ts`) enforce backend and UI Train Sync invariants offline in seconds inside `pnpm check`.
4. The backend starts with **no external services**. `curl` `/v1/stations`, `/v1/fare`,
   `/v1/departures/EMBR`, and `/v1/trains`, and confirm the snapshot age stays under about
   15 seconds. For off-hours local testing without hitting BART, `.bart-sim/` (gitignored, loaded only via `apps/backend/src/dev.ts`) hot-toggles live vs. simulated 50-station day state at `http://localhost:4100/__sim`.
5. Two socket.io clients: create a session, join it by code, plan, and both receive the
   itinerary. Simulate a delay overlay and confirm an `ADJUSTED` broadcast.
6. Cut the poller's network access: the API serves the last good snapshot with a growing age
   instead of an error.

## 11. Risks and notes

- **There's no VehiclePositions feed**, so train positions are estimates and the UI should say
  "approximate". The disclaimer covers this.
- **The bundled timetable expires 2027-01-10.** Refresh whenever BART publishes a new feed
  (compare `meta.feedVersion`).
- **Mobile requires** EAS dev builds (for background GPS plus native iOS Live Activity /
  Android Live Update widgets) and a paid Apple developer account ($99/year) only for App Store /
  TestFlight distribution, native APNs / remote Live Activity push tokens, and Universal Links;
  Android release APKs ship directly for free, and standalone `iloader` / SideStore iOS `.ipa`
  builds paired with the `push.tidebound.org` Home Screen Web Push companion cover iPhone testers
  for $0/year (7-day Wi-Fi refresh).
- **GPL-3.0 and the iOS App Store** have historically conflicted. As sole copyright holder,
  the maintainer can dual-license the mobile app if needed; flag this before App Store
  submission.
- **Expected launch audience:** r/bart first, then r/bayarea, with the mobile app.
  Server-side polling means a traffic spike loads our server, not BART's.

---

## 12. Decision log

Newest first. Record new decisions here when they're made.

**2026-12-09**

- Moved from Node 24 to Node 26 LTS everywhere (root and `apps/web` `engines`, CI and the
  schedule-refresh job, `@types/node`, the backend's tsup target). Node 24 went to
  maintenance-only on 2026-10-20 and Node 26 became Active LTS on 2026-10-28 (supported to
  2029-04-30). Vercel and Northflank's Heroku buildpack both read `engines`, and both ship 26.x.
  Done overnight, when BART isn't running, so the backend restart ends no live syncs.
- Search titles and descriptions now name BART (`packages/bart-ui/src/copy.ts`): the home page
  title is `SITE_METADATA.homeTitle` ("Tidebound: Live BART Map, Departures & Trip Planner"),
  `defaultDescription` is a full "Unofficial BART app with…" sentence, and each station page gets
  "<Station> BART Station: Live Departures & Timetable" plus its own description
  (`stationDescription(name)`) instead of one shared line. The home link-preview card keeps the
  short `TAGLINE`. Done after adding the site to Google Search Console and Bing Webmaster Tools;
  bart.gov no longer keeps a third-party app list, so there is no BART backlink to request.

**2026-12-08**

- Dropped `T-41` (curated best-car exit/elevator/transfer tips): BART has no official car-alignment feed, shorter 6/8-car consists center-berth dynamically, and escalators flip by commute peak, making station-wide tips too fragile to ground reliably; also fixed `?sync=` analytics query-param redaction and aligned `/privacy` & `/terms` copy with shipped storage, rate-limit, and Web Push details (`neon`).
- Fixed Dec 7 PM meltdown blind spots — unscheduled/`ADDED` trains and silent missing-corridor-flow closures (`neon`):
  - **Duplicate-entity merge & `ADDED` scoping (`apps/backend/src/poller/parsers.ts`, `packages/bart-math/src/types.ts`):** merged repeated `feed.entity` rows sharing a `tripId` instead of overwriting stops, flagged `TripUpdateOverlay.added` for `ScheduleRelationship.ADDED`, and excluded `ADDED` stops from `overlay.unmatchedStopIds` while keeping eBART non-`ADDED` unknowns isolated.
  - **Unscheduled `ADDED` train synthesis (`packages/bart-math/src/unscheduled.ts`, `positions.ts`, `line-health.ts`, `index-data.ts`):** inferred rail `(lineId, directionId, routeId)` and terminal-station `headsign` purely from static `getLineStationOrder` + platforms, prepended monotonic approach-window upstream stops when BART drops already-departed origin stops, rejected single-stop/expired/far-future/garbled/unmatched eBART noise, and wired into `deriveTrainPositions`, `deriveTrainPosition`, `deriveUpcomingStops`, and `deriveLineHealth`.
  - **Missing-corridor-flow closures (`packages/bart-math/src/disruptions.ts`):** extended `canceledClosures` to flag silent drops (`due >= 2` already-started/still-running scheduled hops with `0` live static, delayed, or matching `ADDED` trains) gated on `>= 40%` active network live coverage (`minNetworkCoverageRatio: 0.4`, `missingFlowOriginGraceSec: 300`, `missingFlowTerminalBufferSec: 120`) and verified zero false closures on all baseline/disrupted/post-midnight replays + `dec7-meltdown` fixture replay.
- Implemented Wave 4 · Option 3 — Guided Active Trip & On-Device Ride Logbook ([`docs/ACTIVE-TRIP.md`](ACTIVE-TRIP.md), Slices 1–4, `neon` pending review):
  - **Slice 1 (`packages/bart-math`):** added pure `active-trip.ts` (`createActiveTripSession`, `replanActiveTrip` with silent `< 60 s` updates, `>= 180 s` rival hysteresis, `lockedTrip` downstream replanning, `ASSUMED_MISSED` 75 s grace + rollback, `NO_SERVICE_REMAINING`, post-midnight continuity, and 2 h / 03:00 AM stale auto-finalize) and `ride-log.ts` (geodesic GTFS polyline `computeLegDistanceMeters`, `buildSoloRideReceipt`, PII-free deterministic `buildSyncRideReceipt`, and passing-through `computeLogbookStats` usable with lightweight `{ stations, lines }`).
  - **Slice 2 (`apps/backend`, `packages/bart-ui`, `apps/web`):** extended `POST /v1/push/alarms` with backward-compatible `kind: "boarding"` (`T - 10 min`, 4 h ephemeral TTL) and `returnPath: "trip"`; added `ActiveTripProvider`, `/trip` live leg-by-leg guidance + check-ins + default-on auto boarding/exit alarms, `/plan` `Start trip` + mutual-exclusivity gates with Train Sync, and `/` Upcoming alerts integration.
  - **Slice 3 (`/map` integration):** added `deriveMapActiveTripHighlight` (`map-style.ts`) reusing `MapSyncHighlight` (cyan `You` pin at origin pre-`"Leaving"` / on train arrow post-`"Leaving"`, chip-free transfer arrows, `MISSED_STOP` pin), single-line filter bypass (`visibleTrains`) on canvas + list view, compact Active Trip top strip (`"Back to trip ›"` + quick focus), and `"Your active train"` / `"Your next leg"` detail labels in `MapView.tsx`.
  - **Slice 4 (Ride Receipt, Logbook, Sync logging, backup & legal):** added `RideReceiptCard`, upgraded `/trip` `COMPLETED` view, added lazy Train Sync arrival logging with `dismissedSyncReceipts` tombstones (`SyncRoomView`, `HomeView`) keeping `timetable.json` out of all cold HTML shells, added `/plan` `Plan | Logbook` switcher + `"Recent rides"` strip + `/plan/logbook` (`LogbookView` with dynamic 50-station passing-through grid and `All | Solo | Train Sync` filters), added `/settings#data` Zod-validated JSON export/import/clear, and updated `/privacy` and `/terms` (`§5.5`) plus `docs/REAL-WORLD.md`.
- Implemented Wave 4 · Option 2 telemetry, map schematic, and doc-drift cleanup (`T-39`, `T-42`, `neon` pending review):
  - **`T-39` (Line Health telemetry strip on `/alerts`):** added pure `deriveLineHealth` (`packages/bart-math/src/line-health.ts`) computing active trains, live vs. scheduled max headway gaps (`>= 180 s` discrepancy), and delayed/held counts (`>= 180 s`, `isPlausibleDelay`); wired `lineHealth` onto `GET /v1/alerts` (`apps/backend/src/routes/transit.ts`), `offline-store.ts`, lazy `offline-engine.ts` (`estimateLineHealthOffline`), `live-data.tsx`, and the interactive tabular Line Health strip on `AlertsView.tsx` (without pulling `timetable.json` into `/alerts`).
  - **`T-42` (Compact schematic linear line-strip view on `/map`):** added pure `buildLineSchematics` (`apps/web/src/lib/line-schematic.ts`) over build-time `MAP_LINE_STATION_ORDERS` (`map-geo.ts`, avoiding `timetable.json`), `LineSchematicStrip.tsx` (evenly-spaced stations, dual-direction trains, notable headway gaps, delay/held cues, and `T-29` disruption spans), and toggleable Strip / List / Focus views in `MapView.tsx` and `page-state.ts`.
  - **Doc-drift sweep:** aligned `docs/DESIGN.md`, `docs/OFFLINE.md`, `docs/DISRUPTIONS.md`, and `AGENTS.md` with current routes, theme options, `T-32`/`T-40` behaviors, offline storage paths, and `buildMapStyle` layers.
- Implemented Wave 4 transit intelligence (`T-34`, `T-35`, `T-38`, `neon` pending review):
  - **`T-34` (Departure trailing gaps & last-train cues):** added pure `isLastTrain`, `computeDepartureCorridorCue`, `computeDepartureCorridorCueWithIndex`, and `isLargeTrailingGap` (`TRAILING_GAP_MIN_SEC = 900`, `TRAILING_GAP_HEADWAY_MULTIPLIER = 1.5`) in `packages/bart-math/src/departures.ts` (including post-midnight `> 86,400` s service continuity and zero-allocation reverse stop scans); populated `isLastTrain`, `nextAfterSec`, and `scheduledHeadwaySec` on `ScheduledDeparture` and `ResolvedDeparture`, wired them through `/v1/departures/:station`, `api.ts`, and `offline-engine.ts`, and surfaced `Next after: +Nm` and `Last train tonight` (plus screen-reader labels) on `DepartureBoard`.
  - **`T-35` (Timed transfer margins, risk cues & Train Sync backup times):** added `getTransferInfo` / `TransferRuleInfo` (`index-data.ts`), `buildTripTransfer` / `annotateLegsLastTrain` / `TransferRisk` (`planner.ts`), `transferMarginSec`, `isCrossPlatform`, `isTimedTransfer`, `incomingDelaySec`, and `risk` on `TripTransfer`, `isLastTrain` on `TripLeg`, and `nextBackupMeetTimeSec` on `SyncItinerary` (`sync-plan.ts`, `sync-replan.ts`); formatted and surfaced `Cross-platform · N min margin`, `Tight · 1 min`, `At risk — incoming train +Nm late`, `Last train tonight`, and `Next backup sync: <time>` via `formatTransferCue` on `ItineraryCard`, `MergeDiagram`, and `SyncRoomView`.
  - **`T-38` (Elevator-aware trip routing & scoped outage banners):** added `avoidTransferStations` / `avoidElevatorOutages` preference with graceful fallback to `planTrip` (`planner.ts`), wired `avoidElevatorOutages` through `POST /v1/trip` (`v1-schemas.ts`, `transit.ts`), `api.ts`, `page-state.ts`, and `PlanView` (`Avoid elevator outages` toggle); fixed `offline-engine.ts` (`planTripsOffline`) previously dropping `"elevator"` alerts offline; and rendered deduplicated `Elevator out at <Station>` links (`/alerts?station=<id>&type=elevator`) on `ItineraryCard`, `DeparturesView`, and `StationDetailView` (via `hideElevatorBanner` on `DepartureBoard`).

**2026-12-07**

- Added the unified Train Sync CI regression simulator (Layers 0–2) and production-safe runtime enablers (`neon`):
  - **Production-safe enablers:** added `DisruptionWatcher.reset()` (`apps/backend/src/disruptions/watcher.ts`), in-flight cancellation (`stopGeneration`) in `BartPoller` (`apps/backend/src/poller/bart-poller.ts`), switchable `setNowMs()` + `evaluateNow()` + `staticData`/`disruptionWatcher` on `BackendServer` (`apps/backend/src/server.ts`), isolated dev-only `.bart-sim/` dynamic hook into `apps/backend/src/dev.ts` (`src/index.ts` stays 100% simulator-free), and aligned remaining raw `Date.now()` reads in `apps/web/src/lib/sync-storage.ts` and `use-sync-room.ts` onto `serverNowMs()`.
  - **Layer 0 headless backend (`apps/backend/src/sync-sim/`):** built the single-pass 50-station baseline synthesizer (`synthesizer.ts`), `SyncSimHarness` (`harness.ts`), 9 transition invariants (`invariants.ts`), extracted compact strided `evening-peak-sync` fixture (`--stride`), and verified 4 recorded replays + 11 regression scenarios (`scenarios.test.ts`).
  - **Layer 1 pure web view-model (`apps/web/src/lib/sync-view-model.ts`):** tightened pre-departure `canShowMissedStop` (`departedLegTripId === null`), extracted `formatRiderProgressText`, `deriveSyncCountdownState` (blocking premature `"Arriving now"` before departure or `> 30s` out), `deriveSyncDocumentTitle`, and mutually exclusive `deriveCheckinControlsState`, rewired `SyncComponents.tsx` / `use-sync-room.ts` / `SyncRoomView.tsx`, and added jsdom invariant + `MergeDiagram`/`RiderList` smoke tests (`sync-sim-ui.test.ts`).
  - **Layer 2 time-travel Playwright E2E (`e2e/backend-server.ts`, `e2e/train-sync-sim.spec.ts`):** refactored the E2E backend onto `synthesizeBaselineSnapshot` while preserving Stage-1 `EMBR` delay & baseline alerts, mounted E2E-only `POST /__sim/tick` + `/__sim/reset` (broadcasting `sync:state` clock updates), and added 3 multi-context time-traveled journeys across Desktop & Mobile.
  - **Layer 3 local day simulator (`.bart-sim/`, gitignored):** kept strictly untracked via `.gitignore` so zero `/__sim` routes or presets bundle into Northflank or Vercel; provides zero-restart `LIVE <-> SIM` toggling, cold-start 50+ train synthesis at any hour/service day, composable `SimModule`s (`ambient-drift`, `delays`, `outages`, `advisories`, `feed-quirks`), 5 JSON presets, and a localhost control UI at `/__sim`.

**2026-12-06**

- Added Train Sync idle active-room pause, 0-observer skip, and tiered TTL / slot cleanup (`T-54`, `T-55`, `neon` pending review):
  - `T-55` (`session-store.ts`, `routes/sync.ts`, `routes/sync-progress.ts`, `realtime/socket.ts`, `SyncRoomView.tsx`, `bart-ui/copy.ts`, `privacy/page.tsx`): solo `WAITING` rooms (`riders.length < 2`) now use a `35 min` TTL (`SOLO_SESSION_TTL_MS`), expand to `SESSION_TTL_MS` (4h) when a 2nd rider joins (and shrink back if left solo), and shrink post-`COMPLETED` retention to `25 min` (`COMPLETED_SESSION_TTL_MS`, preserving the 5-min undo window and Return Sync, and restoring `4h` if reopened via `UNDO_TRANSFER`). At `MAX_ACTIVE_SYNC_SESSIONS` (`1,000`), `POST /v1/sync` evicts oldest solo `WAITING` / `COMPLETED` sessions and their push watchers before returning `503`; updated hardcoded `"4 hours"` expiry strings across `SyncRoomView`, `bart-ui`, and `/privacy`.
  - `T-54` (`stores/types.ts`, `socket.ts`, `routes/sync.ts`, `routes/sync-progress.ts`, `apps/web`): added `PAUSED` sync status and `consecutiveAutoMisses` tracking so 2+ rider rooms auto-pause (instead of looping `ASSUMED_MISSED` -> replan -> push) after 2 consecutive unconfirmed auto-misses while `0` riders are `BOARDED`/`ARRIVAL_PROMPT`, with 1-tap `Resume sync` reusing `POST /v1/sync/:code/plan` and manual actions resetting the counter; background ticks and `snapshotStore` replans skip rooms with `0` connected sockets and `0` Web Push watchers, catching up lazily on `sync:subscribe` and `GET /v1/sync/:code`.
- Added HTTP caching, gzip compression, CORS preflight caching, and snapshot `ETag`/`304` validation (`T-43`, `neon` pending review):
  - `apps/backend` (`app.ts`, `routes/transit.ts`, `routes/sync.ts`): enabled `compression()`, `cors({ maxAge: 86_400, exposedHeaders: ["Age", "Date", "ETag"] })`, and `app.set("etag", false)`; set `Cache-Control: public, max-age=5, stale-while-revalidate=10` on fresh `/v1/overlay`, `/v1/trains`, `/v1/alerts`, and `/v1/departures/:station` (switching to `Cache-Control: no-store` without `ETag`/`304` when `snapshot.stale` is `true`, and never caching `404`s); added weak `ETag` + RFC 9110 `If-None-Match` `304` handling on `/v1/overlay`, `/v1/alerts`, and `/v1/departures/:station` (omitting `ETag`/`304` on `/v1/trains` so `nowMs()` interpolation stays live); and set `Cache-Control: no-store` on all `/v1/sync/*` routes.
  - `apps/web` (`api.ts`, `server-clock.ts`, `format.ts`, `offline-store.ts`, `types.ts`): removed unconditional `cache: "no-store"` in `requestJson`, attached `snapshot.httpAgeMs` from `Age` and bounded `ETag`+`Date` revalidation deltas without mutating `snapshot.ageMs`, and factored `httpAgeMs` into `noteServerTime`, `snapshotAgeMs`, and `writeStoredOverlay`.
- Tuned Layer 1 ATO speed profiles & Layer 2 calibration (`T-40` / `T-56`, [`docs/TRAIN-TRACKING.md`](TRAIN-TRACKING.md)) from SCOA, OSM, and 16,845 logged ETD `"Leaving"` intervals (empirical notes and scripts committed in [`docs/research/`](research/bart-speed-research.md)):
  - Updated `STATIC_ZONE_CAPS` in `kinematics.ts` with Oakland Wye `7.2 m/s` (18-code) curves, **per-line `WOAK->12TH`** dispatch (`yellow` CX `15.4 m/s` vs `red` C1 `7.2 m/s`, keying `index.segmentCurveCache` by `lineId`), Market/Glen Park/Oakland/Berkeley subway limits, I-580 `CAST↔WDUB` + `CAST->BAYF` (`21.5`/`15.4 m/s`), SFO Wye partial caps + `MLBR` `7.2 m/s` stub approach, active temporary `BALB↔DALY` slow order, 27-code interlocking approaches, OAC (`COLS↔OAKL`, `13.4 m/s`, `skipWaysideStepdown`), and eBART (`PCTR↔ANTC`, `33.5 m/s`), dropping `|med - sim| >= 20 s` ETD outliers from `41` to `27` across 101 pairs.
  - Restricted `buildCalibratedMotion` in `positions.ts` to override curves only for `gps-calibrated` profiles so `"log-calibrated"` segments retain live/per-line Layer 1 `d(t)` curves alongside `medianRunSec`/`originDwellSec` padding compensation.
  - Added Oakland/Berkeley subway pairs (`12TH↔19TH`, `19TH↔MCAR`, `ASHB↔DBRK`, `DBRK↔NBRK`) to `UNDERGROUND_SEGMENTS` in `calibrate-profiles.ts` and regenerated `packages/bart-data/generated/segment-profiles.json` (`84/101` log-calibrated).

**2026-12-05**

- Implemented High-Accuracy Train Tracking Layers 1 & 2 (`T-40` & `T-56`, [`docs/TRAIN-TRACKING.md`](TRAIN-TRACKING.md)) across `bart-data`, `bart-math`, `apps/backend`, and `apps/web` (with `T-57` Layer 3 remaining on the Phase 3/4 roadmap):
  - **Layer 1A (`1ad9ed0`, `bart-math` + `apps/backend`):** added `kinematics.ts` (`solveAtoMotionCurve`, `getSegmentMotionCurve`, `evaluateMotionCurve`, `formatTrainMicroLocation`), `30 s` / `36 s` station-tier intermediate dwells, 3-phase ETD `"Leaving"` + GTFS-RT `stopTimeUpdate[0]` berth pins (`etdPinnedStations`), first-clear `observedDepartures` (`11 s` `departureClearOffsetSec` default), stuck-`"Leaving"` `Held` detection in `DisruptionWatcher` / `deriveHeldTrains`, same-track `>= 220 m` non-overtaking clamps, and optional `speedMps`/`computedAtMs` on `TrainPosition`.
  - **Layer 1B (`a712eb8`, `apps/web`):** upgraded `MapCanvas.tsx` and `track-snap.ts` to forward dead-reckon along `StitchedTrack` (`12 s` cap, clamped at `nextStationId`) with `1.5 s` poll-correction blending, instant snap + `350 ms` micro-fade on tab wake (`> 15 s` gap), and micro-location labels in `MapView.tsx`.
  - **Layer 2A (`98fa576`, `bart-data` + `bart-math`):** added `segmentProfileSchema` / `segmentProfilesSchema`, Pass A streaming NDJSON log calibrator (`calibrate-profiles.ts`) generating checked-in 23.6 KB `generated/segment-profiles.json` (`84/101` calibrated rail segments), and bounded timetable-padding compensation (`<= 0.98` clamp) in `positions.ts`.
  - **Layer 2B (`24b3ff1`, `bart-data` + `.gitignore`):** extended `calibrate-profiles.ts` with `--traces <dir-or-file>` Pass B `.gpx`/`.json` ingestion (`accuracyM <= 30`, `<= 100 m` on-track snap, `<= 15 s` gaps, `<= 1.35 * medianRunSec`, `samples >= 3` point-wise median monotonic 21-sample `gps-calibrated` curves while preserving Pass A + Layer 1 physics on underground segments) and `--align-logs` paired NDJSON lag cross-alignment summary (`v < 0.5 m/s` dwell, ETD `"Leaving"` onset lead, and `departureClearOffsetSec`). `.gitignore` ignores `*.gpx`, `*.trace.json`, and `traces/`, and `apps/web` remains 100% free of geolocation UI.
  - **Live-QA Hardening (`70bd0f1`–`neon`):** adaptive `25 m/s` / `6 s` catch-up blend + `150 m` / `12 s` monotonic overshoot hold in `track-snap.ts`; downstream `observedDepartures` cascade, `firstRemainingStu` departure anchoring, and live pinned/cascaded `delaySec` in `positions.ts`; stale GTFS-RT `"Leaving"` guard in `DepartureBoard.tsx`; map follow zoom cap `<= 13`, outside-click preservation + follow ring/banner, deselect on `Stop following`, and auto-unfollow when filtering to a different line.
- Drafted 3-layer high-accuracy train tracking specification ([`docs/TRAIN-TRACKING.md`](TRAIN-TRACKING.md)) and updated Phase 2/3/4 roadmap (`T-40`, `T-56`, `T-57`):
  - **Root causes identified** from live BART riding (~15–20 s marker lag on padded corridors like `COLM → DALY` vs curved `BALB → DALY`, plus a 5–9 min Fruitvale platform hold where ETD stayed `"Leaving"` while the map drifted toward Coliseum): 10 s backward `prev → next` tweening (`MapCanvas.tsx`) and 300 mph tab-wake catch-up zooms, linear constant-speed interpolation (`positions.ts`), zero modeled dwell on intermediate stops (`arrivalSec === departureSec`) + ignored ETD `"Leaving"` platform pins, and asymmetric timetable padding.
  - **Layer 1 (`T-40`, zero data):** precomputed GTFS curvature + ATO speed profiles (wayside MUX speed limits, PL2 70 mph default cruise, tapered `3.0 mph/s` Fleet of the Future accel; 1:1 geographic map scaling), station-tier intermediate dwells (`22 s` standard / `32 s` downtown hubs) + **inverted ETD `"Leaving"` platform-pin** (hold at `AT_STATION` while `"Leaving"` stays active, release into accel ramp when `"Leaving"` clears, plus stuck-`"Leaving"` `Held` fix for `T-32`), optional `speedMps`/`computedAtMs` on `TrainPosition`, `MapCanvas` forward dead-reckoning with ~1.5 s correction blending + instant snap & `0.3–0.4 s` fade on tab wake, and folded micro-location labels (`At <Station> Platform`, `In Transbay Tube`, `Approaching <Station>`) in `MapView`.
  - **Layer 2 (`T-56`, offline calibration):** Zod-validated `packages/bart-data/generated/segment-profiles.json` (~15–20 KB) compiled offline via raw NDJSON log mining (`Pass A`, all 50 stations including tunnels) + external `.gpx`/`.json` trace aggregation (`Pass B`) with bounded timetable-padding compensation; GPS trace collection UX explicitly **postponed / TBD** while `apps/web` stays location-free.
  - **Layer 3 (`T-57`, future Phase 3/4 roadmap):** opt-in crowdsourced live GPS assist from active `Boarded` riders in the native mobile app using on-device track snapping (only `(tripId, trackDistM, speedMps, accuracyM)` — zero raw lat/lng, zero DB, 60 s in-memory TTL, median/anti-spoofing plausibility gate) and automatic fallback to Layers 1+2 underground.

**2026-12-04**

- Planned Phase 3 hybrid iOS sideload + companion Web Push relay (`PLAN.md` §9, §11):
  - Documented free standalone iOS sideloading via `iloader` + SideStore (preserving background GPS,
    geofences, boarding detection, Ride Logging, local ~90s arrival alarms, Tube Mode, and local
    Live Activities while avoiding LiveContainer, which breaks Live Activities and throttles
    background GPS).
  - Planned an iPhone-Safari-only companion subdomain (e.g., `push.tidebound.org`, served by
    `apps/web` with its own manifest) paired to the native `.ipa` via an anonymous code and
    `apps/backend`'s existing VAPID Web Push relay, unlocking free remote lock-screen notifications on
    sideloaded iPhones without paying Apple's $99/year developer fee.
- Implemented live Train Sync map positioning, target-train highlighting, and 4-minute transfer auto-miss buffer ([`docs/SYNC-MAP.md`](SYNC-MAP.md)):
  - Added pure `hasLegStartedDeparting` (`packages/bart-math/src/sync-progress.ts`) using strict `resolveDepartures` `tripId` `"Leaving"` matching (with ±300s origin-terminal fallback) and raised `TRANSFER_AUTO_MISS_AFTER_SEC` to 4 minutes (`240s`).
  - Added ephemeral `departedLegTripId` (one-way departure latch) and `previousBoardedTripId` (`UNDO_WINDOW_MS` transfer recovery) on `SyncSessionRider`, propagated on 10s socket ticks (`socket.ts`) and `BOARDED`/`UNDO_BOARDED`/`MISSED`/`MADE_IT`/`ARRIVED`/`MISSED_STOP`/`UNDO_TRANSFER` (`v1.ts` & `sync-reconcile.ts`).
  - Upgraded `deriveMapSyncHighlight(session, myRiderId, trains?)` and `visibleTrains(..., syncTripIds)` (`apps/web/src/lib/map-style.ts`) so unboarded and pre-`"Leaving"` riders stay pinned at their station while target trains render highlighted arrows without duplicate text pills, bypass line filters, pin early arrivals until `COMPLETED`, stay in parity with `MapView.tsx` train cards/chips and `resolveRiderActiveLocation`, and keep `"Missed stop"` reachable during the 5-min post-transfer undo window (`canShowMissedStop` / `SyncRoomView.tsx`).
- Added centralized `/settings`, 3-category background notification controls, Base64 data transfer, top-of-dashboard Upcoming strip, and compact mobile status/advisory banners:
  - Removed scattered `"Enable background alerts"` / `"Background notifications"` prompts from `SyncRoomView` and `AlertsView`; centralized background push opt-in/test/unsubscribe and 3 category toggles (`Stop alarms`, `Train Sync — Critical & boarding`, `Train Sync — Room updates` backed by `syncCategories` on `POST /v1/push/sync/:code`) on `/settings`. Added `Header` gear icon (`< 1024px`) and `"Settings"` nav link (`>= 1024px`), plus `"Alerts disabled · Settings"` status caption on `StopAlarmCard` and the dashboard Upcoming strip.
  - Added portable `TB1:` UTF-8 Base64 export/import (`settings-transfer.ts`) strictly limited to durable preferences (`theme`, saved/recent stations, dismissed alerts, fare, alarm lead time, Home guide toggle, notification categories) and excluding ephemeral tokens, live alarms, and offline caches.
  - Surfaced armed stop alarms and active Train Sync sessions in a top-of-dashboard Upcoming strip (`HomeView`), and compressed mobile `< 768px` `LineStatusStrip` and `AdvisoryBar` into single-line ~34–36 px bars.
- Implemented **Train Sync v2 rework** (Slices A–D, [`docs/sync-rework.md`](sync-rework.md), ready for maintainer review on branch `neon`):
  - **Slice A (`T-50`, `3a31f44` / `f5959a4`):** added pure `diagnoseSyncAvailability` (closed origin/destination, missing direction, bus-bridge +10m buffer & unscheduled bridge far-station redirect, `nexusHint` direct-tail & backtracking checks), `GET /v1/sync/check`, pre-flight enforcement on create/join, and debounced 6-char Join Code Preview cards on `/sync` & `/sync/[code]`.
  - **Slice B (`T-51`, `0bf1889` / `9e08a3a`):** raised room cap to `MAX_RIDERS_PER_SYNC_SESSION = 5`, added `lockedTrip` support in `planSync`/`replanSync`, invisible ephemeral per-rider `riderToken` (`x-rider-token`) auth with Host role (`hostRiderId`) + auto-succession + `Transfer host`, `PATCH`/`DELETE /v1/sync/:code`, `Remove` kick, destination suggestion requests with live impact preview, real `Leave sync`, and 2–5 track `MergeDiagram`.
  - **Slice C (`T-52`, `dacb87e` / `546a682`):** added pure `sync-progress.ts` state machine (`WAITING`, `BOARDING_PROMPT` at T-5m, `ASSUMED_MISSED` at +2m live ETD departure with 75s grace & 5-min dynamic group rollback on `"I actually made it"`, transfer auto-advance, `ARRIVAL_PROMPT`/`LIKELY_ARRIVED`, `MISSED_STOP` overshoot finder, `isGhostUnconfirmedLeg`), server-authoritative 10s evaluator + 60s `NO_SERVICE_REMAINING` went-dark recovery, canceled boarded train unlock (§12.4 #13), rate-limited Host `Nudge`, offline check-in tap queue (`localStorage`), and updated `/privacy` + `docs/REAL-WORLD.md`.
  - **Slice D (`T-53`, folding in `T-37`, `8813b18` / `e7b2950`):** added `Now / +5m / +10m / Custom` readiness chips (with transfer-leg origin sync), manual `Skip this train` before T-5m, 1-tap `Front / Middle / Back` + numbered `#1..#N` Car Picker (from live ETD `trainLength` persisted across ticks), and 1-tap `Sync the ride back` on `COMPLETED` rooms.

**2026-12-03**

- Added cookie-free Vercel Web Analytics (`@vercel/analytics/next`) and updated `/privacy` and
  `/terms` (`apps/web/src/components/shell/WebAnalytics.tsx`, `src/lib/analytics.ts`,
  `public/sw.js`): mounted `<WebAnalytics />` in the root layout with `sanitizeAnalyticsEvent`
  redacting `/sync/<code>` share codes to `/sync/[code]` before events leave the browser, bypassed
  `/_vercel/*` in `sw.js`, documented cookie-free aggregate page-view analytics on `/privacy`, and
  added a Privacy section + JetBrains Mono license credit on `/terms`.
- Implemented Web Push background PWA notifications (`T-49` across `apps/backend` and `apps/web`):
  - Added ephemeral in-memory `WebPushService` (`apps/backend/src/push/push-service.ts`, using
    `web-push` via `createRequire` for Node 24 ESM) supporting optional `VAPID_PUBLIC_KEY` /
    `VAPID_PRIVATE_KEY` (or automatic in-memory VAPID keypair generation), `/v1/push/*` routes
    (`config`, `alarms`, `sync/:code`, `test` with per-endpoint rate limiting), background 10s stop-alarm
    evaluation (fire, delay shift >= 3 min, skip, cancel), and personalized Train Sync pushes
    (`PLANNED`, `ADJUSTED` >= 60s/planChanged, `BROKEN`) with automatic `410`/`404` cleanup and 4h TTL.
  - Upgraded `apps/web/public/sw.js` (`v2`) with `push` display and `notificationclick` navigation,
    built `apps/web/src/lib/push.ts` (including iOS Add-to-Home-Screen detection and automatic
    re-subscription if the backend VAPID key rotates), and wired background alerts into `StopAlarmCard`,
    `StopAlarmMonitor`, `SyncRoomView`, `SyncHomeView`, and a test/enable card on `/alerts`.
  - Native-only mobile features (`T-44` Live Activities, `T-45` GPS walk pacing, `T-46` Doze/Tube
    alarms, `T-47` home-screen & watch widgets) remain deferred to Phase 3.
- Phase 3 mobile dashboard nearest-station default (`PLAN.md` §9): in the future native mobile app
  only—once on-device GPS data is available—automatically show the nearest BART station in the
  home dashboard's `Live departures` card (computed on-device; web stays location-free).
- Unified all `StationPicker` inputs onto `BottomSheet` (`apps/web/src/components/ui/StationPicker.tsx`,
  `BottomSheet.tsx`, `docs/DESIGN.md` §10.5): replaced the desktop popover and mobile full-screen
  overlay with a portaled, stack-aware `BottomSheet` featuring a pinned search `subheader` and
  touch-safe scrolling station list on both desktop and mobile (including when nested inside
  filter or saved-station sheets).
- Implemented Home `/` quick-look dashboard and transit typography (`T-48` across `@tidebound/bart-ui`
  and `@tidebound/web`, ready for maintainer review on branch `neon`):
  - Removed `--hero-glow` (`heroGlow` token) and `display` scale step from `@tidebound/bart-ui`
    (`TYPE_SCALE` weights updated per `DESIGN.md` §5), and exported `TAGLINE` + `STORAGE_KEYS.showHomeFeatures`.
  - Loaded `JetBrains Mono` (`--font-mono`) alongside `Manrope` (`--font-sans`) in `apps/web`, applied
    tabular mono figures to `.tnum`, `.type-numeric-xl`, and `.type-numeric-l`, scoped `AdvisoryBar`
    to `/` on both desktop and mobile (2-line wrap on narrow screens), and wired `TAGLINE` into `Footer`.
  - Reworked `HomeView` into the utility-first dashboard (top `LineStatusStrip`, quick `From`/`To`
    trip & `Start a sync`/`Continue sync` bar, swipeable saved-station departure carousel with
    arrows/dots plus random post-mount preview & pin flow, `NetworkGraphic` live network card with
    disruption overlays and live train count + active stop-alarm row, and collapsible `"What Tidebound does"`
    showcase persisted in `localStorage`).
- Drafted `/` quick-look dashboard, footer slogan, and transit typography updates in `docs/DESIGN.md`
  (plus added Home tab to mobile `BottomNav`):
  - Replaced the `/` SaaS marketing hero and `--hero-glow` in `docs/DESIGN.md` (§4, §8A, §11.1, §14)
    with a utility-first quick-look dashboard (home-only advisory bar on desktop & mobile,
    line-status strip, quick trip/sync bar, swipeable departure-board carousel with arrows & dot
    indicators plus random-station fallback when none are saved, and live network card) above a
    labeled, collapsible `"What Tidebound does"` feature showcase (default shown, persisted in
    `localStorage`).
  - Added `"Ride smarter with Tidebound."` as the footer slogan (`DESIGN.md` §10.1), matching the
    home OpenGraph link-preview tagline.
  - Updated `DESIGN.md` §5 and §13 to pair `Manrope` (`--font-sans`) with `JetBrains Mono`
    (`--font-mono`) and `tabular-nums` for numeric transit readouts (countdowns, clock times,
    platforms, headways, fares, sync codes) and crisp 500–600 station/board labels.
  - Added `Home` (`/`) to `BottomNav` (`apps/web/src/components/shell/BottomNav.tsx`,
    `Shell.module.css`, and `DESIGN.md` §10.1) so mobile users can jump straight back to the `/`
    dashboard from any tab.
- Neutralized home hero & OG tagline copy (`packages/bart-ui/src/copy.ts`, `docs/DESIGN.md`):
  changed `HOME_COPY` from `"Stop guessing your BART commute. Ride smarter with Tidebound."` to
  `"Track BART trains and sync rides."` + `"Unofficial BART web app."`, and shortened
  `SITE_METADATA.defaultDescription` (used on OpenGraph link-preview cards and `<meta>`) to
  `"Ride smarter with Tidebound."`.
- Phase 3 ride logging & Live Activities (`PLAN.md` §3, §9, §11):
  - Added **Start a ride** (Strava-style BART ride logging) as an on-device Phase 3 mobile feature:
    entering a station geofence can automatically suggest starting a ride; active rides snap to
    GTFS track shapes (clean through underground tunnels and the Transbay Tube) instead of noisy
    raw GPS breadcrumbs; and completed rides save locally as receipts and a personal
    station/line/mileage logbook (using pure `bart-math` helpers, zero server personal data;
    requires updating Privacy and Terms before mobile launch).
  - Planned lock-screen progress surfaces via **iOS Live Activities** (ActivityKit / Dynamic Island)
    and **Android Live Updates / ongoing notifications** inside the EAS dev build.
  - Noted distribution options: Android release APKs can ship directly for free, whereas public iOS
    distribution and APNs push require the $99/year Apple Developer account (free Xcode/personal
    builds expire after 7 days).
- Codebase audit hardening (`AUDIT.md`, all 20 findings + 6 smaller items):
  - **`bart-math`:** fixed `deriveUpcomingStops` to cover origin-station dwell (`firstStop.arrivalSec`),
    fixed `deriveTrainPositions` `isRealtime` check, skipped skipped final stops cleanly in
    `deriveScheduledDepartures` while hoisting active-calendar lookup, and removed dead map/branch code in
    `sync.ts`.
  - **`apps/backend`:** passed current service-day `nowSec` into `replanSync`, persisted
    `brokenReplacementItinerary` on `SyncSession` and emitted `sync:state` when recovering to
    `SYNC_OK`, skipped sync replanning when `snapshot.overlay` is unchanged across ETD/alert polls,
    split TripUpdates and ETD polling/staleness clocks cleanly, capped active sync sessions (1,000 -> 503) and riders per room (4 -> 400), fixed `/v1/alerts` filter leakage + whole-word elevator
    station matching + 0-based `stopSequence === 0`, and stripped query strings (`BART_API_KEY`) from
    poller HTTP errors.
  - **`apps/web`:** fixed Train Sync Rider-2 perspective across banner, diagram, instructions, and
    diffing (`sync-perspective.ts`); kept replacement countdowns aligned on broken syncs and removed
    the dead expired-code form; restricted `getStationTimetable` to primary calendars (excluding bus
    bridges and one-day track-work schedules) and keyed `<select>` by `headsign::lineId`; fixed
    `"Arrive by"` pagination ("Earlier trains") and `< 03:00` post-midnight queries; added `serviceDate`
    scoping for stop alarms (`evaluateStopAlarms`); cleared stale departures when switching stations
    offline and surfaced `live.error`; wrapped `localStorage.getItem` in `try/catch`; precomputed
    along-track map tweens once per poll (`prepareTrainTween`/`evalTrainTween`); extracted
    `home-examples.ts` and dropped unused `PreferencesProvider.snapshot`; excluded Next.js prefetch
    headers from service-worker RSC cache keys; and added unit tests for timetables, stop alarms,
    and sync perspective.
- Disruptions on the map (`T-29`, [`docs/DISRUPTIONS.md`](DISRUPTIONS.md)):
  - Pure `deriveDisruptions` and `matchDisruptionAlerts` in `bart-math` detect schedule closures
    (with holiday service-addition exclusion), canceled-trip closures, delayed runs (5-min start /
    3-min keep hysteresis, 2+ trains), and held trains (3+ min growth over 5 min), attaching BART
    alerts as labels only.
  - `DisruptionWatcher` in `apps/backend` runs per feed update (with 2-update anti-flicker, 2-min
    feed-gap retention, and 60 s stale reruns) and exposes `disruptions` on `GET /v1/trains`.
  - `apps/web` cuts closed stretches out of `bart-lines` (`splitLinesForClosures`) and draws
    `bart-disruption-glow`, `bart-disruption-ghost`, stretchable `--surface-2` label chips, `+N`
    train delay pills, and 14 px elevator-out badges, plus a map panel disruption card and tap
    priority (`direct train > station label > chip > finger-reach train > station/elevator > stretch`).
- Ghost-train filtering & terminal destination names (`T-31`): when `overlay.trips` is non-empty,
  `deriveTrainPositions(..., { hideUnconfirmedRealtime: true })` (used by `GET /v1/trains`) omits
  unconfirmed scheduled trips on realtime lines while keeping schedule-only lines (`grey` / OAK)
  and segments touching `overlay.unmatchedStopIds` (Antioch extension), preventing dropped/unconfirmed
  runs from stacking on top of delayed live trains. Added `getTripDestinationName` in `bart-math`
  (and matching lookup in `apps/web/src/lib/bart-timetable.ts`) so `headsign` across `/map`, Home,
  departures, trip plans, and timetables displays the trip's actual final non-skipped station name
  instead of BART's corridor `trip_headsign` (e.g. `"SFO / SF / Antioch"` → `"Antioch"`).
- Colorblind-safe cheerful line palette & button clarity: replaced neutral `#808080` `--line-casing`
  outlines with bright, red-green colorblind-safe `LIGHT_LINE_COLORS` (Yellow `#CCA000`, Orange
  `#F06A00`, Red `#EC1C24`, Green `#009E6B`, Blue `#0092D1`, Grey `#7A8C9E`) plus vibrant
  colorblind-distinct dark Orange `#FF8019` and neon Green `#00E58A` in `@tidebound/bart-ui` so
  Yellow, Orange, and Green separate on both luminance and the Blue-Yellow axis; unified both the
  home SVG (`NetworkGraphic`) and `/map` (`MapCanvas` / `map-style.ts`) on a single `1.6px` `--bg`
  arrow border; and upgraded subtle text actions (`Plan trip from here`, `Timetable`,
  `Switch station`, `Leave sync`) to explicit bordered pill buttons.
- Agent workflow gate: committing on a worktree branch (`neon` / `claude`) is encouraged as work
  progresses, but agents must wait for maintainer review and approval before pushing to
  `origin/main` (exception: standalone `TASKS.md`-only claim commits when a branch has nothing else
  waiting to land). Also configured a single-origin Tailscale HTTPS dev switcher
  (allowing `**.ts.net` in Next.js `allowedDevOrigins`) so all three checkouts
  (`3000`/`3100`/`3200`) can be previewed before push.
- Minimalist mobile UI refactor (`T-30`, `< 768px` shared mobile web & Expo app spec):
  - Kept the desktop UI (`>= 768px`) completely unchanged while eliminating phone-width chrome bloat
    and nested card frames (`AdvisoryBar` hidden below `768px` in favor of an `Alerts` bottom-tab
    dot; `48px` mobile top bar with route title + borderless freshness dot; `56px` bottom nav;
    redundant page `<h1>`/subtitles hidden; outer bordered cards flattened into `--bg` edge-to-edge
    hairline lists).
  - Replaced stacked/horizontal mobile filters with native slide-up `BottomSheet` drawers on
    Departures (`<StationName> ▾` switcher), Plan (`From → To` summary trigger), and Alerts (`Filter`
    button); added a `Start | Join` `SegmentedControl` on `/sync`; set `/map` to open at a `76px`
    `peek` height keeping ~85% of the live map visible; and filtered untargeted BART alerts from
    `ItineraryCard` warnings while preserving them on `/alerts` and the desktop bar.
- Rebranded to **Tidebound** for trademark reasons: renamed the app, UI copy, `@tidebound/*`
  workspace packages, `tidebound.*` localStorage keys, `tidebound-backend` service, design SVGs
  (`docs/design/tidebound-*.svg`), repo (`https://github.com/Edward358-AI/Tidebound`), and web URL
  (`https://tidebound-1.vercel.app`).
- Automatic schedule refresh (`T-28`): the maintainer gave a standing OK for a daily GitHub
  job to check BART's schedule link and land a new file on `main` without asking.
  - It runs at 2:30 AM Pacific, so the backend restart a data change causes ends no syncs.
  - On a normal day it makes one request. Nothing lands unless the pipeline validates and
    `pnpm check` passes.
  - Rejected: refreshing inside the backend at runtime, because the web app and offline mode
    bundle the schedule at build time; and a job on the maintainer's PC, which must be on.
  - Checking the current file showed that BART already writes planned work into the
    schedule. Examples: Nov 15 had no trains between 24th St and Daly City, with a bus
    bridge; Dec 6 runs a reduced Sunday with no Red or Green trains. Live alerts carry no
    structured lines or stations, only text, so drawing them on the map is a separate task.
- Map fix: after in-app navigation, `maplibre-gl.css` loaded after `MapCanvas.module.css`.
  Its `.maplibregl-map { position: relative }` then won over our absolute fill, and the map
  was 0px tall until a reload. The rule is now `.canvasWrap .map`.
- Countdown fix: the maintainer saw every departure say "Leaving" while the data was current,
  which happens when the device clock runs ahead. Countdowns, stop alarms, the planner, and
  sync now count from the server's clock: the device clock plus the offset measured at the
  last response (`apps/web/src/lib/server-clock.ts`), which OFFLINE.md §4.5 already planned
  for offline mode.
- "Scheduled" labels (`T-27`, with `T-17`'s `deriveScheduledDepartures`). A one-time check
  of BART's live GTFS-RT feed, approved by the maintainer, confirmed two gaps:
  - Antioch-extension trains (Pittsburg Center, Antioch) appear under trip IDs that match
    nothing in the schedule. The parser now lists platforms seen only under such IDs in
    `overlay.unmatchedStopIds`, and trains at or next to them are no longer marked live.
    Departures there were already live, from BART's ETD countdowns.
  - The OAK connector has no live data, and its departure board was empty. The departures
    endpoint now adds timetable rows for lines with `realtime: false`.
  - The map's train card says "Scheduled time" for trains without live data, and the
    departure board labels timetable rows "Scheduled".
- Planned advisories (`T-25`): the backend reads bart.gov's planned service, elevator, and
  escalator RSS feeds every 15 minutes, and the alerts page lists them under "Planned work"
  as links to bart.gov. The feeds repeat items, keep them for months, and give no structured
  dates, so items posted over 45 days ago are dropped. The maintainer approved the new feeds.
  BART's other developer pages were checked the same day:
  - The geo files (stations, tracks, entrances) duplicate what GTFS already gives us.
  - The current-alert and elevator RSS feeds duplicate GTFS-RT and the legacy API.
- Schedule naming (`T-26`): BART's permalink redirects to a dated file
  (`google_transit_20260810-20270108_v04.zip`: service period, then revision). The zip's
  `feed_version` stays `72` across revisions, so it can't tell them apart. `meta.sourceFile`
  now records the file name. Re-downloading confirmed the checked-in data is the `_v04` file
  (identical SHA-256).
- Offline mode (`T-16`; spec in [`docs/OFFLINE.md`](OFFLINE.md), build tasks `T-17`–`T-24`).
  With no signal, the app keeps computing departures, train positions, trip plans, and stop
  alarms on the device. It uses `bart-math` with the schedule plus the last live delays, and
  labels the results "Estimated". Delays older than 30 minutes are dropped.
  - Rejected: replaying cached server answers, which freeze and would read as fresh.
  - The pages, code, and schedule save automatically. The street map, a smaller zoom-14
    file, saves only when the rider taps "Save offline map".
  - This grew out of the backlog item to cache map tiles.
- Visual review fixes (`T-09`–`T-15`): hid the duplicate mobile waiting `ShareCard` in
  `SyncRoomView`; formatted Train Sync instructions with human station names and 12-hour times;
  sorted `DeparturesView` sidebar summaries by soonest departure; fell back to alert
  descriptions when BART sends generic `"BART.gov Alert"` headers; changed elevator headers to
  sentence case (`"Elevator advisory"`); formatted the mobile `PlanView` summary time in
  12-hour format; and lowered `ScrollReveal` intersection threshold to `0` so tall mobile
  sections never stay hidden before scroll.
- The freshness pill no longer trusts the device clock. It adds the time since a response
  arrived to the server's `ageMs`, so a laptop with its clock 12 hours ahead stopped showing
  "Data 720 min old" next to fresh data.
- Hosting: the backend runs on Northflank's free Sandbox as one always-on instance (US
  Central), built from `main` with the Heroku buildpack. Railway wasn't available, and Fly.io
  costs about $2.19 a month. The buildpack builds only the backend (the root `heroku-build`
  script), because Turbopack won't read the packages the buildpack keeps outside the project
  folder; Node is pinned to 24.x. Raw feed logs are off there (`RAW_LOG_DIR=off`) because
  the container's disk isn't kept. Path rules rebuild it only for backend changes, since each
  restart ends active syncs. Vercel's `NEXT_PUBLIC_API_URL` points at it, so
  https://tidebound-1.vercel.app now shows live data instead of the sample-data preview.
- Two agents now work in parallel, each in its own git worktree on its own branch: Neon
  (Antigravity) and Claude (Claude Code). Each agent lands work by pushing a fast-forward to
  `origin/main` after `pnpm check`, and the maintainer pulls it into the main checkout.
  [`TASKS.md`](../TASKS.md) assigns the work, and
  every agent reads and updates it (AGENTS.md, "Two agents, two worktrees").
- Track 1 (`apps/web` ↔ `apps/backend` live wiring): Added `UpcomingStop` and
  `deriveUpcomingStops` to `@tidebound/bart-math`, exposed `upcomingStops` on
  `GET /v1/trains/:tripId` and `socket.io` `train:position`, and wired all pages,
  departures, planner, alerts, `/map` (10s `GeoJSONSource.setData()` linear tweening),
  browser `StopAlarmMonitor` (Web Audio chime + click-requested Notifications), and
  two-client Train Sync (including quiet `<60s` `ADJUSTED` suppression). `SAMPLE_DATA_ONLY`
  defaults to live mode in dev (`<host>:4000`) and fixture preview in production until
  `NEXT_PUBLIC_API_URL` is configured.
- Track 2 (GTFS refresh + live BART verification): Refreshed `@tidebound/bart-data` to GTFS
  feed v72 (`20260810`–`20270110`) with regenerated `apps/web` network/map geometry; loaded
  `gtfs-realtime-bindings` via `createRequire` for Node 24 ESM execution; normalized legacy
  ETD `"BEIGE"` colors to `"grey"` and dropped benign `"All elevators are in service"`
  banners; and verified live `TripUpdates`, `Alerts`, legacy ETD, and elevator advisories
  against `api.bart.gov`.
- Peak crowded-map check (`T-06`): verified `https://tidebound-1.vercel.app/map` live at 8:10 am
  weekday rush (`56`–`58` trains running, `0` console errors, `0` tween snaps `> 2000 m`, desktop
  and mobile train pickers + follow flow + `7px` lanes alongside shared-track offsets); no retuning
  needed.
- Shared-track map offsets (`T-07`): `apps/web/scripts/shared-track.mjs` derives canonical
  shared corridors from GTFS track shapes, stitches junctions, minimizes crossings, and assigns
  symmetric `offset` properties rendered via MapLibre `line-offset` with 1px gaps (3px pitch
  below zoom 11, 4px above).
- Map crowding: arrows ride in lanes by direction (7px to the right of travel), shrink to 65%
  when zoomed out, and the selected and followed trains draw on top, with the selection ring
  built into the arrow. No train is ever hidden. A tap that lands on several trains opens a
  short list to pick from. Tuned on a weekday 8:15 am snapshot of 51 trains derived offline
  from the timetable.

**2026-12-02**

- The web preview is live at https://tidebound-1.vercel.app (Vercel, with the map tiles on Cloudflare R2),
  still on sample data.
- Train Sync diagram: each rider's name now sits above their own first stop instead of both
  centered in one row, where they overlapped on phones.
- Map on phones: the OpenStreetMap credit rides on top of the sheet instead of under the zoom
  buttons, and hides when the sheet is fully open.
- Home: the network is larger on phones (it now spans the text column). Fixed the sample-data
  bar's text sitting left of center on windows wider than 1200px.
- Map on phones: the bottom sheet now lives inside the map area (fully open, it stops at the
  header instead of sliding under it), opens to 40% of the map by default instead of 46% of
  the screen, and its handle can be dragged. Zoom buttons move to the top right on phones.
- Hosting: the web app goes on Vercel (`.vercel.app` until a domain is bought) and the map
  tiles on Cloudflare R2. It goes public now as a clearly labeled sample-data preview: a
  "Sample data only, not live BART service." bar on every page, and "Sample data" in place of
  the "Live" pill. The backend's host is still open.
- The map extract is trimmed to the maintainer's edges (Point Reyes, Stockton, Morgan Hill,
  Napa): 236 MB to 195 MB. Visitors only download the tiles on screen (about 330 KB for the
  first view), so the file size is a storage cost, not a per-visitor one.
- Map: clicking empty map or the selected train lets go of it (dragging doesn't); the
  furthest zoom-out is now the whole network instead of zoom 8 (which reached Stockton). The
  home headline's leading opens to 72/78 (mobile 48/54) so "guessing" clears "BART".
- Trains are now arrows instead of dots, on the map and the home network: a notched arrow in
  the line color, rotated to the train's bearing, plus a one-line key in the map panel. The
  maintainer said dots didn't read as trains. A plain triangle was ruled out because ▲ is the
  attention signal.
- The self-hosted street map is built: MapLibre 6 + `pmtiles` reading a 236 MB Bay Area
  extract of the Protomaps daily build (zooms 0–15, gitignored, served from
  `apps/web/public/map` in dev), styled from our tokens, with Manrope labels drawn from font
  files through the style's `font-faces` (no glyph build step). Shared-track offsets wait;
  overlapping strokes ship first.
- Home hero gets a "bay glow": one static navy radial gradient (`--hero-glow`, `#0F2B70` dark
  / `#D9E3F7` light) rising behind the network, after the maintainer's Gemini reference. It is
  the only gradient besides the modal scrim. The header is now always solid.
- The theme menu became a one-click Dark/Light toggle with a 500ms crossfade (View
  Transitions API; instant with reduced motion). "Match system" is no longer offered.
- Privacy and Terms drafted from what the code actually stores; the maintainer proofreads
  them before launch.
- `pnpm dev:host` works from phones: `next.config.mjs` allows this machine's LAN addresses
  in `allowedDevOrigins` (Next 16 blocks dev scripts for other hosts, so pages never
  hydrated).
- Scaffolded `@tidebound/bart-ui` (tokens, verbatim disclaimer & signage copy, WCAG AA contrast
  tests, SVG geometry descriptors, and trimmed/icon logo SVGs) and built the transferable
  `@tidebound/web` UI design layer (Next.js 16 App Router, Manrope font, Dark/Light/System
  theme switcher, build-time Douglas–Peucker GTFS network SVG generator, and all pages + OG
  link previews backed by `bart-data` and typed fixtures). Live backend wiring, `upcomingStops`,
  and self-hosted PMTiles integration remain for the next step.
- Figma dropped: design happens in code against [`docs/DESIGN.md`](DESIGN.md), and review uses
  Playwright screenshots.
- The design spec was written. It covers references (Vercel, Tailscale, x.company), a radius
  hierarchy, motion rules, the sync flow proposal, and page layouts.
- Dark is the default theme. A light theme is available through a header toggle,
  stored on the device. In the light theme, line strokes get a 1px grey
  casing because Yellow, Orange, and Grey fail 3:1 on white.
- Logo locked. The maintainer's SVG masters are `docs/design/tidebound-mark.svg` and
  `tidebound-app-icon.svg`: a train front in `#0099CC` and `#FFFF33` strokes on `#090B0E`. The
  lowercase wordmark is "tidebound".
- Home headline set by the maintainer: "Stop guessing your BART commute. Ride smarter with
  Tidebound." The four promises (live arrival math, individual train tracking, delay-proof
  stop alarms, multi-station train syncing) become the home feature tabs.
- Web stop alarm approved: it works while the tab is open, and the background version is
  mobile. It needs `upcomingStops` added to the train payload.
- Sync auto-plans as soon as the second rider joins, with no "Plan" button.
- The map gets a self-hosted street map: a Bay Area OpenStreetMap extract in one PMTiles file
  on our own host, styled from our tokens. A third-party tile service was rejected because it
  would see every visitor's IP address and map position. Where the file is hosted is decided
  with the rest of hosting.
- Added to the spec: link previews (sync cards show only the code, because chat apps cache
  previews on their servers), saved-station editing (reorder, remove with undo, max 10), and
  a `/stations` list (A–Z, or by line in route order derived from data).
- Line colors never carry text (BART's `textColor` pairs fail WCAG AA). Sync signals use
  non-line hues plus shapes: attention `#B4A1FF` ▲, critical `#FF6BB5` ■.

**2026-11-19**

- Added package/API handoff docs (`packages/bart-math/README.md`, `apps/backend/README.md`),
  `.prettierignore` (protecting `generated/`), expanded `.env.example`, and strengthened
  `AGENTS.md` to require updating all context/documentation on any major change or refactor.
- Phase 1c (`apps/backend`) initial implementation built and offline-tested: in-memory
  `SnapshotStore` and `SessionStore` behind interfaces; raw NDJSON feed logging prior to
  decode; GTFS-RT protobuf + legacy ETD/elevator parsers; jittered exponential backoff
  preserving stale snapshots with growing `ageMs` on outage; Zod-validated `/v1` REST API;
  and `socket.io` `sync:<code>` and `train:<tripId>` rooms with automatic `replanSync`
  watching on snapshot updates. Live BART feed verification awaits maintainer go-ahead.
- Phase 1b (`bart-math`) implemented (`05a217a`): uniform `(staticData, overlay, params) → result` API
  over shared `types.ts` / `time.ts` / `index-data.ts` (`WeakMap` index + delay propagation);
  forward/reverse RAPTOR trip planner respecting platform-level transfer rules; monotonic GTFS
  shape projection with a 500m linear fallback for out-of-shape legs (e.g. late-night Yellow
  to Millbrae); Hungarian 1-to-1 matching in `resolveDepartures` for rush-hour bunching;
  per-rider normalized `planSync` / `replanSync` with 3-minute hysteresis and branch-and-bound
  pruning.
- The repo became the durable home for all planning: this file, `docs/plan.html` (source of the
  published plan page), `AGENTS.md`, and the archived original plan. The plan was consolidated
  from "original text plus dated amendments" into this single current document.
- Timeline revised (§2): target is the web app deployed by 2027-01-10, which is also when the
  current GTFS data expires.
- Phase 1c cleanup done early: `docker-compose.yml`, `DATABASE_URL`, and `REDIS_URL` removed.

**2026-09-22 (Phase 1a)**

- The maintainer approved downloading the GTFS feed. The pipeline lives in
  `packages/bart-data/src/pipeline/` (next to its Zod schemas) rather than in a root
  `scripts/` folder.
- GTFS stops turned out to be platform-level, so the planned hand-curated `platforms.json`
  was dropped.
- Fares are taken per rider category straight from the feed and stored in integer cents.
  Bulk files (`timetable.json`, `shapes.json`) are minified; the rest are indented for review.

**2026-08-27**

- Node 24 everywhere (engines, CI, `@types/node`, tsup target).
- Docker can't be installed on the dev machine (Windows 10 21H2), so the backend uses no
  Docker. **Redis removed** (in-memory stores are the production implementation).
  **Postgres removed.**
- **Accounts cut entirely.** Personal data stays on the device only. "Named friends" was
  dropped along with accounts; sharing a code is the permanent pairing model.
- Tracking model: stateless position derivation, `trip_id` as train identity, and
  `resolveDeparture` to match ETD to trips.
- Data strategy: BART's predictions are the primary source, raw snapshots are logged from day
  one, and learned corrections wait for Phase 4. Alerts annotate; TripUpdates actuate.
- Scope: parity with the official app except parking payments. No BART logo, trademarks, or
  map graphic. Privacy policy and ToS are required before launch.
- Design direction and Manrope chosen (§8). The brand kit was made an early, parallel
  workstream.
- Mobile follows the web app. `bart-math` and `bart-data` carry over unchanged.

**2026-08-10**

- Node.js + TypeScript backend (so `bart-math` is shared across all apps). Sync pairing uses
  anonymous share codes. Milestone 1 = Phase 0 + Phase 1.
