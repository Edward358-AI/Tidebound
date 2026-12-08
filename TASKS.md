# Tasks

Who is doing what right now. [`docs/PLAN.md`](docs/PLAN.md) says what Tidebound needs and why;
this file splits it into tasks and assigns them. [`AGENTS.md`](AGENTS.md) covers how to work
in the repo, including the worktree each agent works in.

## How to use this file

- **Read it at the start of every session**, right after AGENTS.md. Carry on with your
  `In progress` task if you have one; otherwise take the first `Open` task assigned to you.
- **Edit it in your own worktree,** like any other file, and land it the way AGENTS.md
  describes. Before reading it, run `git fetch origin` and `git rebase origin/main` (or read
  `git show origin/main:TASKS.md`), so you see the other agent's latest claims.
- **Claim before you start:** set the status to `In progress`, commit only this file
  (`Tasks: claim T-06`), and push it right away (`TASKS.md`-only claims are the one exception
  that doesn't wait for review) so the other agent sees it. Claim when your branch has nothing
  else waiting to land, so the claim doesn't carry half-done work with it. Notes, blocks, and
  finishes can ride along with your next landing.
- **Only touch your own tasks.** To take an unassigned task, put your name in Owner as you
  claim it. Don't take another agent's task; add a note to it, or ask the maintainer. If both
  agents' edits to this file collide during a rebase, keep both.
- **Owners:**
  - `Neon`: Antigravity.
  - `Claude`: Claude Code, Opus.
  - `Maintainer`: decisions, accounts, secrets, and anything that costs money or publishes.
- **Statuses:** `Open`, `In progress`, `Blocked` (say on what), and `Done`.
- **When you finish:** run `pnpm check`, update `PLAN.md` as `AGENTS.md` rule 7 says, commit on
  your own worktree branch, and stop for the maintainer to review before pushing to `origin/main`
  (start your worktree dev server if the change is previewable). Once the push is approved and
  landed, move the task to Done with the short hash of the commit that landed it on `main` and
  the date.
- **Found new work?** Add it under Open with the next free ID (`T-58+`). Leave Owner as `—` if it
  isn't obvious who should do it, and the maintainer will assign it. One task is one change that
  can land on its own, so split anything bigger.
- **Spec files:** If directly prompted to write a spec file, add **one** task row linking to it
  (`see <spec file>` / `finish <spec file>`) instead of duplicating spec details or splitting it
  into multiple rows.
- **Keep it short:** a line or two per task. Details belong in spec docs, PLAN.md, DESIGN.md, or
  the code. Keep the last 10 done tasks; git history has the rest.

## In progress

| ID  | Task | Owner | Notes |
| --- | ---- | ----- | ----- |

## Blocked

| ID  | Task | Owner | Notes |
| --- | ---- | ----- | ----- |

## Open

| ID   | Task                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Owner      | Notes                                                                                                                                                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T-24 | Offline mode: ride through the Transbay Tube with departures, the map, and a stop alarm open, and file what breaks.                                                                                                                                                                                                                                                                                                                                                                       | Maintainer | OFFLINE.md §5. After T-20, T-21, and T-23.                                                                                                                                                                                                                                          |
| T-39 | Data-derived Line Health telemetry strip on `/alerts` (and optionally `/map` sheet): add pure `deriveLineHealth(staticData, overlay, now)` in `packages/bart-math` computing per-line active trains, live vs. scheduled max headway gap (flagging discrepancy ≥3 min), and delayed train count (≥3 min).                                                                                                                                                                                  | —          | Render tabular strip (e.g. `Yellow · 14 trains · 22m max gap (sched 10m) · 3 delayed` vs. `Blue · On schedule`) so riders see real conditions even when BART advisories say "No delays". Works offline from cached overlay.                                                         |
| T-41 | Best-car exit/elevator/transfer tips and "No bikes in Car 1" note: optional curated static station metadata in `packages/bart-data` using relative `Front`/`Middle`/`Back` positions (handles dynamic 6/8/10-car consists) surfaced on `StationDetailView`, `ItineraryCard` transfers, and `MapView` station quickviews.                                                                                                                                                                  | —          | Zero PII/backend; verify car/exit alignments against real stations and log in `docs/REAL-WORLD.md` before shipping.                                                                                                                                                                 |
| T-42 | Compact schematic linear line-strip view: toggleable evenly-spaced linear schematic per rail line (derived from `getOrderedStationsForLine` in `apps/web/src/lib/bart-timetable.ts` + live `trains` + `T-29` disruptions) showing train spacing, headway gaps, and slow/disrupted stretches without downtown SF/Oakland geographic compression.                                                                                                                                           | —          | Purely derived from `bart-data` route sequences; never hard-code stations or lines.                                                                                                                                                                                                 |

## Backlog

Deferred by the maintainer and not assigned yet:

- A longer promo video (15 seconds or more).
- Phase 3, the mobile app (spring 2027 — Live Activities, GPS walk-time pacing, underground stop alarms, home/watch widgets, and `T-57` Layer 3 opt-in crowdsourced GPS assist; see [`docs/PLAN.md`](docs/PLAN.md) §9 and [`docs/TRAIN-TRACKING.md`](docs/TRAIN-TRACKING.md) §5).
- Slow-connection bundle & network optimizations; see [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md).

## Done

| ID   | Task                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Owner | Landed                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | --------------------------------- |
| T-38 | Scoped elevator outage warnings & optional `avoidElevatorOutages` routing: `planTrip` `avoidTransferStations` preference (falling back gracefully), `POST /v1/trip` & `offline-engine.ts` (`planTripsOffline` elevator alert parity fix), `PlanView` checkbox, deduplicated `Elevator out at <Station>` links on `ItineraryCard`, and station header links on `DeparturesView` & `StationDetailView`.                                                                                                                                              | Neon  | `neon`, 2026-12-08                |
| T-35 | Timed transfer margins, risk cues & Train Sync last-train/backup cues: pure `getTransferInfo`, `buildTripTransfer`, `annotateLegsLastTrain`, `TripTransfer` (`transferMarginSec`, `isCrossPlatform`, `isTimedTransfer`, `incomingDelaySec`, `risk`), `TripLeg.isLastTrain`, and `SyncItinerary.nextBackupMeetTimeSec` in `bart-math`; surfaced via `formatTransferCue` on `ItineraryCard`, `MergeDiagram`, and `SyncRoomView`.                                                                                                                  | Neon  | `neon`, 2026-12-08                |
| T-34 | Departures trailing-gap (`Next after: +Nm`) and `Last train tonight` cues: pure `isLastTrain`, `computeDepartureCorridorCue`, `isLargeTrailingGap`, and `isLastTrain`/`nextAfterSec`/`scheduledHeadwaySec` on `ScheduledDeparture` & `ResolvedDeparture` in `bart-math`, threaded through `/v1/departures`, `offline-engine.ts`, and `DepartureBoard`.                                                                                                                                                                                             | Neon  | `neon`, 2026-12-08                |
| T-33 | Upcoming-stops timeline, 1-tap stop alarm, and route isolation on `/map`: render `upcomingStops` (`GET /v1/trains/:tripId` & `train:position`, with `stationId`, `platformCode`, `arrivalSec`, `delaySec`, `skipped`) as a compact scrollable list in `MapView`'s selected train card with a 1-tap bell to arm `StopAlarmMonitor`; in `MapCanvas` / `map-style.ts`, highlight the selected train's remaining corridor and dim unrelated lines on shared trunks (Market St / Oakland Wye). | Neon  | `9ed5504`..`a8d502e`, 2026-12-07  |
| T-36 | Single-tracking platform-override callouts: `resolveDepartures` (`packages/bart-math/src/resolve.ts`) already computes `platformMatched: boolean`; expose `scheduledPlatformCode`/`platformChanged` on `GET /v1/departures/:station` and badge `Platform N (changed)` on `DepartureBoard` and `MapView`.                                                                                                                                                                                                                                             | Neon  | `47ee4f8`, 2026-12-06             |
| T-55 | Train Sync idle slot & TTL cleanup: `35 min` solo `WAITING` TTL, `25 min` post-`COMPLETED` retention (preserving the 5-min undo window and `Return Sync`), and evicting oldest solo `WAITING`/`COMPLETED` sessions before returning `503` at `MAX_ACTIVE_SYNC_SESSIONS` (`1,000`).                                                                                                                                                                                                                                                              | Neon  | `0236193`, 2026-12-06             |
| T-54 | Train Sync idle active-room handling: pause abandoned 2+ rider rooms after 2 consecutive unconfirmed auto-misses (`0` `BOARDED` riders) with 1-tap `Resume sync`, and skip 10s/`snapshotStore` replans when `sync:<CODE>` has `0` connected sockets and `0` Web Push watchers (catching up lazily on subscribe/`GET`).                                                                                                                                                                                                                          | Neon  | `0236193`, 2026-12-06             |
| T-43 | Short-TTL HTTP caching on read-only backend snapshot endpoints: `Cache-Control: public, max-age=5, stale-while-revalidate=10` on `/v1/overlay`, `/v1/trains`, `/v1/alerts`, and `/v1/departures/:station` (keeping `/v1/sync/*` `no-store`), `compression()`, CORS `maxAge: 86_400`, weak `ETag`/`304`, and `httpAgeMs` cache clock compensation.                                                                                                                                                                                               | Neon  | `e7ac7b3` / `e9e0537`, 2026-12-06 |
| T-40 | High-accuracy train tracking Layers 1–2 (folding in `T-56`; see [`docs/TRAIN-TRACKING.md`](docs/TRAIN-TRACKING.md)): `bart-math` ATO/curvature `d(t)` kinematics, modeled dwells, 3-phase ETD `"Leaving"` pin, first-clear `observedDepartures`, stuck-`"Leaving"` `Held` fix, same-track non-overtaking, micro-location copy, `MapCanvas` forward dead-reckoning + adaptive blend / monotonic overshoot hold + tab-wake snap/fade + follow UX polish, `segment-profiles.json`, and Pass A/B `calibrate-profiles` (`--traces`, `--align-logs`). | Neon  | `98fa576`..`neon`, 2026-12-05     |
| T-53 | Train Sync v2 (Slice D): extra QoL polish (`Now / +5m / +10m / Custom` readiness chips, 1-tap Car Picker inside `Boarded` / `ARRIVAL_PROMPT` incorporating `T-37`, manual `Skip this train`, and `Return Sync` on completion).                                                                                                                                                                                                                                                                                                                  | Neon  | `dd57114`, 2026-12-04             |
