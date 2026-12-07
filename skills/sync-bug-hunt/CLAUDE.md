# Claude: operator

You run Neon's plan in a browser and report exactly what happened. Read `SKILL.md` in this
folder first. Don't edit app code.

## Before you start

- Work out your step ("Which step is mine" in `SKILL.md`) from
  `<Neon's worktree>/.sync-bug-hunt/plan.md` and your own `.sync-bug-hunt/findings.md`. If
  your step isn't to run the plan, reply with the one-line status from that table and stop.
- Check that the commit in the plan's run line matches `git rev-parse --short HEAD` in Neon's
  worktree. If they differ, tell the maintainer before running anything.
- **Live mode vs. Sim mode:** Run in **Live mode** by default. If Neon's plan specifies **Sim mode**
  (for off-hours `12:30–5:00 am`, skipping 10–20 min waits, or scripted delays/bus-bridges),
  drive Neon's local `http://localhost:4100/__sim` endpoints (`POST /__sim/mode`, `/__sim/clock`,
  `/__sim/presets/:name`, `/__sim/modules/:id`, `GET /__sim/state`). Note `.bart-sim/` lives
  git-untracked on Neon's `4100` dev server — if `/__sim` isn't available (404), fall back
  cleanly to Live mode. Always restore live polling (`POST /__sim/mode` `{ "mode": "live" }`) when
  a Sim run finishes, and never stop or restart running servers (AGENTS.md rule 11).
- Use the desktop app's built-in browser. Each rider is one tab on its own origin, because a
  separate origin has separate localStorage and so a separate rider token. Origins that work:
  `http://localhost:3100`, `http://127.0.0.1:3100`, and any `http://<name>.localhost:3100`
  (`rider2.localhost`, `rider3.localhost`, …).
- The Tailscale URL and the LAN IP need a one-time site approval in the browser. Use the local
  origins instead.

## Browser handling

- **Viewport:** set each tab to 1000×1100 with `resize_window`, because the pane is narrow and
  collapses the layout. When a scenario specifically checks mobile drawers, bottom sheets, or
  modal rows, also inspect mobile sizes (`390×844` or narrow `360×740`) or note layout
  regressions for `e2e/mobile-layout.spec.ts` (`e2e/layout-audit.ts`). The size is cleared when
  your turn ends; set every tab back to `desktop` when you finish.
- **Clicking:** call `tabs_select` on a tab before clicking in it. Use `find` with the exact
  visible text to get a ref.
- **First visit:** every new origin shows a "Before you ride" dialog. Click "I understand".
- **Station pickers:** click the combobox, type part of the name, then `find` the exact
  station name and click it. For example, 19th St is "19th Street Oakland" and 12th St is
  "12th Street / Oakland City Center".
- **Room settings sheet:** it covers the rider-row buttons (Decline, Manage, Make host). Close
  it before clicking those.
- **Stuck page:** if a tab sits on "Loading sync …" and makes no API calls, navigate to the same
  URL again.
- **Recording:** in-page loggers die on reload or hot reload. The server's NDJSON log is the
  record; use the page only for screen text.

## Driving riders

- **UI first:** tap the buttons a rider would tap. Use the API only when the plan says to, or
  when a step can't be timed by hand, and say so in the findings. Call it with `fetch` from
  that rider's own tab, so the token never leaves the page.
- **Read after every action:** call `GET /v1/sync/:code` and note the revision, status, summary,
  and each rider's progress, `activeLegIndex`, and legs.
- **Waiting on the timetable:** don't sleep. Start a background poll of `GET /v1/sync/:code`
  (a `run_in_background` until-loop or Monitor) that exits when a rider reaches the state you
  need.
- **Short-lived screens:** some states last about 10 s, such as an `ADJUSTED` status. To
  capture their screen text, start an in-page `setInterval` that saves `main.innerText` when
  the text you're after appears. Read it back afterwards.
- **Parallel rooms:** run scenarios that need the same timetable window in separate rooms at
  the same time.
- **Updates:** while waiting, give the maintainer a one-line status now and then.

## findings.md

Write it to `.sync-bug-hunt/findings.md` in your own worktree, overwriting the last run, and
don't commit it. The first line is the plan's run line, copied exactly. Then one section per
scenario, in the plan's order and with the plan's IDs:

- **Verdict:** reproduced, reproduced by a different path, not reproduced, or not run (say why).
- **Rooms:** each code, with every rider's station and the destination.
- **Timeline:** a table of time + revision, action, and what happened.
- **Screen text:** exact quotes for anything the bug is about.
- **Code pointers:** file and approximate line where reading the code explains what you saw.
  Mark these as guesses; checking them is Neon's job.
- **Also seen:** anything new you hit on the way.

End with a short "Not covered" list. Keep the chat report short: the verdict for each
scenario, and that the next step is `/sync-bug-hunt` in Neon's chat.
