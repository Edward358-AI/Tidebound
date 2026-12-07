# @tidebound/web

Next.js App Router web portal for Tidebound, built to [`docs/DESIGN.md`](../../docs/DESIGN.md) on top of [`@tidebound/bart-ui`](../../packages/bart-ui/README.md), [`@tidebound/bart-data`](../../packages/bart-data/README.md), and [`@tidebound/bart-math`](../../packages/bart-math/README.md).

## Current scope (live-wired web portal)

`apps/web` implements the full design system (desktop `>= 768px` plus the streamlined `< 768px` native-style mobile layout with `BottomSheet` drawers shared with the Phase 3 Expo app spec), pages, motion choreography, light/dark themes, Open Graph link previews, targeted itinerary alert filtering (`filterRelevantItineraryWarnings` in `src/lib/format.ts`), and interactive client preferences backed by `@tidebound/bart-data`, `@tidebound/bart-math`, and live `apps/backend` REST + `socket.io` integration (`src/lib/api.ts`, `src/lib/realtime.ts`, `src/lib/live-data.tsx`, `src/components/shell/StopAlarmMonitor.tsx`). The map (`/map`) renders a live MapLibre map over our self-hosted street tiles (below) with forward track-snapped dead-reckoning and 1.5-second poll-correction blending over `GeoJSONSource.setData()`.

By default, `SAMPLE_DATA_ONLY` (`src/lib/sample-mode.ts`) is `false` in development (connecting to `NEXT_PUBLIC_API_URL` or `<protocol>//<hostname>:4000`) and `true` in static production builds unless `NEXT_PUBLIC_API_URL` is configured (or `NEXT_PUBLIC_SAMPLE_DATA=true` is set).

## Commands

```bash
pnpm --filter @tidebound/web dev               # run Next.js dev server on http://localhost:3000
pnpm --filter @tidebound/web dev:host          # run Next.js dev server bound to 0.0.0.0:3000 (LAN-accessible)
pnpm --filter @tidebound/web generate:network  # regenerate the network SVG paths and map geometry from bart-data
pnpm --filter @tidebound/web build             # generate network SVG + run next build
pnpm --filter @tidebound/web start             # serve production Next.js build
pnpm --filter @tidebound/web lint              # eslint .
pnpm --filter @tidebound/web typecheck         # tsc --noEmit
pnpm --filter @tidebound/web test              # run Vitest unit & jsdom hook/provider tests
pnpm test:e2e                                  # from repo root: build @tidebound/web with NEXT_PUBLIC_API_URL and run Playwright Chromium + WebKit E2E
```

## Testing (`Vitest` & `Playwright`)

- **Provider, hook & view-model tests (`jsdom` per file):** `src/lib/live-data.test.tsx`, `src/components/shell/StopAlarmMonitor.test.tsx`, `src/lib/use-sync-room.test.tsx`, and `src/lib/sync-sim-ui.test.ts` (Layer-1 Train Sync view-model invariants + `MergeDiagram`/`RiderList` smoke renders over [`src/lib/sync-view-model.ts`](src/lib/sync-view-model.ts)) opt into `// @vitest-environment jsdom` via per-file docblocks. `vitest.config.ts` intentionally stays on the Node environment by default so pure math/logic tests run without DOM overhead and without picking up root `e2e/` Playwright specs.
- **Browser E2E (`pnpm test:e2e`):** [`scripts/run-e2e.mjs`](../../scripts/run-e2e.mjs) builds `@tidebound/web` with `NEXT_PUBLIC_API_URL=http://127.0.0.1:4399` (respecting `E2E_API_PORT` / `E2E_WEB_PORT`, or `E2E_SKIP_BUILD=1` to reuse an existing build) and runs [`e2e/`](../../e2e/) across `Desktop Chrome` (`1280x800`), `Mobile Chrome` (`390x844`), `Mobile Safari` (WebKit `390x844`), and `Mobile Narrow` (`360x740`, running [`e2e/mobile-layout.spec.ts`](../../e2e/mobile-layout.spec.ts) + [`e2e/layout-audit.ts`](../../e2e/layout-audit.ts)) against [`e2e/backend-server.ts`](../../e2e/backend-server.ts) (including fast-forwarded Train Sync journeys in [`e2e/train-sync-sim.spec.ts`](../../e2e/train-sync-sim.spec.ts) via `POST /__sim/tick` and `/__sim/reset`) + `next start` (requires one-time `pnpm exec playwright install chromium webkit`). Remember that Next.js inlines `NEXT_PUBLIC_API_URL` at build time (falling back to `SAMPLE_DATA_ONLY = true` when unset), so `pnpm check`'s default build cannot be reused for live E2E without building with `NEXT_PUBLIC_API_URL` set.
- **Server-clock alignment:** [`use-sync-room.ts`](src/lib/use-sync-room.ts) and [`sync-storage.ts`](src/lib/sync-storage.ts) derive timestamps from `serverNowMs()` rather than raw `Date.now()` so UI countdowns and credential TTLs follow simulated or skewed server clocks cleanly.

## Architecture & production transfer path

- **Static BART lookups:** Station metadata, rail line colors, fares (`@tidebound/bart-math`), and `/stations` line order/timetables come straight from `@tidebound/bart-data`. Heavy timetable derivation stays server-side in `src/lib/bart-timetable.ts`.
- **Network SVG & shared-track generator:** `scripts/generate-network.mjs` runs Douglas–Peucker simplification over `@tidebound/bart-data` track shapes to write compact SVG paths + matching lat/lng projection bounds (`src/generated/network-data.ts`), and delegates to `scripts/shared-track.mjs` to derive canonical shared-track corridors and symmetric line offsets into `src/generated/map-geo.ts`.
- **Live API & `socket.io` client (`src/lib/api.ts`, `src/lib/realtime.ts`, `src/lib/live-data.tsx`, `src/components/shell/StopAlarmMonitor.tsx`):** Polls `/v1/alerts` (60s), `/v1/departures/:station` (15s), and `/v1/trains` (10s) with `document.hidden` pause/resume and 300ms delayed loading placeholders; streams `train:position` and `sync:*` updates over one ref-counted `socket.io-client` connection per tab; drives Train Sync v2 (`/sync`, `/sync/[code]`) with pre-flight checks & join previews, 3–5 rider Host controls (`riderToken`, kick, lock, succession, destination requests), live check-ins (`Boarded`/`Missed`/`Arrived`/post-transfer `Missed stop`, Host nudge, offline queue `src/lib/sync-progress-queue.ts`), readiness chips, Car Picker, and Return Sync; and runs delay-tracking browser Stop Alarms with Web Audio chime and background alerts managed in `/settings`.
- **Settings, upcoming strip & compact mobile banners:** Dedicated `/settings` page (`src/components/pages/SettingsView.tsx`, reachable via gear icon `< 1024px` or `"Settings"` nav link `>= 1024px`) centralizing background notification toggles (`Background alerts` + 3 categories wired to `syncCategories`), appearance & transit defaults (`theme`, `fareCategory`, `defaultAlarmLeadMin`, Home guide), offline map download controls, and `TB1:` Base64 preference export/import (`src/lib/settings-transfer.ts`, excluding ephemeral tokens and caches). The `/` dashboard surfaces active Stop Alarms and Train Syncs in a top Upcoming strip (`HomeView.tsx`), while mobile `< 768px` collapses `LineStatusStrip` and `AdvisoryBar` into compact single-line bars.
- **Map & Sync positioning (`src/components/transit/MapCanvas.tsx`, `src/components/shell/PersistentMapHost.tsx`, `src/lib/map-style.ts`, [`docs/SYNC-MAP.md`](../../docs/SYNC-MAP.md)):** MapLibre 6 + `pmtiles` behind `MapCanvasProps`, kept alive across client-side route switches once `/map` is visited via `PersistentMapProvider` (`src/app/layout.tsx`) + `PersistentMapSlot` (`src/app/map/page.tsx`)—reparenting one DOM host into `/map`'s `<main>` slot when active and parking it invisibly (`inert`, `useLiveTrains`/`useLiveTrainDetail` paused, `rAF` tweening paused) off `/map`, with wake-snap + resize on return. `buildMapStyle()` is a pure, tested function that filters the `@protomaps/basemaps` layers to land, water, roads, and labels, recolors them from `bart-ui` tokens, and draws offset BART corridors (1px gaps via `line-offset`), stations, and trains from `src/generated/map-geo.ts` (written by `generate-network.mjs`). `deriveMapSyncHighlight` drives both the canvas and `MapView.tsx` detail cards/chips: unboarded or pre-`"Leaving"` riders stay pinned at their station while target trains show highlighted arrows without duplicate text pills, bypass line filters (`visibleTrains`), and keep early arrivals pinned until `COMPLETED`. Train markers extrapolate forward along `StitchedTrack` (`speedMps`, `computedAtMs`, clamped at `12 s` and `nextStationId`) with a 1.5-second ease-out correction blend via `GeoJSONSource.setData()`, snapping immediately on >2 km jumps, terminus reversals, reduced motion, hidden tabs, or tab wake / >15 s snapshot gaps (with a 350 ms `0.25 -> 1.0` layer micro-fade on wake). Labels use the Manrope TTFs in `public/map/fonts` through the style's `font-faces`. `scripts/copy-map-worker.mjs` copies MapLibre's worker into `public/map` on dev and build (gitignored), because bundling breaks the URL MapLibre would load it from.
- **Analytics (`src/components/shell/WebAnalytics.tsx`, `src/lib/analytics.ts`):** Cookie-free Vercel Web Analytics (`@vercel/analytics/next`) mounted in `src/app/layout.tsx`, with `sanitizeAnalyticsEvent` redacting `/sync/<code>` share codes to `/sync/[code]` before events leave the browser and `public/sw.js` bypassing `/_vercel/*`.

## Map tiles

The street map reads `public/map/bay-area.pmtiles` (195 MB, gitignored). Without it, the map still draws BART on a blank ground. To make it, get the `pmtiles` CLI from [protomaps/go-pmtiles releases](https://github.com/protomaps/go-pmtiles/releases), pick a recent daily build from `https://build.protomaps.com/` (named `YYYYMMDD.pmtiles`), and run from `apps/web`:

```bash
pmtiles extract https://build.protomaps.com/20261202.pmtiles public/map/bay-area.pmtiles --bbox=-123.03,37.10,-121.25,38.32 --maxzoom=15
```

Add `--dry-run` first to see the size. If you change the box, update `MAP_TILE_BOUNDS` in `src/lib/map-style.ts` to match. Refresh a few times a year, since streets change slowly, and re-upload the file to R2 (below) each time.

For offline map caching (`docs/OFFLINE.md` §4.6, `T-22` / `T-23`), cut the smaller zoom-`0–14` archive (43.7 MB, covering every BART station + 2 km) from `bay-area.pmtiles`:

```bash
pmtiles extract public/map/bay-area.pmtiles public/map/bay-area-offline.pmtiles --bbox=-122.4916,37.3505,-121.7576,38.0369 --maxzoom=14
```

## Deploy (Vercel + Cloudflare R2)

The site runs on Vercel at https://tidebound.org. The tile file is too big for git, so it lives on Cloudflare R2, which serves the byte ranges MapLibre asks for and doesn't charge for bandwidth. Until the app reads live data, every page shows a "Sample data only" bar (`SAMPLE_DATA_ONLY` in `src/lib/sample-mode.ts`).

**Map tiles on R2:**

1. Create an R2 bucket and upload `public/map/bay-area.pmtiles` (the dashboard takes files up to 300 MB) and `public/map/bay-area-offline.pmtiles` (43.7 MB). If the dashboard upload stalls, `npx wrangler r2 object put <bucket>/bay-area.pmtiles --file public/map/bay-area.pmtiles --remote` does the same; add `--cache-control "public, max-age=2592000"` so browsers keep the tiles they've loaded.
2. In the bucket's settings, turn on the public development URL (`https://pub-<id>.r2.dev`). It's rate-limited.
3. Add this CORS policy, with the site's real address:

   ```json
   [
     {
       "AllowedOrigins": ["https://<project>.vercel.app"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["range", "if-match"],
       "ExposeHeaders": ["etag"],
       "MaxAgeSeconds": 3000
     }
   ]
   ```

**Web app on Vercel:**

1. Import the GitHub repo (`apps/web` must be committed and pushed first). Name the project `tidebound`, not `bart-...`: the address must not suggest BART runs the site. Set the Root Directory to `apps/web`; the preset becomes Next.js. Leave the build, output, and install commands on their defaults (the build runs `pnpm run build` in `apps/web`, which also writes the network data and copies the map worker), and keep "Include files outside the root directory" on, since the build reads `packages/bart-data`. Node 24 comes from `engines` in `package.json`.
   Don't use "Import .env": the repo's `.env` holds the backend's `BART_API_KEY`, which must never reach Vercel.
2. Add the environment variables `NEXT_PUBLIC_MAP_TILES_URL` = `https://pub-<id>.r2.dev/bay-area.pmtiles` and `NEXT_PUBLIC_MAP_OFFLINE_TILES_URL` = `https://pub-<id>.r2.dev/bay-area-offline.pmtiles`. Once there's a custom domain, also set `NEXT_PUBLIC_SITE_URL` to it; until then, link previews use the Vercel production address.
3. Deploy. Every push to `main` redeploys. The web app needs no secrets. Until the tiles are on R2, the map draws BART lines on a blank ground.

## Train Sync demo fixture codes

Visit `/sync` or navigate directly to `/sync/[code]` to inspect every state in `docs/DESIGN.md` §10.8 & §11.2:

| Code     | State           | Diagram / scenario                                        |
| -------- | --------------- | --------------------------------------------------------- |
| `K7P4M2` | `SYNC_OK`       | Two riders meeting at Bay Fair (`nexus-board`)            |
| `S6M2T4` | `SYNC_OK`       | Rider B boards Rider A's train (`same-train`)             |
| `N3X8M1` | `SYNC_OK`       | Meeting at Bay Fair with wait labels (`nexus-meet`)       |
| `A4D9R3` | `ADJUSTED`      | Delay shift showing changed-value underline               |
| `B2K7X5` | `BROKEN`        | Missed connection at Bay Fair with replacement plan       |
| `W8T2N9` | `WAITING`       | Single rider waiting for friend with prominent share card |
| `EXPIRE` | Expired/unknown | Expired share code fallback screen                        |
