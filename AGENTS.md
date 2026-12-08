# Agent guide — Tidebound

Read this first, then [`TASKS.md`](TASKS.md) and [`docs/PLAN.md`](docs/PLAN.md). The plan is
the source of truth for scope, architecture, status, next actions, and the decision log.
TASKS.md says who is doing what right now. This file covers how to work in the repo.

## What this is

Tidebound is an unofficial BART transit app (trip planner, fares, live departures, train map,
alerts) whose flagship feature is **Train Sync**: two riders from different stations end up on
the same train, with live re-planning when delays happen. It's a Turborepo + pnpm monorepo in
TypeScript. One maintainer works on it with AI coding agents.

## Where things stand

See **PLAN.md §1 (Status)** for the current state. In short: Phases 0, 1a (`bart-data`, on BART's `google_transit_20260810-20270108_v04.zip`, service through `2027-01-10`, plus `segment-profiles.json` and Pass A/B `calibrate-profiles` `T-56`), 1b
(`bart-math` including `deriveUpcomingStops`, `deriveDisruptions`, `deriveLineHealth` `T-39`, `diagnoseSyncAvailability`, `lockedTrip`, `sync-progress`, `active-trip`, `ride-log`, and `kinematics.ts` ATO/curvature tracking + ETD berth pin + padding compensation `T-40`/`T-56`), 1c (`apps/backend`, verified against live BART GTFS-RT & legacy feeds, with `DisruptionWatcher` on `/v1/trains`, `lineHealth` on `/v1/alerts`, `etdPinnedStations`/`observedDepartures`, stuck-`"Leaving"` `Held` detection, Web Push arrival + `T-10m` boarding alarms, and Train Sync v2 4-rider Host/check-in engine), `packages/bart-ui`, and `apps/web` (built to [`docs/DESIGN.md`](docs/DESIGN.md) with live `apps/backend` REST + `socket.io` wiring, shared-track map offsets, forward dead-reckoning & tab-wake snap/fade `T-40`, visual-review fixes `T-09`–`T-15`, `StopAlarmMonitor`, map disruptions `T-29`, Line Health strip `T-39`, schematic line strip `T-42`, offline mode `T-17`–`T-23`, Train Sync v2 Slices A–D, and Guided Active Trip `/trip` + on-device Ride Logbook `/plan/logbook`) are complete. Remaining for Phase 2 launch:

- the maintainer's final read of the Privacy / Terms copy before public launch (plus ongoing work in `TASKS.md`).

Offline mode is specified in [`docs/OFFLINE.md`](docs/OFFLINE.md) and split into T-17 to T-24.

Both halves are live: the web app at https://tidebound.org (Vercel, map tiles on
Cloudflare R2) and `apps/backend` on Northflank, which Vercel's `NEXT_PUBLIC_API_URL` points
at. The backend's deploy settings are in [`apps/backend/README.md`](apps/backend/README.md).
When a persistent volume is mounted at `/data` (`STATE_DIR`), active 4h-TTL Train Syncs and
Web Push registrations survive routine backend restarts.

## Repo map

| Path                     | What it is                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/bart-config`   | Shared tsconfig (strict), ESLint flat config, Prettier                                                                                                                                                                      |
| `packages/bart-data`     | GTFS refresh pipeline (`src/pipeline/`), Zod schemas (`src/schemas.ts`), checked-in dataset (`generated/`). See its [README](packages/bart-data/README.md)                                                                  |
| `packages/bart-math`     | Pure transit logic (fares, RAPTOR trip planner, train positions, ETD resolution, Train Sync). See its [README](packages/bart-math/README.md)                                                                                |
| `packages/bart-ui`       | Platform-neutral brand tokens (`tokens.css` / `tokens.ts`), signage copy/disclaimer (`copy.ts`), and optimized logo SVGs (`assets/`). See its [README](packages/bart-ui/README.md)                                          |
| `apps/backend`           | Express 5 + `socket.io` API, 10s/60s BART poller, raw NDJSON logger, in-memory stores, `src/sync-sim/` Layer 0 harness, and dev-only `src/dev.ts` hook for untracked `.bart-sim/`. See its [README](apps/backend/README.md) |
| `apps/web`               | Next.js 16 App Router web portal wired to `apps/backend` REST + `socket.io` (with sample-data fallback when `NEXT_PUBLIC_API_URL` is unset in prod). See its [README](apps/web/README.md)                                   |
| `docs/PLAN.md`           | The plan (canonical)                                                                                                                                                                                                        |
| `docs/plan.html`         | The maintainer's published plan page; must render the same content as PLAN.md                                                                                                                                               |
| `docs/DESIGN.md`         | Web design spec: tokens, motion, components, page layouts, copy. Build UI to this; there is no Figma                                                                                                                        |
| `docs/OFFLINE.md`        | Offline mode spec: what works with no signal, the estimates computed on the device, and the saved street map                                                                                                                |
| `docs/REAL-WORLD.md`     | Checklist of what only real BART, phones, or riders can confirm; add a check whenever you build something that depends on them                                                                                              |
| `docs/DISRUPTIONS.md`    | Map disruptions spec (T-29): closed and delayed stretches, minutes badges, elevator badges, and the backend watcher                                                                                                         |
| `docs/TRAIN-TRACKING.md` | 3-layer train tracking spec (Layers 1–2 `T-40`/`T-56` implemented: ATO/curvature speed profiles, dwell modeling, forward dead-reckoning, offline Pass A/B calibration; Layer 3 `T-57` future Phase 3/4 GPS assist)          |
| `docs/sync-rework.md`    | Train Sync v2 spec (T-50–T-53): pre-flight checks, 4-rider Host controls, live check-ins, went-dark recovery, readiness chips, car picker, and return sync                                                                  |
| `docs/SYNC-MAP.md`       | Live `/map?sync=<CODE>` & bidirectional Train Sync ↔ map deep-link integration spec                                                                                                                                           |
| `docs/ACTIVE-TRIP.md`    | Guided Active Trip (`/trip`), `T-10m` boarding push extension, `/map` active-trip highlight, and local Ride Logbook (`/plan/logbook`) spec                                                                                     |
| `docs/design/`           | Locked logo vector masters (`tidebound-mark.svg` transparent, `tidebound-app-icon.svg` on `#090B0E`). Shipped/optimized copies go in `bart-ui/assets/`                                                                      |

## Two agents, two worktrees

Two AI agents work on Tidebound at the same time, each in its own git worktree, so neither
edits files the other has open:

| Who                  | Folder              | Branch   | Web port | API port |
| -------------------- | ------------------- | -------- | -------- | -------- |
| Maintainer           | `Tidebound/`        | `main`   | 3000     | 4000     |
| Neon (Antigravity)   | `Tidebound-neon/`   | `neon`   | 3100     | 4100     |
| Claude (Claude Code) | `Tidebound-claude/` | `claude` | 3200     | 4200     |

- **Read [`TASKS.md`](TASKS.md) at the start of every session, and keep it current** as you
  claim, block, and finish tasks; its top section says how. When the maintainer directly asks you
  to write a spec file, add **one** streamlined task to `TASKS.md` linking to it (e.g.,
  `Implement <feature> — see docs/<SPEC>.md` / `Finish docs/<SPEC>.md`) instead of splitting or
  copying the spec's details into multiple task rows.
- **Work only in your own worktree,** and run git only there. Never edit or run git in the
  other agent's worktree or in the main checkout. The main checkout belongs to the
  maintainer, who runs `git pull` there to get what has landed.
- **`origin/main` is where work lands.** Base your branch on it, never on the local `main`
  branch, which only moves when the maintainer pulls.
- **Claude Code sessions start in the main checkout.** Switch into `../Tidebound-claude`
  with `EnterWorktree` (its `path` option) before doing anything else.
- **Setting up a worktree:** `node scripts/worktree.mjs <name> <web port> <api port>`. It adds
  the worktree beside the main checkout on branch `<name>` from `origin/main`, copies `.env`
  with the API port, points the web app at that port in `apps/web/.env.local`, links the map
  tile file, and runs `pnpm install`. Before starting a dev server (for testing or review), check
  whether your worktree port (`3100` / `3200`) is already running—if a dev server is already
  running on your checkout, access and reuse that one (`http://localhost:<web port>`) instead of
  starting a new one or restarting it; otherwise start it with
  `pnpm --filter @tidebound/web dev --port <web port>`. Never stop or restart running web or
  backend servers without the maintainer's explicit permission (they run in dedicated PowerShell
  windows that only the maintainer restarts).
- **Landing work,** all from your own worktree:
  1. Commit your changes on your own worktree branch (`neon` / `claude`).
  2. Run `pnpm check` (covering `apps/web` jsdom provider/hook tests and `apps/backend` real-feed replay tests). Whenever your change touches routing/math, polling/offline, the Service Worker, Train Sync, or core UI flows, also run `pnpm test:e2e` for Playwright Chromium & WebKit browser/SW/socket/mobile-layout E2E. Both must be green.
  3. **Wait for the maintainer to review before pushing to `origin/main`** (unless the maintainer
     explicitly asks you to push, or for a standalone `TASKS.md`-only claim commit). If your
     change affects the web app, leave the worktree dev server running on your port (`3100` /
     `3200`)—or start it only if nothing is listening there yet—so the maintainer can preview it
     before approving the push.
  4. Once approved, run `git fetch origin && git rebase origin/main`, re-run `pnpm check` if
     anything changed during rebase, and run `git push origin HEAD:main`. GitHub only accepts a
     fast-forward, so if the other agent landed first, the push is rejected; repeat this step.

## Commands

```bash
pnpm install
node scripts/worktree.mjs <name> <web port> <api port>   # set up an agent's worktree
pnpm check          # lint + typecheck + test + build across the workspace (what CI runs)
pnpm test           # tests only
pnpm test:e2e       # builds @tidebound/web with NEXT_PUBLIC_API_URL=http://127.0.0.1:4399 and runs Playwright Chromium & WebKit across Desktop, Mobile Chrome, Mobile Safari, and Mobile Narrow (360x740), including time-traveled Train Sync journeys via `POST /__sim/tick` / `/__sim/reset` (offline, no live BART; one-time `pnpm exec playwright install chromium webkit`)
pnpm refresh-data   # re-download BART GTFS and regenerate packages/bart-data/generated (network!)
pnpm --filter @tidebound/bart-data refresh -- --from-file path/to/google_transit.zip   # offline
pnpm --filter @tidebound/bart-data check-schedule   # which file BART's link points to (network!)
pnpm --filter @tidebound/bart-data calibrate-profiles [-- --traces path/to/traces --align-logs]   # compile segment-profiles.json from local logs/traces
```

## Working agreements

1. **Ask before touching BART's live services.** That includes `pnpm refresh-data`, the legacy
   API, and GTFS-RT. Get the maintainer's go-ahead first. Tests never touch the network;
   they run against the checked-in dataset and synthetic fixtures. Installing npm packages
   is fine. One standing exception: the daily `Refresh schedule` GitHub job
   (`.github/workflows/refresh-schedule.yml`) checks BART's schedule link and, when BART
   posts a new file, refreshes the data and lands it on `main` by itself.
2. **Never use BART's logo, trademarks, or official map graphic.** The app is unofficial.
3. **No personal data on the server, no accounts, no database.** User preferences stay on the
   device. Don't add Postgres, Redis, Docker, or auth. The dev machine can't run Docker, and
   the architecture deliberately has no infrastructure (PLAN.md §4).
4. **All transit logic goes in `bart-math` as pure functions**
   `(staticData, overlay, params) → result`. The backend and clients stay thin. Derive stations,
   transfers, and lines from data; never hard-code them.
5. **Never hand-edit `packages/bart-data/generated/*.json`.** Change the pipeline and
   regenerate. Validation runs before any file is written, so a bad feed can't land.
6. **`pnpm check` (plus `pnpm test:e2e` on major changes) must be green and the maintainer must review before pushing to `main`.**
   Run the full test-hardening suite (`pnpm check` covering `apps/web` jsdom provider/hook tests and `apps/backend` real-feed replay tests, plus `pnpm test:e2e` for Playwright Chromium & WebKit browser/SW/socket/mobile-layout E2E) after major codebase changes (routing/math, polling/offline, Service Worker, Train Sync, or core UI flows).
   Commit freely on your own branch in your worktree, but **do not run `git push origin HEAD:main`
   until the maintainer reviews and approves** (the only exception is a standalone
   `TASKS.md`-only claim commit when your branch has nothing else waiting to land). Once
   approved, push a fast-forward to `origin/main` (see "Two agents, two worktrees"). There are
   no pull requests. Commit subjects follow the pattern `Phase 2: <what>`. Commits by Neon
   (Antigravity) end with `Co-Authored-By: Google Antigravity <noreply@google.com>`. Don't commit
   `.env` (it holds the real `BART_API_KEY`).
7. **Keep all context and documentation current.** Whenever you finish a phase, make a
   major feature change, add/modify APIs or socket events, fix a non-trivial bug, or refactor
   architecture/files, update **every affected doc in the same commit** so a cold-start agent
   can pick up seamlessly:
   - `docs/PLAN.md` (§1 status, the relevant section, and §12 decision log) and
     `docs/plan.html` (must render the exact same content). Claude sessions running as the
     maintainer should also republish `docs/plan.html` to the existing plan artifact (its URL
     is in the maintainer's local Claude memory) rather than creating a new one.
   - `AGENTS.md` (status summary, repo map, commands, environment gotchas) and `README.md`
     (layout, roadmap, commands).
   - Relevant package/app READMEs (`packages/bart-data/README.md`,
     `packages/bart-math/README.md`, `apps/backend/README.md`) and `.env.example` whenever
     public exports, REST endpoints, WebSocket events, or env vars change.
8. **Ask the maintainer for product, design, and scope decisions** rather than guessing. That
   includes the open sync-flow UX, the logo, hosting choices, and timeline changes.
9. **Set goals and write tests before implementation.** Before editing implementation code for
   a feature or bug fix, define concrete goals (exact behavior and acceptance criteria) and
   write failing `*.test.ts` tests first so tests establish the contract and verify completion.
10. **One spec file = one task row in `TASKS.md`.** Whenever you are directly prompted to write a
    spec file, add a single entry to `TASKS.md` linking to that file (`see <spec file>` / `finish
<spec file>`). Do not duplicate spec details or break a spec into multiple `TASKS.md` rows.
11. **Never restart or kill running servers without the maintainer's permission.** The web and
    backend servers run in dedicated PowerShell windows that only the maintainer should restart.
    If a change requires a server restart (for example, backend code or env changes), ask the
    maintainer instead of stopping or restarting the process yourself.

## Conventions

- ESM everywhere. TypeScript strict with `noUncheckedIndexedAccess` and
  `verbatimModuleSyntax` (use `import type`). Workspace packages export TypeScript source
  directly; the backend's tsup bundles them.
- Zod schemas are the single source of truth for data shapes. Types come from `z.infer`.
- **Money:** integer cents. **Times:** seconds since midnight of the service day; values can
  exceed 86,400 for post-midnight trips. **Dates:** GTFS `YYYYMMDD` strings.
- Tests: Vitest, colocated as `*.test.ts`. Data-dependent tests should assert invariants
  ("every trip's platforms resolve"), not snapshot specific trips that a feed refresh would
  change.
- Comments explain constraints the code can't show. Match the existing density.

## Environment gotchas

- The dev machine runs **Windows 10 + PowerShell**, Node 24, and pnpm 10. Git warns that CRLF
  will replace LF; that's harmless.
- If `turbo` fails on Windows with `Unable to find package manager binary` due to a malformed
  system `PATH` entry ahead of npm's global bin, prepend `$env:APPDATA\npm` first:
  `$env:PATH = "$env:APPDATA\npm;$env:PATH"; pnpm check`.
- Testing on a phone: `pnpm dev:host`, then open `http://<this PC's IP>:3000`, or use
  Tailscale Serve (`**.ts.net`) in front of ports `3000` / `3100` / `3200`. `apps/web/next.config.mjs`
  allows the machine's LAN IPs (read at startup) plus `**.ts.net` in `allowedDevOrigins`;
  restart the dev server after switching networks, or the page loads but never becomes interactive.
- `.gitignore` excludes `logs/`, `*.pmtiles`, and `.bart-sim/` (local git-untracked Layer 3 BART Day Simulator served at `http://localhost:4100/__sim` via `apps/backend/src/dev.ts`, never bundled into production `dist/index.js`).
- `.prettierignore` excludes `packages/bart-data/generated/` and `logs/` so `pnpm format`
  never rewrites generated dataset files.
- Windows PowerShell 5.1's `Set-Content`/`Out-File` add a UTF-8 BOM. Don't rewrite JSON or
  `package.json` files with them; use the editor tools or a BOM-free writer.
- `.env` (gitignored) holds the maintainer's registered `BART_API_KEY`. `.env.example` has the
  public demo key and optional backend config vars.
- Each worktree has its own gitignored `node_modules`, `.env`, `apps/web/.env.local`, and map
  tile link, which `scripts/worktree.mjs` sets up. Installs are quick because pnpm's package
  store is shared.
