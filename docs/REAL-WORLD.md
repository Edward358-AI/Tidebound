# Real-world checks

Things the tests can't prove, because they depend on how BART, phones, or riders actually
behave. Each one needs someone to look at the live app (and sometimes ride BART) and compare it
with what really happens.

**How to use this file**

- Check against the live site (https://tidebound.org), not a dev server. That way nothing on
  the dev machine calls BART (AGENTS.md rule 1).
- Tick the box, add the date, and note anything off. If something fails, add a task to
  [`TASKS.md`](../TASKS.md) and link it here.
- **Agents:** when you build something whose correctness depends on real BART, phones, or
  riders, add its check here in the same commit.

**Where:** 🏠 from anywhere on the live site · 🚉 at a station · 🚆 riding a train ·
👥 needs two people

## Coming up soon

These have a date attached, so do them first.

- [x] **Red and Green off all day, Sunday Dec 6** 🏠 (2026-12-06)
  - Verified live during the Dec 6 ride: Red showed as dashed closed corridor while Yellow served the SFO Wye and `Held (+7m)` triggered on a held train; no Red or Green trains ran and other lines looked normal.
  - Both lines show as dashed ghosts with "No Red trains today" and "No Green trains today".
- [ ] **New schedule before Jan 10, 2027** 🏠
  - The checked-in timetable runs out on 2027-01-10. The daily `Refresh schedule` GitHub job
    should land BART's next file on `main` by itself when BART posts it. Starting 7 days before
    the schedule runs out, `T-28` fails the job (so GitHub emails the maintainer) if BART still
    hasn't posted a newer file.
  - Check in late December that a new file has landed (`sourceFile` in
    `packages/bart-data/generated/meta.json`) and that its `calendarEndDate` is after
    `20270110`.
  - Pass if a new file is on `main` before Jan 10. If BART hasn't posted one by early
    January, the app will show no scheduled trains after the 10th.
- [ ] **Christmas (Dec 25) and New Year's Day run the Sunday timetable** 🏠
  - Departures and the planner should show Sunday service, and the map should show no closure
    marks: a holiday isn't a shutdown.

## Live departures

- [ ] **Countdowns match the platform signs** 🚉
  - Stand under a platform sign for a few minutes and compare.
  - Pass if the same trains are listed, minutes agree within 1, and platform numbers match,
    including during single-tracking, when BART's live platforms override the schedule's.
- [ ] **Countdowns ignore a wrong phone clock** 🏠
  - Set the phone's clock 10 minutes fast (turn off automatic time), then open Departures.
  - Pass if countdowns still match the platform signs and nothing says "Leaving" early.
    Fixed in `ebfa765` but not yet checked on a real phone.
- [ ] **A departure opens the right train** 🚉
  - At rush hour on a busy stretch (downtown SF, where Yellow, Red, Blue, and Green bunch up),
    tap a departure.
  - Pass if the train card that opens shows the same line, destination, and next stops as the
    train that actually pulls in. The app matches BART's countdowns to scheduled trips within
    7 minutes, so bunched trains are where it can mix them up.
- [ ] **Antioch extension (Pittsburg Center, Antioch)** 🚉
  - Live data for these trains doesn't match BART's schedule, so the app marks them as not
    live on the map. Their departures still come from BART's live countdowns.
  - Pass if the departures there are right, and the map's train card says "Scheduled time".
- [ ] **OAK airport connector** 🚉
  - It has no live data, so its departure rows come from the timetable and say "Scheduled".
  - Pass if the scheduled rows match when the connector actually leaves Coliseum or OAK.
- [ ] **After midnight** 🏠
  - Around 12:30 am, open Departures and the map. Trips after midnight count past 24 hours in
    the schedule, and the service day rolls over at 3 am.
  - Pass if the last trains of the night show correctly, with no trains from the next day
    and none missing.

## Map

- [x] **Rush-hour crowding** (`T-06`, 2026-12-03): 56–58 trains, no errors, no jumps.
- [ ] **Train positions vs reality** 🚉
  - Positions are estimated, because BART publishes no train locations, only arrival
    predictions.
  - Watch the arrow for an arriving train while you're on the platform.
  - Pass if it reaches the station within about a minute of the real train. Note how far off
    it gets during a delay.
- [ ] **Late night and service start** 🏠
  - Check the map around 5 am as trains start, and after the last trains end.
  - Pass if trains appear and disappear cleanly, with none stuck at the end of a line.
- [ ] **Street map loads from `map.tidebound.org`** 🏠
  - On a phone, open the map and check the network requests (or ask an agent to check).
  - Pass if tiles load from `map.tidebound.org`. Once that's confirmed, the old `r2.dev`
    address can be turned off.
- [ ] **Held trains badge `Held (+Nm)` before BART posts alerts, and layovers stay quiet** 🏠
  - Watch the live map during a train hold/delay and during normal 4–9 min scheduled station
    layovers (e.g. `R60-1`, `K30-2`, or terminals).
  - Pass if a train stalled ≥4 min at the same `nextStationId` gets the `Held (+Nm)` pill,
    critical ring, and `held-train` disruption mark while scheduled layovers show no held badge.
    _(2026-12-05 note: live Fruitvale/Coliseum field check confirmed `Held (+8m)` and `Held (+9m)`
    fired on held trains once downstream slip accumulated; layovers still to verify.)_
- [ ] **Train crossing timing & station dwell alignment (`T-40` / `T-56`, `TRAIN-TRACKING.md`)** 🚆
  - Layers 1 & 2 are implemented (`1ad9ed0`, `a712eb8`, `98fa576`, plus Pass B `.gpx`/`.json` & `--align-logs`); `2026-12-05` `n = 1` Strava GPX baseline (`FTVL → CAST`) established step-down ATO (`68 → 48 → 34 mph`), `33–39 s` dwells, and ETD/GTFS-RT lag bounds. Pending `n > 1` validation rides (`DUBL → CIVC → DBRK → DUBL` and `MLBR ↔ SBRN`):
  - Ride both a padded straight corridor (e.g., Colma → Daly City) and a curved corridor (e.g.,
    Balboa Park → Daly City), plus observe a delayed departure where BART ETD shows `"Leaving"`.
  - Pass if physical opposing-train crossings match map crossings within ~5 s (down from ~15–20 s
    before Layer 1/2), intermediate stops pause visibly during ~25–40 s dwells instead of sliding
    through, trains stuck on `"Leaving"` stay pinned at `AT_STATION` until `"Leaving"` clears, and
    tab-wake updates snap cleanly with a quick fade instead of zooming.

## Alerts

- [ ] **Current alerts read well** 🏠
  - BART's alerts all have the same generic title, so the app shows their text instead.
  - Pass if what the Alerts page shows matches bart.gov's current advisories and reads cleanly.
- [ ] **Elevator alerts land on the right stations** 🏠
  - BART names stations in plain text, and the app matches the names to its station list.
  - Compare with bart.gov's elevator status page.
  - Pass if every outage shows on the right station and none is missing.
- [ ] **Planned work** 🏠
  - Pass if the "Planned work" list matches bart.gov's planned service, elevator, and
    escalator advisories from the last 45 days.

## Trip planner and fares

- [ ] **A trip with a transfer, ridden for real** 🚆
  - Plan a trip that needs a transfer and ride it.
  - Pass if the transfer is doable in the time the plan allows (BART's transfer times, or
    1 minute for the same platform and 2 across platforms), and the arrival time is right
    within a couple of minutes.
- [ ] **Fares match Clipper** 🚆
  - Compare the app's fare with what Clipper actually charged, for one or two trips.
  - Pass if they're equal to the cent.

## Train Sync

- [ ] **Two riders end up on the same train** 👥🚆
  - Two people start at different stations, join one sync by code, and follow its
    instructions.
  - Pass if both end up on the same train at the meeting station.
- [ ] **Re-planning during a real delay** 👥🚆
  - Ideally during a delay that's posted in BART's alerts.
  - Pass if both phones get the new plan at the same time, the new plan still works, and a
    sync that can't be saved clearly says so.
- [ ] **A backend restart mid-sync** 👥
  - Any push that touches the backend restarts it and ends active syncs.
  - Pass if both phones clearly show the sync ended, rather than freezing.

## Stop alarms

- [ ] **The alarm goes off before your stop** 🚆
  - Set an alarm, ride, and keep the tab open.
  - Pass if it chimes and notifies early enough to get ready, and not after the doors open.
- [ ] **Locked screen and installed PWA Web Push** (`T-49`) 🚆
  - Repeat on iPhone Safari (added to Home Screen; Safari browser tab alone cannot receive iOS
    Web Push) and Android Chrome, each with the screen locked after tapping `"Enable & test"` on
    `/settings`, arming a stop alarm on `/map`, or joining a Train Sync.
  - Pass if push notifications arrive on the lock screen and tapping the notification opens
    `/map?train=...` or `/sync/<code>`. Note any OS-specific delivery delay.

## Disruptions on the map (`T-29`)

See [`DISRUPTIONS.md`](DISRUPTIONS.md).

- [ ] **A weekday delay** 🏠
  - When BART posts a delay alert, open the map.
  - Pass if the glow, its label, the "+N" badges on trains, and the linked alert all agree with
    BART's alert.
- [ ] **No false alarms for a week** 🏠
  - Glance at the map a few times a day for a week.
  - Pass if every mark matches a real delay or closure. A false mark is worse than a missed one.
- [ ] **Elevator badges** 🏠
  - Pass if the badges match bart.gov's elevator status.
- [ ] **A held train** 🏠🚆
  - When a train is held (often announced as a "medical emergency" or "police activity"
    delay), check that the map marks it within about 5 minutes.
- [ ] **Bus bridges** 🏠
  - The next time BART runs a bus bridge, check that the closure's label adds "bus bridge".
    It depends on BART's bus stops matching our station list, which hasn't been checked.
- [x] **Does BART ever cancel trips or skip stops in its live feed?** 🏠 (2026-12-07)
  - Observed during the Dec 7 PM meltdown: instead of flagging canceled trips as `CANCELED`, BART silently dropped scheduled Green-line runs from `TripUpdates` and injected `ScheduleRelationship.ADDED` short-turn shuttles (`MCAR`/`19TH` -> `BALB`, `LAKE` -> `MLPT`). Captured in compact replay fixture `dec7-meltdown` and handled by `unscheduled.ts` + missing-corridor-flow closure detection (`DISRUPTIONS.md` §4.3).

## Offline mode (after T-20 to T-23 land)

See [`OFFLINE.md`](OFFLINE.md).

- [ ] **Through the Transbay Tube** (`T-24`) 🚆
  - Ride through with departures, the map, and a stop alarm open.
  - Pass if all three keep working with "Estimated" labels, and return to "Live" after the
    Tube.
- [ ] **iPhone keeps the saved data** 🏠
  - Safari can delete a site's saved data after 7 days without a visit, unless the site is
    on the home screen.
  - Check after a week away, both on the home screen and not.
- [ ] **The saved street map** 🚆
  - Save it, then ride somewhere with no signal.
  - Pass if the streets around BART still draw, and the BART lines and trains draw wherever
    the saved map doesn't cover.
- [ ] **Offline map background download & sleep/reload recovery** 🏠
  - Android Chrome / PWA: start saving the offline map on `/settings`, lock the phone or close
    the app, wait until OS notification finishes, and verify `/map` works offline.
  - iOS Safari / Home Screen PWA: start saving on `/settings`, switch to `/map` (confirm progress
    keeps running in the legal bar and finishes cleanly), and also lock the phone / reload
    mid-download (confirm progress resumes cleanly without restarting from 0% or saving a corrupt
    file).

## Train Sync live check-ins (`T-52`, `T-53`)

- [ ] **Missed train auto-detection vs. BART platform ETD disappearance** 🚆
  - Wait on a platform past the scheduled departure of your assigned sync train without tapping
    `Boarded`. Confirm BART drops the leaving ETD before `ASSUMED_MISSED` triggers around +2 min,
    that a 60–90 s amber grace prompt appears, and that tapping `I actually made it` rolls any
    unboarded riders back to your train.
- [ ] **Transbay Tube check-in offline queue replay** 🚆
  - Tap `Boarded` or `Arrived` inside the Tube while signal is lost.
  - Pass if the UI confirms the queued tap locally and syncs it automatically as soon as
    `socket.io` reconnects outside the Tube.
- [ ] **Late-night last-train transition (`NO_SERVICE_REMAINING`)** 🏠
  - On the last sync departure of the night, mark `Missed` (or let `+2m` auto-miss commit).
  - Pass if the room enters `NO_SERVICE_REMAINING` with clear recovery actions rather than
    spinning forever or breaking the group UI.
- [ ] **Host nudge background push wake-up** 🏠🚆
  - With background Train Sync notifications enabled and a rider in `BOARDING_PROMPT` or
    `ASSUMED_MISSED`, tap `Nudge` from the Host phone.
  - Pass if the target phone receives the push notification (`"Did you make the train?"`) and
    subsequent nudges within 2 minutes are rate-limited.

## Active trip & ride logbook (`ACTIVE-TRIP.md`)

- [ ] **End-to-end guided solo trip across a transfer & Transbay Tube** 🚆
  - Plan a multi-leg trip in `/plan`, tap **Start trip**, and ride it with `/trip` and `/map`
    (checking `You` stays pinned at your origin until `"Leaving"`, then moves onto your train
    arrow, while your next transfer leg stays highlighted under a single-line filter).
  - Pass if offline check-ins inside the Tube commit locally with `~` estimates, live GTFS-RT
    reconciles cleanly after emerging, and arrival transitions into a Ride Receipt with realistic
    mileage and fare.
- [ ] **`T - 10 min` pre-boarding & exit push alarms on locked phone** 🏠🚆
  - Enable Background alerts in `/settings`, start a trip 15+ min ahead, lock the phone, and
    confirm the `"Board in ~10 min"` push arrives and opens `/trip`; then tap **Boarded** and
    confirm the boarding alarm cancels while the exit stop alarm fires at your lead time.
- [ ] **Ride logbook persistence, Sync arrival logging, and JSON backup round-trip** 🏠🚆
  - Finish both a solo trip and a Train Sync ride (`ARRIVED` / `LIKELY_ARRIVED`), confirm both
    appear in `/plan/logbook` (with passed-through stations marked visited and zero friend names
    or room codes stored), test **Remove** + reload on a completed Sync room (tombstone prevents
    re-adding), and export/import the logbook JSON in `/settings#data`.

## Hosting

- [ ] **The backend stays up for a whole day** 🏠
  - Northflank's free Sandbox runs one instance.
  - Check `https://api.tidebound.org/health` in the morning, at rush hour, and late at night.
  - Pass if it answers every time and the data age stays under about 15 seconds.

## Later: the mobile app (Phase 3–4)

Boarding detection, station geofences, and battery use can only be tuned by riding with the
app (PLAN.md §9). Their checks go here once that work starts.
