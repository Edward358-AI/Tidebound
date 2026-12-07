# Train Sync bug hunt

A three-step loop run by Neon and Claude together. Use it only when the maintainer types
`/sync-bug-hunt`, optionally followed by focus text for the run. Both agents have that
command: `.claude/skills/sync-bug-hunt/` for Claude, `.agents/skills/sync-bug-hunt/` for
Neon. After reading this file, read your own role file in this folder: `NEON.md` for Neon
(Antigravity), `CLAUDE.md` for Claude (Claude Code).

## The loop

1. **Neon writes `plan.md`:** the scenarios to run. Each one lists the riders, the steps, and
   what to watch for.
2. **Claude writes `findings.md`:** runs every scenario in a browser with several riders and
   reports what happened.
3. **Neon writes `spec.md`:** checks each finding against the server logs and the code, then
   writes the final bug spec.

The loop ends at `spec.md`. The maintainer decides what gets fixed, when, and by whom.
Nobody edits app code during the loop.

The maintainer runs `/sync-bug-hunt` in Neon's chat, then Claude's, then Neon's again. Each
agent works out its own step from the handoff files (see "Which step is mine"); nobody has to
say "plan is ready" or give file paths.

## Handoff files

Each agent writes only in its own worktree, in a `.sync-bug-hunt/` folder at the worktree root.
The folder is gitignored and never committed. **A new run replaces the last run's files.**
Old bug reports must not stay around where a later agent could take them for current truth.

| File          | Written by | Lives in          |
| ------------- | ---------- | ----------------- |
| `plan.md`     | Neon       | Neon's worktree   |
| `findings.md` | Claude     | Claude's worktree |
| `spec.md`     | Neon       | Neon's worktree   |

Read the other agent's file directly from its worktree, the sibling folder ending in
`-neon` or `-claude` (for example `../BART-Baybound-neon/.sync-bug-hunt/plan.md`). Reading
another worktree is fine. Never edit it or run git in it.

### The run line

The first line of `plan.md` identifies the run:

```
Run: <YYYY-MM-DD HH:MM Pacific> | Neon <short commit> | <plan title>
```

The commit is the one Neon's dev servers are running (`git rev-parse --short HEAD` in Neon's
worktree). `findings.md` and `spec.md` start with that exact line, copied character for
character. A handoff file belongs to the current run only if its first line matches the first
line of Neon's current `plan.md`. A file that doesn't match is stale: ignore it (don't delete
it); it gets replaced when its owner next writes.

### Which step is mine

Read Neon's `plan.md` and `spec.md` and Claude's `findings.md` (whichever exist), compare first
lines, then:

| State of the files                                        | Neon                     | Claude                                   |
| --------------------------------------------------------- | ------------------------ | ---------------------------------------- |
| No `plan.md`                                              | Start a new run (step 1) | Reply: Neon has to start the run         |
| `plan.md`, but `findings.md` missing or stale             | Reply: waiting on Claude | Run the plan (step 2)                    |
| `plan.md` + matching `findings.md`, no matching `spec.md` | Write `spec.md` (step 3) | Reply: waiting on Neon's spec            |
| `plan.md` + matching `spec.md` (the run is over)          | Start a new run (step 1) | Reply: run is over; Neon starts the next |

Starting a new run means: delete your old `spec.md`, then overwrite `plan.md` with a new run
line. If the maintainer explicitly asks Neon to replace a plan Claude hasn't run yet, Neon
starts a new run instead of waiting. Focus text after the command narrows the run: for Neon
it shapes the plan, for Claude it can limit which scenarios to run (say so in the findings).

## Test environment

- **Servers:** Neon's dev servers, web `http://localhost:3100` and API `http://localhost:4100`,
  started from Neon's worktree. Check they're up before starting. Never restart or stop running
  servers without the maintainer's permission (AGENTS.md rule 11).
- **Live mode vs. Sim mode:** Scenarios default to **Live mode** (`localhost:4100` polling real
  BART feeds) to catch real-world feed quirks. During BART off-hours (`12:30–5:00 am` Pacific),
  when testing long 10–20 minute waits, or when reproducing scripted delays, outages, bus bridges,
  or feed quirks, plans can optionally use **Sim mode** on Neon's dev backend via `/__sim`
  (UI at `http://localhost:4100/__sim`; `.bart-sim/` lives git-untracked on Neon's `4100` server
  and falls back cleanly to Live mode if `/__sim` returns 404 or isn't loaded):
  - `GET /__sim/state` — current `mode` (`"live"` / `"sim"`), `serviceDate`, `scheduleDay`,
    `simNowMs`, `simTimeSec`, `speed`, `presets`, and `modules`.
  - `POST /__sim/mode` — `{ "mode": "sim", "scheduleDay": "weekday" | "saturday" | "sunday", "serviceDate": "YYYYMMDD", "timeSec": <sec>, "speed": 0|1|2|5|10, "endOfService": boolean }` to enter/configure Sim mode, and `{ "mode": "live" }` when done (clears sim-created rooms and restores live polling).
  - `POST /__sim/clock` — fast-forward or jump (`jumpSec`, `timeSec`, `speed`, `scheduleDay`, `serviceDate`, `endOfService`).
  - `POST /__sim/presets/:name` — load a preset (`regular-weekday`, `pm-peak-50-trains`,
    `late-night-last-trains`, `transbay-delay`, `bay-fair-bus-bridge`).
  - `POST /__sim/modules/:id` (`ambient-drift`, `delays`, `outages`, `advisories`,
    `feed-quirks`) and `POST /__sim/reset`.
- **Room logs:** `<Neon's worktree>/apps/backend/logs/sync/<date>-<CODE>.ndjson`, one JSON line
  per revision (time, revision, status, summary, each rider's progress and legs). The date is
  **UTC**, so a Pacific evening run lands in the next day's file.
- **Rider limit:** `MAX_RIDERS_PER_SYNC_SESSION` in `apps/backend/src/routes/v1-context.ts`.
  Check it before planning a big room.
- **Times:** legs give `departureSec` / `arrivalSec` as seconds since midnight of the service
  day (Pacific). Late evenings have 20-minute headways, so a missed train costs 20 minutes.

## API cheat sheet

Check these against `apps/backend/src/routes/` before relying on them. Details drift.

- `GET /v1/sync/:code` returns the session: `revision`, `status`, `lastChangeSummary`,
  `hostRiderId`, `riders[]` (`progress`, `activeLegIndex`, `origin`, `boardedTripId`,
  `departedLegTripId`, `liveTrainStatus`), and `itinerary` (`kind`, `meetStationId`,
  `sharedTripId`, `riders[].legs[]` with trip, stations, platforms, and times).
- `POST /v1/sync/:code/riders/:riderId/progress` with body `{ "action": … }` and header
  `x-rider-token`. Valid actions are in `progressBodySchema`
  (`apps/backend/src/routes/v1-schemas.ts`).
- `POST /v1/sync/:code/plan` with body `{}` replans with any rider's token. Changing room
  settings needs the host's token.
- `GET /v1/departures/:station` and `GET /v1/trains/:tripId` show where trains are.
- Each browser origin keeps its rider credentials in localStorage: `tidebound.syncTokens`
  (code → token) and `tidebound.syncRiders` (code → rider id).

## App behavior that shapes every test

- **Boarded window:** "Boarded" only appears once a rider is in `BOARDING_PROMPT`,
  `BOARDING_LEAD_SEC` (10 min) before the planned departure. Plan steps around the live
  timetable (or fast-forward to the window in Sim mode).
- **Hidden summaries:** the change-summary line under the status card only shows while the
  room is `ADJUSTED` or `BROKEN` (`SyncRoomView.tsx`). A manual `POST /plan` returns `SYNC_OK`,
  so a stale summary stays hidden until the next live replan.
- **Live replans:** an `ADJUSTED` replan fires every few minutes from live timing shifts. The
  status drops back to `SYNC_OK` on the next tick, about 10 s later.
- **Revision churn:** revisions go up every 10–30 s even when nothing visible changes (live
  train status updates).
- **Idle auto-pause & 0-observer skip (`T-54`):** if no rider is `BOARDED`/`ARRIVAL_PROMPT` and
  a room hits 2 consecutive unconfirmed auto-misses (`MAX_CONSECUTIVE_AUTO_MISSES = 2`), the
  room transitions to `PAUSED` until `POST /plan` or a rider check-in resumes it. Unobserved rooms
  (`0` connected sockets and `0` push watchers) skip background ticks and catch up lazily on
  `sync:subscribe` or `GET /v1/sync/:code`.
- **Tiered room TTLs (`T-55`):** solo `WAITING` rooms expire after 35 min
  (`SOLO_SESSION_TTL_MS`), `COMPLETED` rooms after 25 min (`COMPLETED_SESSION_TTL_MS`), and
  active 2+ rider rooms after 4 h (`DEFAULT_SESSION_TTL_MS`).
- **Server clock sync (`serverNowMs()`):** client countdowns read `serverNowMs()`
  (`apps/web/src/lib/server-clock.ts`), calibrated from each response's `snapshot`
  (`updatedAtMs + ageMs`). In Sim mode, `/__sim` updates the backend clock and pushes
  `sync:state`, keeping countdowns aligned with simulated time without changing the browser clock.

## Ground rules

- No app code edits during the loop. The only output is the three handoff files.
- Test only against Neon's dev servers. Don't call BART's feeds directly, run
  `pnpm refresh-data`, start another backend, or restart/stop running servers (AGENTS.md rules 1
  & 11). Reading Neon's running backend and its logs is fine. If you switched Neon's backend
  into Sim mode, switch it back via `POST /__sim/mode` `{ "mode": "live" }` when done.
- Never put rider tokens in the handoff files or in chat.
- Give times as Pacific clock time plus the room revision, e.g. `22:31:08 rev 4`.
- The loop ends at `spec.md`.

## After the loop: a regression test for every fix

Whoever the maintainer assigns to fix a bug from `spec.md` adds a test that replays that exact
case, in the same commit as the fix:

- Write the test first and confirm it fails on the buggy code (AGENTS.md rule 9). Start from the
  test case in the spec entry.
- Put it where the bug lives:
  - `packages/bart-math/src/sync-*.test.ts` for pure transit/progress/replan logic,
  - `apps/backend/src/sync-sim/scenarios.test.ts` (+ `invariants.ts`) for Layer 0 multi-tick
    backend engine scenarios, or `apps/backend/src/sync-audit.test.ts` / `realtime/socket.test.ts`
    / `routes/v1.test.ts` for REST & socket room behavior,
  - `apps/web/src/lib/sync-sim-ui.test.ts` (+ `sync-view-model.ts`) for Layer 1 client
    view-model & rendering checks (plus `use-sync-room.test.tsx` / `sync-audit.test.tsx`),
  - `e2e/train-sync-sim.spec.ts` for Layer 2 multi-tab Playwright sync + time-traveled clock
    flows, or `e2e/mobile-layout.spec.ts` (+ `e2e/layout-audit.ts`) for mobile viewport &
    layout regressions (`390×844` / `360×740`).
- Name the test for the behavior it protects, for example "keeps the on-board rider's
  itinerary when another rider misses the last train". Leave spec IDs out of test names: the
  bug-hunt files are gitignored and replaced every run, so an ID means nothing later. Put the
  one-line why in the commit message.

Then `pnpm check` and `pnpm test:e2e` keep old bugs fixed, and later hunts only need to look for
new ones.
