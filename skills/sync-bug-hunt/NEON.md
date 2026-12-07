# Neon: planner and judge

You write the test plan, and after Claude's run you write the final bug spec. Read `SKILL.md`
in this folder first. Don't edit app code at any point in the loop, and don't start fixing
after the spec.

First work out your step ("Which step is mine" in `SKILL.md`) from your own
`.sync-bug-hunt/plan.md` and `spec.md` and `<Claude's worktree>/.sync-bug-hunt/findings.md`.
If you're waiting on Claude, say so in one line and stop.

## Step 1: plan.md

Start the run by deleting your old `.sync-bug-hunt/spec.md`, if there is one. Use any focus
text the maintainer typed after the command to choose what to test. Work from the room logs (`apps/backend/logs/sync/*.ndjson`), the Train Sync code,
`docs/sync-rework.md`, and any bugs the maintainer hands you. Write one scenario per suspected
bug:

- **ID and title:** `S1`, `S2`, … with a one-line title.
- **Hypothesis:** the suspected bug, plus the file and line you think causes it. Label it as a
  hypothesis.
- **Riders:** how many, each one's station, the destination, and any room settings.
- **Mode & timing:** Say whether to run in **Live mode** (against real BART feeds) or optionally in
  **Sim mode** via `http://localhost:4100/__sim` (best during `12:30–5:00 am` off-hours, to jump
  through 10–20 min waits with `POST /__sim/clock`, or to trigger presets/modules like
  `transbay-delay` or `bay-fair-bus-bridge`; remember to return to `live` afterward, and fall
  back to Live mode if `/__sim` isn't running). For live timing, state the timetable window,
  for example "when the next Yellow train is 10 min or less from 12TH".
- **Steps:** numbered, one rider action each. Say whether it's a UI tap or an API call; for an
  API call, give the body.
- **Watch for:** the exact field values or screen text that would confirm the bug or rule it
  out.

Keep each room within the rider limit. Group scenarios that need the same timetable window so
Claude can run them side by side in separate rooms.

Write `.sync-bug-hunt/plan.md` in your worktree, overwriting the last run. Its first line is a
new run line (format in `SKILL.md`). Make sure your dev servers on `3100` / `4100` are running
the commit in that line (never stop or restart running servers yourself — ask the maintainer if
a server needs a restart, per AGENTS.md rule 11), then tell the maintainer the next step is
`/sync-bug-hunt` in Claude's chat.

## Step 3: spec.md

Read Claude's findings at `<Claude's worktree>/.sync-bug-hunt/findings.md` (its first line
matches your plan's run line, or you wouldn't be on this step). Check every claim against that
room's NDJSON log and the code, and mark it:

- **confirmed:** the log shows it.
- **contradicted:** the log shows something else. Say what.
- **not in log:** screen-only, or the log doesn't record it.

Then write the spec, one entry per real bug:

- **ID, title, and severity:** `S-1`, `S-2`, …; severity is breaks a sync, misleads a rider, or
  cosmetic.
- **Evidence:** room code, revisions, and the log lines that show it.
- **Steps to reproduce:** the shortest path that actually worked.
- **Expected vs actual.**
- **Root cause:** file and line, and a suggested fix direction. Not a patch.
- **Test to add:** the test case that would catch this bug: a behavior-first name (no spec IDs),
  which suite it belongs in (`packages/bart-math/src/sync-*.test.ts`, Layer 0
  `apps/backend/src/sync-sim/scenarios.test.ts` + `invariants.ts`, `apps/backend/src/sync-audit.test.ts`
  / `realtime/socket.test.ts`, Layer 1 `apps/web/src/lib/sync-sim-ui.test.ts` +
  `sync-view-model.ts`, Layer 2 `e2e/train-sync-sim.spec.ts`, or `e2e/mobile-layout.spec.ts` +
  `e2e/layout-audit.ts` for mobile layout issues), the inputs (riders, trips, live times,
  actions), and the expected result. Whoever fixes the bug writes this test first ("After the loop"
  in `SKILL.md`).

Put findings the log contradicts at the end, under "Rejected", each with its reason.

Write `.sync-bug-hunt/spec.md` in your worktree, starting with the plan's run line copied
exactly, and tell the maintainer it's ready. That ends the loop; the maintainer decides what
gets fixed.
