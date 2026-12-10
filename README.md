# Tidebound

An unofficial utility and sync app for BART (Bay Area Rapid Transit): trip planning, fares,
timetables, live departures, a live train map, service alerts, and multiplayer **Train Sync**.
Train Sync builds coordinated itineraries so two riders from different origins end up on the
same train.

> **Disclaimer** — This app uses live BART API data to calculate the math for your commute.
> While we update every 10 seconds, transit is unpredictable. Always trust the physical
> platform signs, and when in doubt, cross-reference with official BART channels.

Tidebound is not affiliated with or endorsed by BART.

**Live app:** [tidebound.org](https://tidebound.org) · **Plan, status, and decisions:** [`docs/PLAN.md`](docs/PLAN.md) · **Design spec:**
[`docs/DESIGN.md`](docs/DESIGN.md) · **Contributing as an agent:** [`AGENTS.md`](AGENTS.md)

## Monorepo layout

```
apps/
  backend/        Node.js API + realtime engine (Express, socket.io); single process, no external services (see apps/backend/README.md)
  web/            Next.js web portal wired to apps/backend REST + socket.io (see apps/web/README.md)
  mobile/         React Native (Expo) app                     (Phase 3)
packages/
  bart-config/    Shared tsconfig, ESLint, and Prettier configuration
  bart-data/      GTFS pipeline + generated static BART data (see packages/bart-data/README.md)
  bart-math/      Pure transit logic: fares, trip planner, train positions, sync (see packages/bart-math/README.md)
  bart-ui/        Platform-neutral brand tokens, signage copy, and logo SVG assets (see packages/bart-ui/README.md)
scripts/
  worktree.mjs    Sets up an agent's git worktree beside the main checkout (see AGENTS.md)
TASKS.md          Who is doing what right now; every agent reads and updates it
```

All transit math lives in `@tidebound/bart-math` as pure, deterministic functions
(`(static data, realtime snapshot, params) => result`), so the backend, web, and mobile
clients share a single implementation.

## Prerequisites

- Node.js 26+
- pnpm 10 (`corepack enable` or `npm install -g pnpm`)

No database, Redis, or Docker is needed. The backend runs as a single process.

## Getting started

```bash
pnpm install
cp .env.example .env   # demo BART API key works for development
pnpm check             # lint + typecheck + test + build
pnpm dev
```

## Workspace commands

| Command             | What it does                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`          | Run every app's dev server via Turborepo                                                                       |
| `pnpm dev:host`     | Run `@tidebound/web` dev server bound to `0.0.0.0:3000` (LAN-accessible)                                       |
| `pnpm build`        | Build all packages/apps                                                                                        |
| `pnpm test`         | Run all Vitest suites                                                                                          |
| `pnpm lint`         | ESLint across the workspace                                                                                    |
| `pnpm typecheck`    | `tsc --noEmit` across the workspace                                                                            |
| `pnpm check`        | lint + typecheck + test + build (CI mirror)                                                                    |
| `pnpm format`       | Prettier write                                                                                                 |
| `pnpm refresh-data` | Download BART's GTFS feed and regenerate `bart-data` (a daily GitHub job does this when BART posts a new file) |
| `pnpm --filter @tidebound/bart-data calibrate-profiles` | Offline Pass A/B compiler generating `segment-profiles.json` from local NDJSON logs and `.gpx`/`.json` traces (`--traces`, `--align-logs`) |

## Data sources

- BART GTFS static (`bart.gov/dev/schedules/google_transit.zip`): stations, platforms,
  timetable, fares, track shapes. Ingested into `packages/bart-data/generated/`.
- BART GTFS-RT: TripUpdates + ServiceAlerts. BART publishes no VehiclePositions feed, so live
  train locations are derived from TripUpdates.
- BART Legacy API (`api.bart.gov`): real-time departures (ETD) with platform numbers.

The backend polls BART once every 10 seconds and fans out to clients; clients never hit BART
APIs directly.

## Roadmap

- [x] **Phase 0** — monorepo scaffold (Turborepo, shared configs, CI)
- [x] **Phase 1** — `bart-data` pipeline ✅ (BART's `_v04` schedule file), `bart-math` core ✅, `apps/backend` polling engine + REST + `socket.io` sync ✅ _(verified against live BART feeds)_
- [ ] **Phase 2** — web portal (`bart-ui` ✅ + `apps/web` wired to `apps/backend` REST + `socket.io` ✅ + self-hosted street map ✅ + live at [tidebound.org](https://tidebound.org) ✅ + backend on Northflank ✅ + offline mode ✅ + Train Sync v2 `T-50`–`T-53` ✅ + high-accuracy train tracking Layers 1–2 `T-40`/`T-56` on `neon`; ride verification pending, see [`docs/OFFLINE.md`](docs/OFFLINE.md) and [`docs/TRAIN-TRACKING.md`](docs/TRAIN-TRACKING.md))
- [ ] **Phase 3** — mobile app (background geofencing, automated sync, push)
- [ ] **Phase 4** — optimization (field tuning, learned data from logged feeds)

## License

[GPL-3.0](LICENSE)
