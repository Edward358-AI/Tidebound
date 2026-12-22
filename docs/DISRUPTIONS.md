# Disruptions on the map

**Status:** designed with the maintainer on 2026-12-03 (`T-29`) and implemented across
`bart-math`, `apps/backend`, and `apps/web` (awaiting maintainer review and off-peak landing
before Sunday, Dec 6). [`PLAN.md`](PLAN.md) covers scope and status, and [`DESIGN.md`](DESIGN.md)
covers the look of everything else. This file covers how the map shows closures and delays on its
own.

## 1. Why

When part of BART stops running, or trains back up, riders today have to open Alerts and read
BART's text to learn where. The map already knows where every train is and what the schedule
says should run. It should show the trouble spot by itself.

Two things make this hard:

- **BART's alerts are plain text.** They come with no stations or lines attached, so the app
  can't draw from them reliably.
- **The live feed is noisy.** One odd train or a short gap in the feed must not paint half the
  map.

So the marks come from the schedule and the trains, which are structured data. Alert text is
used only to label a mark and to link to the full notice.

## 2. Goals, non-goals, anti-goals

**Goals**

- The map marks a closed stretch of line, and a stretch where trains are running late, with no
  one entering anything.
- Each late train shows how late it is.
- Stations with an elevator out show it.
- Marks appear and clear cleanly. They don't flicker on and off, and they don't hang around
  after the trouble ends.

**Non-goals**

- Scoping alerts to a planned trip (a separate follow-up).
- Banners on the departure board.
- Keeping a history of past disruptions.
- Reading BART's alert text with an AI model.
- Showing tomorrow's planned closures on today's map. That's what Alerts and BART's planned
  notices are for.

**Anti-goals** (failures even if everything technically works)

- A false alarm: a mark where trains are running normally. This is worse than a missed mark.
- A holiday schedule shown as a shutdown.
- Marks drawn from data the server knows is stale.
- The map breaking, or trains disappearing, because the disruption math failed.
- Transit logic in the web app or backend instead of `bart-math` (AGENTS.md rule 4).
- Stations or lines hard-coded anywhere.

## 3. What riders see

| Mark          | Look                                                                                                                                                                                                                                                       | Shows when                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| No service    | The stretch fades to a dashed ghost of the line: the line's color, dashed, at about 35% opacity, with the solid line hidden under it.                                                                                                                      | A closure (§4.3)                                               |
| Delayed       | A soft `--signal-attention` glow under the stretch. The line itself stays solid.                                                                                                                                                                           | A delayed stretch or a held train (§4.3)                       |
| Label chip    | A small `--surface-2` chip with a `--border-strong` outline beside the stretch, one per disruption.                                                                                                                                                        | With every stretch mark                                        |
| Minutes badge | A "+12" pill beside a train's arrow: `--surface-2` fill, `--signal-attention` outline and text. It moves with the train. Held trains (`T-32`) show `"Held (+Nm)"` with `--signal-critical` outline, text, and tier-3 ring and sort ahead of moving delays. | Any live-tracked train 3+ min late, or held ≥4 min (`heldSec`) |
| Elevator out  | A 14 px badge on the station circle's top-right corner: `--surface-2` circle, 1 px `--text-1` ring, elevator up/down arrows, and a line from its top-right to its bottom-left like a "no" sign.                                                            | A station with an elevator alert (`source: "elevator"`)        |

Light theme uses the same tokens, so the glow and badge text become `#6e56cf`.

**Chip text** is written by the app from the disruption's fields, never copied from BART:

| Case                              | Chip                                        |
| --------------------------------- | ------------------------------------------- |
| Whole line off for the day        | "No Red trains today"                       |
| Part of a line, trains back later | "No trains Daly City–24th St until 7:12 am" |
| Part of a line, not back today    | "No trains Daly City–24th St today"         |
| Any closure with a bus bridge     | adds ", bus bridge"                         |
| Delay in one direction            | "Yellow to SFO, ~10 min late"               |
| Delay in both directions          | "Yellow, ~10 min late"                      |
| Held train                        | "Yellow train held near Concord"            |

A Downtown Oakland sketch, with the Yellow line late toward SFO and an elevator out at 12th St:

```
            19th St ●
                    ║░
           12th St ●⊘    ← elevator badge on the corner
                  ░║░
                 ░░║░░   ← lavender glow under the Yellow stretch
                   ▼ [+12]          ┌──────────────────────────────┐
                   ║                │ Yellow to SFO, ~10 min late  │
          W Oakland ●               └──────────────────────────────┘
```

**Tapping:**

- A chip or a marked stretch opens that disruption's card in the map panel (raising the mobile
  sheet to `half` or expanding the collapsed desktop panel), showing the chip label, `"Since <time>"`,
  any matched alerts as `AlertCard`s, and a `"See all alerts"` link to Alerts.
- An elevator badge selects that station's quickview card on the map (which lists its elevator
  alert and links to the station page).
- A train under a mark still opens its own card first. Tap priority: direct train > station label >
  disruption chip > finger-reach train > station circle or elevator badge > marked stretch.

**Crowding:** tiered delay rings stay visible under every late train at all zoom levels
(softening slightly once `"+N"` badges appear from zoom 10.5), so a hidden `"+N"` pill never
makes a delayed train look on-time. `"+N"` badges and stretch callout chips hide when they'd
overlap higher-priority labels (prioritized worst-first via `symbol-sort-key`), while trains and
elevator badges never hide. An active-disruptions HUD pill on the map also lists every active
closure and delay worst-first so riders can jump directly to any affected stretch at any zoom.
With a line filter on, marks on filtered-out lines fade like the lines themselves, and their
chips and HUD entries hide.

**One stroke per line:** the map draws each line once, not once per direction. A delay in one
direction glows the whole stroke for that stretch, and the chip names the direction.

## 4. How it's built

### 4.1 Approaches considered

**What to draw** (picked with the maintainer from mockups):

1. **Mark the affected stretch (picked).** Fade a closed stretch, glow a late one, and put a
   chip beside it. It shows where the trouble is at a glance.
2. **Color the trains by lateness.** Rejected: the maintainer found a color scale hard to read.
   The minutes badge replaces it.
3. **Pins at stations.** Kept only for elevators, as the corner badge.

**Where the logic runs:**

1. **A pure `bart-math` function, run once per update by a backend watcher (picked).** Logic
   stays testable and pure, as AGENTS.md rule 4 requires. The watcher runs it once per feed
   update, not once per request, and remembers what it saw before. That memory is what makes
   the marks steady, and it lets the app spot a train whose delay keeps growing.
2. **Compute on each phone.** Rejected: every phone repeats the work, phones that just opened
   the app have no memory of the last few minutes, and two riders could see different marks.
3. **Logic in the backend.** Rejected: breaks AGENTS.md rule 4 and can't be reused offline.

**Using BART's alert text:**

1. **Labels only (picked).** Simple phrase matching attaches an alert to a mark the data already
   found. A bad match can at worst link the wrong notice, never draw a false mark.
2. **Draw from the text.** Rejected: free text is too unreliable to draw from.
3. **An AI model reads the text.** Rejected: costs money, adds an outside service, and its
   answers can change from run to run.

### 4.2 The data

`bart-math` exports this shape. The backend sends it as is.

```ts
interface Disruption {
  /** Stable while the disruption lasts: kind, line, direction, first and last station. */
  id: string;
  kind: "no-service" | "delayed";
  cause: "schedule" | "canceled" | "late-trains" | "held-train";
  lineId: string;
  /** null when both directions are affected. */
  directionId: 0 | 1 | null;
  /** In travel order (for both directions, in direction 0's order). At least 2. */
  stationIds: StationId[];
  /** "delayed": the median delay of the late trains in the stretch. */
  delaySec?: number;
  /** "no-service" from the schedule: when trains return today, in service-day seconds. */
  untilSec?: number;
  /** A bus line serves these stations today. */
  busBridge?: boolean;
  /** Matched alerts (§4.6). May be empty. */
  alertIds: string[];
  /** When it was first seen. Carried over from `previous` while the id is unchanged. */
  sinceMs: number;
}

function deriveDisruptions(
  staticData: BartStaticData,
  overlay: RealtimeOverlay,
  params: {
    now: Date;
    /** The trains the watcher derived for this update (`deriveTrainPositions`). */
    trains: readonly TrainPosition[];
    /** False when the trip-updates feed is stale. Live rules then don't run. */
    liveFresh: boolean;
    alerts?: readonly { id: string; header: string; description: string }[];
    /** The last result, for steadiness (§4.3) and `sinceMs`. */
    previous?: readonly Disruption[];
    /** Recent samples per trip, oldest first, for held trains. */
    delayHistory?: ReadonlyMap<string, readonly TrainDelaySample[]>;
  },
): Disruption[];

interface TrainDelaySample {
  atMs: number;
  delaySec: number;
  previousStationId: StationId;
  nextStationId: StationId;
  /** Predicted arrival at `nextStationId` in Unix epoch ms (set when `IN_TRANSIT`). */
  predictedArrivalMs?: number;
}

interface HeldTrainInfo {
  nextStationId: StationId;
  heldSec: number;
  heldSinceMs: number;
}

function deriveHeldTrains(
  trains: readonly TrainPosition[],
  delayHistory: ReadonlyMap<string, readonly TrainDelaySample[]> | undefined,
  nowMs: number,
): Map<string, HeldTrainInfo>;

function annotateHeldTrains(
  trains: readonly TrainPosition[],
  heldByTrip: ReadonlyMap<string, HeldTrainInfo> | undefined,
): TrainPosition[];
```

`TrainPosition` also carries optional `heldSec` and `heldSinceMs` when `deriveHeldTrains` flags a train.

**Station order.** The rules need each line's stations in order. For each line and direction,
use the stop order of the longest trip pattern in the timetable. The web app already does this
for its line pages (`getOrderedStationsForLine`). Move that logic into `bart-math` and have the
web reuse it.

### 4.3 The rules

**Closures from the schedule.** For the service day of `now`:

- **Holiday check first.** If the calendar _adds_ a regular weekly service to this date, it's a
  holiday running another day's timetable, such as Sunday service on Christmas. That's not a
  disruption, so this rule makes no marks that day. In the current dataset this check cleanly
  separates the 4 holidays (Sep 7, Nov 26, Dec 25, Jan 1) from the 15 special-service days.
  None of the special-service days adds a service. On those days, BART lists the normal service
  as removed, and a replacement service with a narrow date range runs instead.
- **Whole line off.** A rail line has trips in the services removed today and none in the
  services running today. Mark the whole line, both directions, from 30 minutes before the
  removed service's first trip until its last trip ends.
- **Part of a line off.** Take the line-to-line hops between stations that the removed services
  run in the window [now − 30 min, now + 60 min] and that the running services don't. Join
  touching hops into stretches per line and direction. When both directions close over the same
  stations, merge them into one with `directionId: null`.
- **`untilSec`** is the first time today a running service crosses the stretch again. It's
  absent if none does.
- **`busBridge`** is true when a bus line's trips today stop at 2 or more of the stretch's
  stations.

This finds the Fremont weekend closures (Aug 29–30, Sep 12–13, Sep 26–27), the Nov 14–15
closure south of 24th St, and Red and Green off all day this Sunday, Dec 6. It finds nothing on
regular days. On three Saturdays (Aug 22, Sep 5, Sep 19) it also marks a few stretches around
6 am, where the replacement timetable starts later than usual. With `untilSec`, those read
"until …", which is accurate.

**Closures from the live feed.** On a line and direction, a hop is closed when 2 or more trips
were due to cross it in [now − 30 min, now + 30 min] and every one of them either (a) is
explicitly `canceled` or skips an end of the hop, or (b) silently drops out of the feed during a
broad live update (`>= 40%` of already-started, still-running scheduled realtime rail trips present
in `overlay.trips`, `firstDep <= timeSec + 300 && lastArr > timeSec + 120`, excluding eBART
`unmatchedStopIds`) with zero live static, delayed, or matching unscheduled `ADDED` trains traversing
that hop. Sparse overlays (`< 40%` coverage) still require explicit cancellations/skips so synthetic
unit fixtures never false-alarm.

**Delayed stretch.** Per line and direction, order the live-tracked trains (`realtime: true`)
along the line. Find runs of trains next to each other, with no on-time train between them,
where each is late:

- **To start a mark,** each train must be 5+ minutes (300 s) late, with at least 2 trains.
- **To keep a mark** already in `previous`, 3+ minutes (180 s) is enough. This applies to
  trains on the same line and direction that sit inside that earlier stretch, or one station
  beyond either end.

The stretch runs from the rearmost late train's previous station to the frontmost one's next
station. `delaySec` is the median delay of those trains. When both directions of a line have
delayed stretches that share stations, they merge into one with `directionId: null`, covering
both, with the median taken over all their trains.

**Held train (`T-32`).** Using a 15-minute sliding `delayHistory` window (`heldWindowMs = 900_000`) keyed by `tripId`, `deriveHeldTrains` tracks each live train's `predictedArrivalMs` (`nowMs + etaNextSec * 1000` while `IN_TRANSIT`) at the same `nextStationId`. When the ETA slips by ≥4 minutes (`heldSlipSec = 240`) over at least 3 minutes (`heldMinElapsedMs = 180_000`) from its lowest sample on that stay without advancing to the next station, the train gets `heldSec` and `heldSinceMs`. While `AT_STATION` (`etaNextSec === 0`), `toTrainDelaySample` omits `predictedArrivalMs` and compares `delaySec` (which includes `departureDelaySec`) so normal 4–9 minute scheduled layovers never false-alarm while real platform holds still trigger. A held train marks those two stations even on its own, since one stuck train often means the line is blocked. If it sits inside a delayed stretch, it adds to that stretch (`cause: "held-train"`) instead of making a second mark.

**Merging and steady IDs.** Closures merge both directions only when their station sets match
exactly. Delayed stretches merge when they share 2 or more stations. Disruption `id`s carry over
from `previous` by overlap so a moving delay keeps its original `sinceMs` start time.

**Overlaps.** There's one disruption per line, direction, and stretch. A closure wins over a
delay on the same stations.

### 4.4 The watcher (backend)

`apps/backend/src/disruptions/watcher.ts` subscribes to the snapshot store. It holds no
transit logic, only memory and timing:

- **Runs once per trip-updates update** (every 10 s), not per request, and reruns every 60 s while
  the feed is stale so schedule closures don't freeze. It derives positions once, appends each
  live-tracked train's sample to `delayHistory`, calls `deriveDisruptions`, and keeps the result.
- **History is trimmed** to the last 15 minutes (`historyMs = 900_000`). Trips gone for 15 minutes are dropped. Each update also computes `heldByTrip` (`deriveHeldTrains`), feeds `annotateHeldTrains` into `deriveDisruptions`, and exposes `heldTrains()` so `/v1/trains`, `/v1/trains/:tripId`, and `train:position` carry `heldSec`/`heldSinceMs` (cleared once the feed exceeds the 2-minute staleness grace).
- **No flicker.** A live disruption that's missing from one result is kept until it's missing
  from 2 updates in a row.
- **Feed gaps.** While the trip-updates feed is stale (over 30 s old, the existing
  threshold), the watcher keeps showing its last live disruptions for up to 2 minutes, then
  drops them. Schedule closures don't depend on the feed, so they stay.
- **Errors.** If `deriveDisruptions` throws, the watcher logs it once and keeps the last good
  result. `/v1/trains` never fails because of disruptions. The trains router accepts a
  `disruptions()` callback rather than coupling directly to the watcher class.
- **After a restart,** schedule closures come back on the first run and live ones after one or
  two updates. `sinceMs` starts over. Nothing is stored on disk (AGENTS.md rule 3).

The watcher is what the maintainer asked for to handle long delays. It's how one delay that lasts
40 minutes reads as one steady mark with a start time, and how a train whose delay keeps growing
is caught.

### 4.5 Fault tolerance

Everything that keeps a bad input from drawing a bad mark, in one place:

| Bad input                                          | What happens                                                                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Stale or missing trip updates                      | Live rules don't run. The last live marks stay up to 2 min, then clear.                                           |
| One train with a strange delay                     | Needs 2 late trains in a row, or a held train whose ETA slips ≥4 min over ≥3 min inside the 15-min window (T-32). |
| Delay over 3 hours or earlier than −10 min         | Treated as feed noise: ignored by the rules, and no badge on that train.                                          |
| Lines with no live data (the OAK connector), buses | Left out of the live rules. Trains on them get no badge.                                                          |
| Stops the feed couldn't match to our data          | Already `realtime: false` per train, so left out.                                                                 |
| Holiday timetables                                 | The holiday check (§4.3).                                                                                         |
| A delay hovering near the threshold                | Start at 5 min, keep at 3 min, and the 2-update rule before clearing.                                             |
| Alert text that doesn't match                      | The mark still shows, and the chip links to Alerts in general.                                                    |
| The disruption math throws                         | The last good result is kept, and trains are served as usual.                                                     |
| An unknown station or line id reaches the web app  | That disruption is skipped. The rest still draw.                                                                  |
| An older backend with no `disruptions` field       | The web app treats it as an empty list.                                                                           |

### 4.6 Matching alerts (labels only)

The input is each alert's `id`, `header` and `description`, compared case-insensitively.
Every name comes from `bart-data`:

- **Line names:** each line's color name ("Yellow"), and its terminal names and codes (such as
  `"SFO"`) taken from route long names ("Antioch", "Richmond", "Dublin/Pleasanton"), so "the
  Antioch line" matches Yellow.
- **Directions:** "in the SFO direction" and "toward Antioch" match the direction whose
  terminal has that name.
- **Station & place names:** each station and terminal name, slash-split parts, codes like `"SFO"`, slash-spacing variants (`"16th Street/Mission"`, `"16th Street Mission"`), and common BART abbreviations (`"Street"` → `"St."`/`"St"`, `"International"` → `"Int'l"`/`"Intl"`).
- **Kind words:** delay words ("delay", "minute delay", "held", "single tracking",
  "share/sharing one track", "reduced service") fit `delayed`. Closure words ("no service",
  "no <line> line service", "no rail/BART/train service", "closed", "shut down", "bus bridge",
  "(free) buses (will) replace trains", "not stopping at", "suspended", "will not run",
  "not running") fit `no-service`, and closure line/station matching
  scopes to the closure sentence(s) whenever they name a line, station, or systemwide (ignoring
  detour sentences on other lines; falling back to the full alert text only if they name none).
  "Systemwide" fits every line (when an alert mentions both reduced-service delays and specific
  line closures, "Systemwide" only applies to the kind whose sentence contains it).

An alert attaches to a disruption only when it names that disruption's line (or says
systemwide) **and** its kind words fit, or when no line is named and the alert matches 2+ stations
on the stretch (or 1+ station for a single-station `no-service` / skip-stop alert). If the alert also names stations, it goes only to the disruption whose stretch
includes them. Elevator alerts never attach to stretches.

### 4.7 API

`GET /v1/trains` adds `disruptions: Disruption[]` to its response, and each `TrainPosition` on `GET /v1/trains`, `GET /v1/trains/:tripId`, and `socket.io` `train:position` carries optional `heldSec` and `heldSinceMs` when held. With `?lineId=`, only that line's disruptions are sent. Nothing else changes on `/v1/trains`; the map already polls it every 10 s.

### 4.8 Drawing it (web)

- `fetchTrains` / `useLiveTrains` pass `disruptions` through, using `[]` when it's missing.
- `MapOverlayState` gains `disruptions` and `elevatorStationIds` (derived in `MapView` from alerts
  with `source === "elevator"`).
- **Stretch geometry (`apps/web/src/lib/map-disruptions.ts`).** `sliceLineBetween` cuts `MAP_LINES`
  between two stations by mapping stations onto stitched tracks (`track-snap.ts`), keeping each
  feature's direction and `offset`. Closed stretches are cut out of the base `bart-lines` source via
  `splitLinesForClosures` (`closedBy: <disruption id>`) rather than masked with a background stripe,
  which would show over land and water. `apps/web` uses build-time `MAP_LINE_STATION_ORDERS` (`apps/web/src/generated/map-geo.ts`) so the client never pulls full `BartStaticData` or `timetable.json` into its bundle.
- **Chip wording (`disruptionLabel`).** Stations use their map label (the part before `"/"`), so
  e.g. `"24th Street"` or `"San Francisco International Airport"`. Canceled-trip closures read
  `"No trains A–B"` with no `"today"` or `"until"`. `"Held near X"` applies only to two-station
  stretches (where `X` is the station the train left); held trains inside longer delayed stretches
  use the run's delay label.
- **Layers in `buildMapStyle`, bottom to top** (MapLibre symbol collision runs top-down, so labels
  win over callouts/badges, while `bart-trains`/`bart-trains-top` stay last):
  - `bart-disruption-glow`: line on `bart-disruptions` (`LineString`), `signalAttention` (opacity
    0.55–0.65 below zoom 11, 0.5–0.6 above, width `11/14 + (sharedCount - 1) * 3/4`, blur 6, faded to 0.12 when filtered out)
  - `bart-lines-casing` (when theme defines `--line-casing`) and `bart-lines`: filtered with `["!", ["has", "closedBy"]]`
  - `bart-selected-corridor` (when a train is selected): remaining corridor highlighted at full opacity over dimmed base lines
  - `bart-disruption-ghost`: dashed line (`[2, 2]`, butt caps, opacity 0.35 faded to 0.1) on
    `bart-lines` filtered to `["has", "closedBy"]`
  - `bart-stations`, `bart-station-selected` (selected station ring), `bart-sync-stations-ring` (active Train Sync pins)
  - `bart-elevator-badges`: symbol on `bart-stations` filtered to `elevatorStationIds`, 14 px badge
    drawn on demand (`elevator:<surface2>:<text1>`), offset `[8, -8]`, allow-overlap and
    ignore-placement true
  - `bart-train-delays`: symbol on `bart-trains` filtered to `["has", "delay"]` (live trains 3+ min
    late, `+N` pill, purple `--signal-attention` for late or pink `--signal-critical` when held)
  - `bart-corridor-etas` (when a train is selected): stretchable upcoming-stop ETA pills along the corridor (`+Nm` highlighted)
  - `bart-station-labels`
  - `bart-disruption-chips`: symbol on `bart-disruptions` (`Point`), filtered by `activeLineIds`
    when filtering, directional callout bubble (`calloutImageId(t.surface2, t.borderStrong, anchor)`)
  - `bart-train-delay-rings`, `bart-trains`, `bart-trains-top` (kept last above symbols/rings)
- **Style updates & tap priority.** `MapCanvas` keys style rebuilds on `activeLineIds.join(",")`,
  `JSON.stringify(disruptions)`, and `elevatorStationIds.join(",")` so 10 s train polls don't
  call `setStyle` needlessly. When a line filter is active, glow/ghost taps ignore filtered-out
  lines. `resolveMapTap` resolves direct train > station label > disruption chip > finger-reach
  train > station circle / elevator badge > marked stretch.
- The marks follow Neon's mobile map layout (`T-30`). Chips are map symbols, so they move with
  the map and stay under the bottom sheets.

## 5. Checking it

**Tests**

- **`bart-math` (synthetic fixtures):**
  - delay runs, the 5- and 3-minute thresholds, a lone late train (no mark)
  - a held train, and the noise limits
  - `liveFresh: false`
  - live closures from canceled trips
  - a removed service with and without a replacement, `untilSec`, and the holiday check
  - alert matching on sample sentences written for the tests (not copied from BART)
- **`bart-math` (real dataset, invariants only):** no schedule closures on any date without
  calendar exceptions, at 6 am, noon, 6 pm and 11 pm. None on any date that adds a weekly
  service. Every closure's stations are on its line.
- **Backend:**
  - the watcher keeps its last result when the math throws
  - the 2-update rule and the 2-minute staleness limit
  - `/v1/trains` carries `disruptions` and still serves trains when the watcher fails
- **Web:**
  - a slice between two neighboring stations ends within 30 m of each station
  - a whole-line slice is as long as the line, within 1%
  - the style has the new layers, and badges filter to late live-tracked trains

**On the real map** (tracked in [`REAL-WORLD.md`](REAL-WORLD.md))

- **Sunday, Dec 6:** Red and Green should be ghosted all day with "No Red trains today" and
  "No Green trains today". This only works if it lands before Sunday.
- **The next weekday rush with a delay alert:** the glow, chip, minutes badges, and matched
  alert should all agree. This needs no BART calls from the dev machine: it reads the deployed
  backend.

**Landing:** the change touches the backend and `bart-math`, so the push restarts Northflank
and ends live syncs. Land it outside rush hour.

## 6. Claude's calls

The maintainer picked the look (§3): fade-and-glow stretches with a chip, the minutes badge,
and the elevator corner badge with its "no" line. The maintainer also picked the build approach
(§4.1) and asked for the watcher. These are Claude's calls; change them here if they read wrong:

- the numbers: 5 min to start a delay mark, 3 min to keep it, 2 trains, held = 3 more minutes
  in 5 minutes, the 3-minute badge, the 2-minute feed-gap limit, and the schedule window
  [−30 min, +60 min]
- "until 7:12 am" on closures where trains come back later that day
- where taps go (Alerts for stretches, the station page for elevators)
- chips and minutes badges hide when crowded; trains and elevator badges never do
- this file's place (`docs/DISRUPTIONS.md`, like `OFFLINE.md`) instead of a dated spec folder

**Left to the builder:** chip drawing details, exact glow width and blur, how far badges sit
from the arrow, and whether the schedule-closure part is cached per few minutes. It changes
only at timetable boundaries.

**Later:** offline mode (`OFFLINE.md`) could run the schedule-closure rule on the phone, since
it needs only the timetable. Missing-corridor-flow closures above were tuned and verified against the
Dec 7 PM meltdown logs + all existing replay baselines with zero false positives.
