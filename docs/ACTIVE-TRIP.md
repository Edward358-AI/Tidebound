# Start a Trip — Guided Live Trip & Local Ride Logbook (Web)

**Status:** Shipped (Slices 1–4 implemented on `neon`, 2026-12-08 — decisions locked 2026-12-04)  
**Date:** 2026-12-04 (updated 2026-12-08)  
**Scope:** `packages/bart-math`, `packages/bart-ui`, `apps/backend`, `apps/web` *(extends existing `/v1/push/alarms` with optional `kind: "boarding"`, zero new session stores or trip endpoints)*

Pulls a web-friendly manual version of **"Start a ride"** ([`docs/PLAN.md`](PLAN.md) §3 & §9) forward into Phase 2 by reusing Tidebound's Train Sync v2 check-in & live-tracking engine ([`docs/sync-rework.md`](sync-rework.md), [`docs/SYNC-MAP.md`](SYNC-MAP.md)), offline `bart-math` estimation ([`docs/OFFLINE.md`](OFFLINE.md)), and Web Push Stop Alarms.

Riders can tap **Start trip** on any itinerary in `/plan`, follow live leg-by-leg guidance with 1-tap check-ins, automatic delay replanning, `/map` pin highlighting, and default-on exit alarms on `/trip`, and automatically save a local **Ride Receipt** into an on-device **Logbook** (recording both solo trips and completed Train Sync rides, with mileage, fare totals, and station/line completion).

---

## Core Architecture & Privacy Invariants

All design choices preserve Tidebound's architecture (`AGENTS.md`, [`docs/PLAN.md`](PLAN.md) §4):

1. **100% client-side active trip & logbook (zero server session state, zero PII, zero GPS):**
   - Unlike multi-rider Train Sync (which requires server-authoritative `socket.io` rooms so 2–5 devices stay consistent), a solo trip needs **zero** coordination with other people.
   - The active trip session and saved ride logbook live strictly in browser `localStorage`. Backend restarts never drop an active ride, and rides keep working with zero signal inside the Transbay Tube or Berkeley Hills tunnels.
2. **Zero backend trip state (minimal `/v1/push/alarms` extension only):**
   - Live updates come from existing `LiveDataProvider` (`fetchOverlay` / `fetchAlerts`), `subscribeTrain(tripId)` (`socket.io`), and station ETDs (`fetchDepartures`).
   - Background pre-boarding (`T - 10 min`) and exit/transfer stop alerts both reuse the existing `POST /v1/push/alarms` endpoint via an optional backward-compatible `kind: "arrival" | "boarding"` field (4-hour ephemeral TTL, storing only an anonymous `(tripId, stopId, kind, leadMinutes)` and Web Push subscription—zero trip sessions or ride history on the server).
3. **Pure transit math in `@tidebound/bart-math`:**
   - State evaluation, replanning (`replanActiveTrip`), track-shape mileage (`computeLegDistanceMeters`), and logbook aggregates (`computeLogbookStats`) live as pure `(staticData, overlay, ...) => result` functions.
   - **No hard-coded stations or lines:** Station counts, rail line counts, transfer rules, and bus-bridge buffers come straight from `@tidebound/bart-data`.
4. **Phase 3 Mobile ready:**
   - The exact same `bart-math` state machine, receipt schema, and logbook statistics carry over unchanged to Phase 3 Expo mobile (`docs/PLAN.md` §9), where GPS geofencing, velocity boarding detection, and iOS Live Activities / Android Live Updates simply feed the same engine.

---

## §1. Entry Points, Navigation & Where the Logbook Lives

### 1.1 Starting a Trip from `/plan`

- **Action button in `ItineraryCard` (`apps/web/src/components/transit/ItineraryCard.tsx`):**
  - Inside an expanded itinerary card on `/plan`, add a primary **`Start trip`** button (`Button` `variant="primary"`) in the card action footer beside/above the existing `"Other fares"` disclosure and leg `"Set stop alarm"` controls.
- **Current service-day gate:**
  - GTFS-RT (`TripUpdates` & ETDs) applies only to the active service day.
  - When a user searches a future date (`serviceDate !== currentServiceDate`), keep **`Start trip`** disabled (or replace with a muted caption `"Available on <Formatted Date> — live tracking runs on today's trains"`).
  - If the itinerary's `departureSec` is already more than 10 minutes in the past (`nowSec > itinerary.departureSec + 600`), keep **`Start trip`** disabled with `"Train already departed"` so riders don't start an expired card.
- **On click:**
  - Creates an `ActiveTripSession` persisted in `localStorage` (`STORAGE_KEYS.activeTrip`) and navigates straight to **`/trip`**.
  - **1-tap re-entry shortcuts:**
    - Logbook rows offer **`Ride again`** → links to `/plan?from=<origin>&to=<dest>&mode=now`.
    - Completed Ride Receipts offer **`Plan return trip`** → links to `/plan?from=<dest>&to=<origin>&mode=now`.

### 1.2 Dedicated Active Route: `/trip`

- **Why `/trip` instead of overloading `/plan`:**
  - Riders actively riding BART still occasionally open `/plan` to check a later train or look up a fare for someone else. Keeping `/trip` separate preserves `/plan` for searching without tearing down the live trip.
- **Navigation & shell treatment:**
  - Mobile `Header` (`apps/web/src/components/shell/Header.tsx`) shows title `"Active trip"`.
  - Both `Header` and `BottomNav` keep **`Plan`** highlighted when `pathname === "/trip"` or `pathname.startsWith("/plan")` (matching how `/stations` highlights `Departures`).
  - When an active trip is running, `/plan` displays a slim top banner: **`Active trip in progress · <Origin> → <Destination> · Open ›`** linking to `/trip`.
  - If a rider navigates to `/trip` with no active trip stored, show a concise empty state with **`Plan a trip`** (`/plan`) and **`View logbook`** (`/plan/logbook`).

### 1.3 Where Past Trips (the Logbook) Live (Locked)

`BottomNav` is already at its 6-item 360 px width limit (`Home`, `Sync`, `Plan`, `Arrivals`, `Map`, `Alerts` — [`docs/SETTINGS.md`](SETTINGS.md) §2), and the compact desktop `Header` (`768px–1023px`) is full before the `Settings` gear. Adding a 7th top-level nav item is therefore ruled out.

**Locked home: `/plan` segmented switcher (`Plan` | `Logbook`) backed by `/plan` and `/plan/logbook`:**

- **On `/plan` and `/plan/logbook`:** Render a compact `SegmentedControl` (`Plan` ↔ `Logbook`, linking between `/plan` and `/plan/logbook`) near the top of the page. Both routes highlight `Plan` in `Header` / `BottomNav`.
- **On `/plan` empty state (no `From`/`To` selected yet):** Beneath the 1-line `"Pick your origin and destination stations..."` prompt, show a lightweight **"Recent rides"** strip (up to the last 3 saved rides with `Origin → Dest`, duration/date, 1-tap **`Ride again`** link, and **`Open logbook ›`** → `/plan/logbook`).
- **Why this wins over alternatives:**
  1. *Inline below `/plan` results:* Gets buried below the `"Later trains"` button during searches and creates DOM bloat once a commuter accumulates 50–200 rides.
  2. *On Home (`/`):* `/` must stay an above-the-fold live commute dashboard (`SETTINGS.md` §5, `DESIGN.md`); past ride history would crowd saved-station departure boards.
  3. *Inside `/settings`:* `/settings` is for configuration and backup, not browsing history—though `/settings#data` is the right place for Logbook JSON export, import, and clear controls (§4.5).
  4. *Dedicated `/plan/logbook` route:* Deep-linkable, clean browser Back behavior, zero impact on `/plan` search performance, and plenty of room for lifetime stats, station completion, line progress, and expandable Ride Receipts.

### 1.4 Dashboard `/` Upcoming Strip & `/notifications`

- Extend `buildUpcomingAlerts` (`apps/web/src/lib/upcoming-alerts.ts`) to include active-trip items (`active-trip-boarding`, `active-trip-transfer`, `active-trip-live`) alongside Stop Alarms and Train Sync:
  - Appears at the top of `/` (`HomeView` Upcoming strip) with `"Open"` → `/trip`, and in `/notifications` + Header Bell dot while a trip is active.
  - Suppresses duplicate standalone `StopAlarmAlertItem` rows on `/` when that alarm is auto-managed by the active trip (`alarm.sourceActiveTripId === activeTrip.id`), keeping one clean card per active journey.
  - Completed rides stored in the Logbook never appear in the Upcoming strip.

### 1.5 Mutual Exclusivity with Train Sync (Either / Or)

A rider can have **either** an active non-completed Train Sync **or** an active non-completed solo trip—never both at the same time:

- **Starting a solo trip while a Train Sync is active (`/plan`, `ItineraryCard` / `PlanView`):**
  - When an active non-completed Train Sync exists (`activeSync` with non-expired session `status !== "COMPLETED"`), disable **`Start trip`** and show an inline notice: `"Finish or leave your active Train Sync (<CODE>) before starting a solo trip."` with a link to `/sync/<CODE>`.
- **Starting or joining a Train Sync while a solo trip is active (`/sync` `SyncHomeView`, `/sync/[code]` `SyncRoomView`):**
  - When an active non-completed solo trip exists (`activeTrip && activeTrip.planStatus !== "COMPLETED"`), disable create/join submission in `SyncHomeView` and `SyncRoomView`'s `handleJoinRoom` form with an inline notice: `"End your active trip before starting or joining a Train Sync."` with a link to `/trip`.
- **Automatic unlock on completion/exit:**
  - Once either mode reaches `COMPLETED` (or the rider taps **End trip** / **Leave sync**), the other mode immediately unlocks.

---

## §2. Live Guided Trip State Machine & Replanning (`packages/bart-math`)

### 2.1 Shared State Machine with Train Sync v2

Extract or reuse the single-rider progress logic from [`packages/bart-math/src/sync-progress.ts`](../packages/bart-math/src/sync-progress.ts) into `packages/bart-math/src/active-trip.ts`:

- **Reused status enum (`RiderLegStatus`):**
  - `WAITING` → `BOARDING_PROMPT` → `BOARDED` → `ARRIVAL_PROMPT` → `ARRIVED` / `LIKELY_ARRIVED`
  - Recovery states: `ASSUMED_MISSED`, `MISSED`, `MISSED_STOP`
- **Reused timing constants (`sync-progress.ts`):**
  - `BOARDING_LEAD_SEC = 600` (`T - 10 min` before live departure)
  - `TRANSFER_LEAD_SEC = 600` (`T - 10 min` before connecting departure)
  - `AUTO_MISS_AFTER_SEC = 120` (`+2 min` past live departure on Leg 0)
  - `TRANSFER_AUTO_MISS_AFTER_SEC = 240` (`+4 min` past live departure on transfer legs)
  - `AUTO_MISS_GRACE_MS = 75_000` (75 s grace window in `ASSUMED_MISSED` before committing `MISSED`)
  - `ARRIVAL_LEAD_SEC = 300` (`T - 5 min` before final-leg arrival)
  - `QUIET_ARRIVAL_AFTER_SEC = 300` (`+5 min` past final-leg arrival → `LIKELY_ARRIVED`)
  - `UNDO_WINDOW_MS = 300_000` (5 min window for `"Not on this train?"`, `"I actually made it"`, `"Still on the first train?"`, and `"Oops, missed my stop"`)
- **Reused pure helpers from `sync-progress.ts`:**
  - `hasLegStartedDeparting` (strict `resolveDepartures` `"Leaving"` latch into `departedLegTripId` for `/map` pinning)
  - `deriveRiderLiveTrainStatus` (next stop, ETA, delay, stop index)
  - `deriveMissedStopRecovery` (next non-skipped station ahead + return platform/train)
  - `isGhostUnconfirmedLeg` (detects unconfirmed scheduled trips within 20 min when live feeds are flowing)
  - `hasSkippedTripDeparted` (clears `skippedTripId` once the skipped train has actually departed)

```mermaid
stateDiagram-v2
    [*] --> WAITING : "Start trip from /plan"
    WAITING --> BOARDING_PROMPT : "T - 10 min before live dep"
    BOARDING_PROMPT --> BOARDED : "Tap Boarded"
    BOARDING_PROMPT --> MISSED : "Tap Missed -> replan"
    BOARDING_PROMPT --> ASSUMED_MISSED : "Live dep + 2m (4m transfer) & departed"
    ASSUMED_MISSED --> BOARDED : "Tap I actually made it (Undo)"
    ASSUMED_MISSED --> MISSED : "75s grace expires -> replan"
    BOARDED --> WAITING : "Transfer reached -> activeLegIndex++"
    BOARDED --> ARRIVAL_PROMPT : "Final leg T - 5 min before arr"
    MISSED --> WAITING : "Next itinerary computed"
    ARRIVAL_PROMPT --> ARRIVED : "Tap Arrived -> save receipt"
    ARRIVAL_PROMPT --> MISSED_STOP : "Tap Missed stop -> return card"
    ARRIVAL_PROMPT --> LIKELY_ARRIVED : "Live arr + 5 min -> save receipt"
    LIKELY_ARRIVED --> MISSED_STOP : "Oops missed stop (5m window)"
    MISSED_STOP --> ARRIVED : "Return ride confirmed -> save receipt"
    ARRIVED --> [*]
```

### 2.2 `ActiveTripSession` Data Model

```ts
export type ActiveTripPlanStatus =
  | "ON_TRACK"
  | "ADJUSTED"
  | "BROKEN"
  | "NO_SERVICE_REMAINING"
  | "COMPLETED";

export interface CompletedLegRecord {
  tripId: string;
  routeId: string;
  lineId: string;
  headsign: string;
  originStationId: StationId;
  destinationStationId: StationId;
  scheduledDepartureSec: number;
  actualDepartureSec: number;
  scheduledArrivalSec: number;
  actualArrivalSec: number;
  departureDelaySec: number;
  arrivalDelaySec: number;
  stopCount: number;
  intermediateStationIds: StationId[];
  distanceM: number;
}

export interface ActiveTripSession {
  id: string;
  version: 1;
  serviceDate: string;
  startedAtMs: number;
  originStationId: StationId;
  destinationStationId: StationId;
  fareCategory: FareCategoryKey;
  itinerary: TripItinerary;
  planStatus: ActiveTripPlanStatus;
  lastBreakReason?: SyncBreakReasonKind | null;
  lastChangeSummary?: string | null;
  nextServiceSec?: number | null;
  autoAlarmEnabled: boolean;
  /** Progress state (mirrors SyncRiderProgressState without multi-rider fields). */
  progress: RiderLegStatus;
  activeLegIndex: number;
  boardedTripId: string | null;
  departedLegTripId: string | null;
  previousBoardedTripId: string | null;
  progressUpdatedAtMs: number;
  assumedMissedAtMs: number | null;
  assumedMissedTripId: string | null;
  undoDeadlineMs: number | null;
  quietArrivalSuppressedUntilMs: number | null;
  skippedTripId: string | null;
  skippedOriginStationId: StationId | null;
  skippedDepartureSec: number | null;
  missedStopRecovery: MissedStopRecovery | null;
  liveTrainStatus: RiderLiveTrainStatus | null;
  /** Snapshot of legs actually ridden so far (for accurate receipts after replans/transfers). */
  completedLegs: CompletedLegRecord[];
  /** Standby itinerary computed when entering ASSUMED_MISSED, discarded if rider taps Undo. */
  standbyItinerary?: TripItinerary | null;
  /** Set once finalized into the Logbook so /trip shows the Ride Receipt cleanly. */
  savedReceiptId?: string | null;
}
```

### 2.3 Continuous Replanning (`replanActiveTrip`)

Add `replanActiveTrip(data, overlay, session, now)` in `packages/bart-math/src/active-trip.ts`:

1. **Re-resolve active and remaining legs:**
   - Update every leg from `activeLegIndex` onward against `overlay` (new `departureSec`, `arrivalSec`, `departureDelaySec`, `arrivalDelaySec`, skipped stops, or canceled status) and recompute transfer `waitSec` / `marginSec`.
2. **Broken-trip detection:**
   - A trip becomes `BROKEN` if any remaining leg is canceled, skips its boarding or alighting stop, is flagged by `isGhostUnconfirmedLeg`, or produces a transfer `marginSec < 0` (also respecting `MIN_BUS_TRANSFER_BUFFER_SEC = 600` when transferring off a `kind === "bus"` leg).
   - **Canceled train while `BOARDED`:** Clears `boardedTripId`, resets `progress = "WAITING"` at the train's last/next reachable station, and automatically calls `planTrip` for a replacement (matching `sync-rework.md` §12.4 #13).
   - **Already `BOARDED` on a still-running leg whose downstream transfer broke:** Locks the rider onto `boardedTripId` at their current/upcoming `stopIndex` (same `lockedTrip` constraint as Train Sync v2) and plans a replacement from downstream stops forward so the app never tells an in-motion rider to teleport onto an earlier train.
3. **Calm `ADJUSTED` vs hysteresis:**
   - If the active itinerary remains feasible and shifts by `< 60 s`, update times silently (`ON_TRACK`).
   - If times shift by `>= 60 s` (or a replacement plan beats the current broken/badly delayed itinerary by `>= 180 s` hysteresis), set `ADJUSTED` with `lastChangeSummary` and trigger `ChangedValue` 1200 ms underline highlights on changed times/platforms.
   - If `planTrip` finds no remaining service, set `NO_SERVICE_REMAINING` with `nextServiceSec` (first train tomorrow / next active service window).

### 2.4 Rider Controls on `/trip` (Focused Parity with Train Sync v2)

Keep the `/trip` UI clean and solo-focused—omitting multi-rider `MergeDiagram`, `RiderList`, Host controls, and `CarPicker` (though `trainLength` from ETD can still appear quietly on the live train line):

- **Pre-boarding (`WAITING` / `BOARDING_PROMPT`):**
  - Hero leg card: line bar, destination headsign, platform number, live countdown + clock time (`~` when offline/estimated), and delay badge.
  - **`Boarded`** (primary) and **`Missed`** (secondary) buttons once inside `T - 10 min` (`BOARDING_PROMPT`).
  - Before `T - 10 min`: quiet **`Skip this train`** secondary link (sets `skippedTripId`, searches next departure from `leg.originStationId`, clears once the skipped train leaves).
- **In-transit (`BOARDED`):**
  - Live progress strip from `liveTrainStatus`: e.g. `"On Yellow train toward Antioch · Next: MacArthur in 3 min (+1 min)"` (plus `Held (+Nm)` warning if `heldSec >= 240`).
  - Expandable upcoming-stops list (`deriveUpcomingStops`) showing remaining stops to your exit/transfer station with live ETAs.
  - Quiet **`Not on this train?`** undo link for 5 min (`UNDO_WINDOW_MS`).
  - Transfer handoff: when `activeLegIndex` advances at a transfer station, show `"Change to <Line> on Platform <N>"` with a 5-min `"Still on the first train?"` undo link.
- **`ASSUMED_MISSED` (75 s grace + 5 min rollback):**
  - Amber attention banner: `"Did you miss the <Time> train? Assuming missed — next train ready."`
  - Actions: **`I actually made it`** (locks onto original train and rolls back any standby switch) and **`Switch to next train`** (commits replacement immediately).
- **Mid-trip edits:**
  - **`Change destination`** button (opens `StationPicker`; if `BOARDED`, keeps rider locked on their current train and replans downstream exits/transfers).
  - **`End trip`** button:
    - If 0 legs were boarded (`completedLegs.length === 0 && progress !== "BOARDED" && progress !== "ARRIVED"`): confirms & discards cleanly without writing an empty entry to the Logbook.
    - If `>= 1` leg was boarded: prompts `"Save partial ride to logbook?"` (`Save & end` / `Discard trip`).
- **Final Arrival (`ARRIVAL_PROMPT` / `LIKELY_ARRIVED` / `MISSED_STOP`):**
  - At `T - 5 min` before final arrival: **`Arrived at <Station>`** (primary) and **`Missed stop`** (secondary).
  - **`Arrived at <Station>`** or `+5 min` quiet completion (`LIKELY_ARRIVED`) snapshots the final leg into `completedLegs`, writes the `RideLogEntry` to the Logbook, sets `planStatus = "COMPLETED"`, and transitions `/trip` into the **Ride Receipt** view (§4.3).
  - **`Missed stop`** (also reachable for 5 min after transfer auto-advance via `previousBoardedTripId`, matching `SYNC-MAP.md`) opens the 1-tap overshoot recovery card from `deriveMissedStopRecovery`: `"Get off at <Next Station> & catch <Line> (Platform N) back"`.

### 2.5 Auto Stop Alarm & Pre-Boarding Push Integration

- **Default ON (`autoAlarmEnabled: true`):** Starting a trip defaults `autoAlarmEnabled` to **`true`**, using `defaultAlarmLeadMin` (`1`, `2`, or `5` min) from `/settings` for exit/transfer stop alarms and a fixed `10` min lead for pre-boarding alerts, with a 1-tap **`Auto stop alarm`** toggle on `/trip` so riders can opt out for any individual ride.
- **When `autoAlarmEnabled` is ON** (and `notificationPrefs.enabled && notificationPrefs.stopAlarms`, silently registering via `registerAlarmPush` with `requestPermission: false`—never triggering a permission popup outside `/settings` per `SETTINGS.md` §3.2):
  1. **Pre-boarding background push (`kind: "boarding"`, `leadMinutes: 10`):**
     - Whenever the active leg enters `WAITING` (Leg 0 or a transfer leg) with `departureSec - nowSec > 600`, silently register an anonymous boarding alarm via `POST /v1/push/alarms` for `(leg.tripId, leg.originStationId, kind: "boarding", leadMinutes: 10, platformCode)`.
     - Fires at **`T - 10 min`** before live `departureSec` (`"Board in ~10 min · <Station>"` with platform/headsign, opening `/trip` on tap), plus `>= 3 min` departure delay shifts, skipped origin stop, and train cancellation—even when the phone is locked or closed.
  2. **Exit / transfer stop alarm (`kind: "arrival"`, `defaultAlarmLeadMin`: `1 | 2 | 5`):**
     - Entering `BOARDED` on any leg immediately cancels any pending `"boarding"` alarm (`DELETE /v1/push/alarms/:id`) and automatically arms an exit Stop Alarm for `(leg.tripId, leg.destinationStationId, kind: "arrival", leadMinutes: defaultAlarmLeadMin, returnPath: "trip")`, tagged locally with `sourceActiveTripId: activeTrip.id`.
  3. **Backend extension (`apps/backend/src/routes/v1.ts`, `apps/backend/src/push/push-service.ts`):**
     - Backward-compatible `pushAlarmBodySchema` / `RegisterAlarmInput`: add optional `kind: z.enum(["arrival", "boarding"]).default("arrival")`, allow `leadMinutes: 10` alongside `1 | 2 | 5` (validating `10` for `"boarding"`), optional `platformCode` (for boarding push copy), and optional `returnPath: z.enum(["map", "trip"])` (deriving push click URL `"/trip"` for `"boarding"` or when `returnPath === "trip"`, keeping `"/map?train=<tripId>"` as default for standalone stop alarms).
     - Dedup key includes `kind` (`endpoint + tripId + kind`); `DELETE /v1/push/alarms` accepts optional `kind` while `DELETE /v1/push/alarms/:id` cancels by exact registration ID.
     - `evaluateAlarms()` compares against `match.departureSec` (falling back to `match.arrivalSec` at terminals if needed) when `kind === "boarding"`, and `match.arrivalSec` when `kind === "arrival"`; persists `kind`, `platformCode`, and `returnPath` in `push-state.json` (same 4-hour ephemeral TTL, zero PII/history).
  4. **Lifecycle cleanup:**
     - Advancing past a transfer station, skipping/missing a train, replanning, finishing, or ending the trip cancels any stale `sourceActiveTripId` alarms (boarding or arrival) and calls `DELETE /v1/push/alarms/:id`—never touching unrelated manual alarms the rider created elsewhere.
  - If background alerts are off in `/settings`, shows the existing `"Alerts disabled · Settings"` inline link while in-tab banners/chimes still run when open.

---

## §3. Live `/map` Integration (Parity with [`docs/SYNC-MAP.md`](SYNC-MAP.md))

Reuse the exact visual grammar and invariants established in [`docs/SYNC-MAP.md`](SYNC-MAP.md) (`apps/web/src/lib/map-style.ts`, `MapCanvas.tsx`, `MapView.tsx`):

1. **Shared highlight engine (`deriveMapActiveTripHighlight`):**
   - Outputs the same `MapSyncHighlight` shape (`trains[]` + `stations[]`) so `MapCanvas.tsx` needs zero new symbol/ring layers.
   - Uses `self` accent (`#22D3EE` dark / `#0891B2` light) and label `"You"`:
     - **Unboarded / pre-`"Leaving"` (`WAITING`, `BOARDING_PROMPT`, `ASSUMED_MISSED`, `MISSED`, or `BOARDED` before `departedLegTripId` latches):** `You` pin sits on `leg.originStationId`; `leg.tripId` (plus downstream transfer `leg.tripId`s) draws as a highlighted arrow **with no duplicate text chip** when present in `trains[]`.
     - **Boarded & departed (`departedLegTripId === activeTripId` and in `trains[]`):** `You` pin rides on the train arrow; downstream transfer legs draw as highlighted arrows without chips.
     - **`MISSED_STOP`:** `You` pin stays on the overshot train (`boardedTripId` / `previousBoardedTripId`) until recovery.
     - **`COMPLETED`:** Clears all active-trip pins (`null`).
2. **Line filter bypass (`visibleTrains`):**
   - Pass active-trip `tripId`s into `visibleTrains(..., highlightedTripIds)` so filtering `/map` to one line never hides the rider's transfer train.
3. **`/map` top strip & detail card parity:**
   - Show a compact Active Trip strip in `MapView` (matching the existing active Sync strip) with `"Back to trip ›"` (`/trip`).
   - Selected-train cards show `"Your active train"` / `"Your next leg"` using the same highlight result.
4. **Single active mode on `/map` (no conflict with Train Sync):**
   - Because solo active trips and Train Sync are mutually exclusive (§1.5), `deriveMapSyncHighlight` and `deriveMapActiveTripHighlight` never compete for the cyan `You` anchor in normal usage. As a defensive fallback against stale storage, `/map` evaluates `deriveMapSyncHighlight(session, ...) ?? deriveMapActiveTripHighlight(activeTrip, ...)`.

---

## §4. Local Ride Logbook & Ride Receipts (`packages/bart-math/src/ride-log.ts`)

### 4.1 Critical GTFS Shape Distance Pitfall

Inspection of `packages/bart-data/generated/shapes.json` confirms BART's `shape_dist_traveled` values are **not** meters or miles (for example, `001A_shp` spans `0` to `32000` over 1,601 points along a ~50 mi Antioch→SFO corridor).

**Rule for `computeLegDistanceMeters(data, leg)` in `packages/bart-math/src/ride-log.ts`:**
- **Never** subtract raw `shape_dist_traveled` values as meters.
- Instead, look up the trip's shape via `resolveTripShapeId(trip, index)` and `getProjectedStopDistances(trip, index)` (`packages/bart-math/src/index-data.ts`).
- When both `originStopIndex` and `destinationStopIndex` project within `MAX_SHAPE_SNAP_ERROR_M` (500 m) and `distA < distB`:
  - Find the shape vertex indices spanning `[distA, distB]` and **sum geodesic Haversine distances point-by-point along the GTFS polyline** (interpolating the first and last sub-segments accurately).
- **Fallback:** For bus bridges or out-of-shape legs (`err > 500 m` or missing shape), sum Haversine distances between consecutive non-skipped platform coordinates along the leg's stop slice.

### 4.2 `RideLogEntry` Schema & Local Storage

Store rides in `localStorage` under `STORAGE_KEYS.rideLogbook = "tidebound.rideLogbook"` (wrapped in `try/catch` for Safari private browsing / storage quota, capped at **1,000 most recent entries**, ~450 KB total):

```ts
export type RideCompletionKind = "arrived" | "likely-arrived" | "ended-early";

export interface RideLogLeg {
  lineId: string;
  routeId: string;
  tripId: string;
  headsign: string;
  originStationId: StationId;
  destinationStationId: StationId;
  scheduledDepartureSec: number;
  actualDepartureSec: number;
  scheduledArrivalSec: number;
  actualArrivalSec: number;
  departureDelaySec: number;
  arrivalDelaySec: number;
  stopCount: number;
  intermediateStationIds: StationId[];
  distanceM: number;
}

export interface RideLogEntry {
  id: string;
  version: 1;
  mode: "solo" | "sync";
  /** Group size when `mode === "sync"` (count only — zero rider names, codes, or PII). */
  syncRiderCount?: number;
  serviceDate: string;
  startedAtMs: number;
  completedAtMs: number;
  originStationId: StationId;
  destinationStationId: StationId;
  legs: RideLogLeg[];
  totalDistanceM: number;
  totalDurationSec: number;
  /** Final arrival delay vs initial itinerary's scheduled arrival (seconds). */
  totalDelaySec: number;
  transferCount: number;
  fareCents: number;
  fareCategory: FareCategoryKey;
  completionKind: RideCompletionKind;
  source: "web-manual" | "mobile-gps";
}
```

- **Fare calculation:** Full completed journeys reuse `calculateFare(data.fares, originStationId, destinationStationId, fareCategory)`. Partial `"ended-early"` rides compute `calculateFare` between the first boarded origin and the last alighted station (since BART charges station-to-station gate fare).

#### 4.2.1 Logging Past Train Sync Rides Locally

Past Train Sync journeys also save automatically into the local Logbook (`mode: "sync"`), strictly on-device with zero server history:

- **Pure receipt builder (`buildSyncRideReceipt` in `packages/bart-math/src/ride-log.ts`):**
  - Takes `(data, { session, riderId, fareCategory, completedAtMs })` and extracts only the local rider's itinerary (`riderPlan`) and ridden legs (computing `computeLegDistanceMeters`, `intermediateStationIds`, actual/scheduled times, delay, and fare).
  - Assigns a deterministic ID (`"sync:<CODE>:<serviceDate>:<riderId>"`) so reopening `/sync/[code]` or receiving repeated socket ticks never creates duplicate entries.
  - Skips stationary 0-leg riders (`riderPlan.legs.length === 0`) so meeting a friend at your own starting station doesn't log a 0-mile train ride.
- **When it triggers:**
  - In `SyncRoomView` (and `HomeView` if an active sync completes while mounted), as soon as the local rider (`myRider`) reaches `"ARRIVED"` or `"LIKELY_ARRIVED"`, upsert the deterministic `RideLogEntry` into `STORAGE_KEYS.rideLogbook`.
  - Keep a small `localStorage` tombstone list (`STORAGE_KEYS.dismissedSyncReceipts`, capped to 50 IDs) so if a user taps **`Remove from logbook`** on a completed Sync room, reloading `/sync/[code]` during its 4-hour TTL does not re-add it.
- **UI treatment:**
  - `SyncRoomView`'s completed state adds a quiet `"Saved to logbook · View ›"` link (plus `"Remove"` undo) alongside **`Sync the ride back`**.
  - `/plan/logbook` tags these rides with a subtle **`Train Sync`** pill (and optional `All | Solo | Train Sync` filter chip) and folds their mileage, duration, fares, and stations into the lifetime totals. No room codes or other riders' names/origins are stored inside `RideLogEntry`.

### 4.3 Ride Receipt View (on `COMPLETED` at `/trip`)

When a ride completes (`ARRIVED` or `LIKELY_ARRIVED`), `/trip` transitions into a clean, border-framed **Ride Receipt**:

- **Header:** `SignalGlyph` (`fine`) + `"Arrived at <Station>"` (or `"Likely arrived · saved to logbook"` with a 5-min `"Actually missed my stop"` recovery link).
- **Route & lines:** `<Origin> → <Destination>` with `LineTag` bars, service date, and start–end clock times (`tabular-nums`).
- **4-stat grid (all `tabular-nums` mono):**
  1. **Duration** (actual ride time)
  2. **Distance** (track miles, e.g. `14.8 mi`)
  3. **Delay** (`On time`, `+4 min`, or `2 min early`)
  4. **Fare** (`$4.65` in the rider's selected `fareCategory`)
- **Leg breakdown:** Compact timeline showing each leg taken, stops passed, and transfer station(s).
- **Actions:**
  - **`Plan return trip`** (primary pill → `/plan?from=<dest>&to=<orig>&mode=now`)
  - **`View in logbook`** (secondary pill → `/plan/logbook`)
  - Quiet **`Remove from logbook`** text button (deletes accidental/test rides cleanly with undo toast).

### 4.4 Pure Logbook Aggregates & Station/Line Completion (`computeLogbookStats`)

Add `computeLogbookStats(data, entries)` in `packages/bart-math/src/ride-log.ts`:

- **Totals:**
  - `rideCount`, `totalDistanceM`, `totalDurationSec`, `totalFareCents`
  - `onTimeCount` & `onTimeRate` (rides with `totalDelaySec <= 180`, matching standard 3-min on-time tolerance)
  - `longestRide` (by `totalDistanceM`), `topCorridor` (most frequent `(originStationId, destinationStationId)` pair)
- **Station completion (derived dynamically from `data.stations` — passing-through rule locked):**
  - `visitedStationIds`: **every station boarded at, transferred at, exited at, OR passed through** on any ridden leg (the union of `leg.originStationId`, `leg.destinationStationId`, and `leg.intermediateStationIds`).
  - `stoppedStationIds`: subset where the rider specifically boarded, transferred, or exited (available as secondary detail, while the headline `N / 50 stations visited` counter and completion grid follow the passing-through rule).
  - Computes `{ visitedCount, stoppedCount, totalStations: data.stations.length }` and per-line breakdown (`N / M stations on Yellow`).
- **Rail line completion (derived dynamically from `data.lines.filter(l => l.kind === "rail")`):**
  - Tracks ridden rail lines (`riddenLineIds`) and miles per line.

### 4.5 Logbook Page (`/plan/logbook`) & `/settings` Backup

- **Layout on `/plan/logbook`:**
  - Top `Plan | Logbook` `SegmentedControl`.
  - **Summary strip:** `Rides`, `Miles`, `Time on BART`, `On-time %`, `Stations visited (N / 50)`.
  - **Collapsible "Stations & lines" progress panel:**
    - Dynamic rail-line bars (`Yellow`, `Orange`, `Green`, `Red`, `Blue`, `OAK`) showing ridden status + miles.
    - Compact 50-station completion grid/chips grouped A–Z or by line (highlighting visited stations—including passed-through stations; zero hard-coded station lists).
  - **Filter & list:** Optional filter by mode (`All | Solo | Train Sync`), line, or station (`StationPicker` / line chips), reverse-chronological expandable Ride Receipt rows with **`Ride again`** and **`Delete`** (with undo toast).
  - **Empty state:** Clean `"No saved rides yet. Plan a trip and tap Start trip to track a ride and build your logbook."` with **`Plan a trip`** button.
- **Backup & portability in `/settings#data`:**
  - Keep `TB1:` Base64 preferences backup untouched and lightweight (`MAX_BACKUP_CODE_LENGTH = 16_384`, `SETTINGS.md` §4.4).
  - Under `/settings` → **Offline & saved data**, add a **Ride logbook** row:
    - Ride count + station progress caption (`"14 rides · 18 of 50 stations"`).
    - **`Export JSON`** button (downloads `tidebound-logbook-YYYY-MM-DD.json` via Blob URL).
    - **`Import JSON`** button (file picker, Zod-validates entries, deduplicates by `id`, merges chronologically, reports `"Added N rides (M duplicates skipped)"`).
    - **`Clear logbook`** button (2-click inline confirmation, resets `STORAGE_KEYS.rideLogbook`).

---

## §5. Edge Cases, Offline Behavior & Privacy

1. **Abandoned or stale active trips on reopen:**
   - On hydration, if `nowSec > finalLeg.arrivalSec + 7200` (2 h past final arrival) or `serviceDate` has rolled past the 03:00 AM service-day boundary:
     - If the rider was `BOARDED` / `ARRIVAL_PROMPT` on the final leg (or already had `completedLegs.length > 0` on the final leg), auto-finalize as `completionKind: "likely-arrived"`, save to Logbook, and show a brief toast (`"Saved your earlier trip to Embarcadero to your logbook"`).
     - Otherwise discard the unstarted session cleanly.
2. **Offline / Transbay Tube:**
   - `ActiveTripProvider` evaluates against `loadOfflineEngine()` + `resolveOfflineOverlay(storedOverlay, nowMs)` whenever the backend is unreachable (honoring `OFFLINE.md`'s 30-min overlay expiry), labeling times with `~` and automatically reconciling against live GTFS-RT when signal returns.
   - Check-in actions (`Boarded`, `Missed`, `Arrived`) commit immediately in local state—no offline queue needed since there is no server room.
3. **Planned & emergency bus bridges:**
   - Planned GTFS `kind: "bus"` legs (`BB-A`, `BB-B`) keep `MIN_BUS_TRANSFER_BUFFER_SEC = 600` during `replanActiveTrip` and display `"Bus bridge · scheduled time"`.
   - When `DisruptionWatcher` reports an active `no-service` disruption touching a waiting rider's leg, show the disruption banner prominently on `/trip` with an instant **`Replan around closure`** / **`Change destination`** option.
4. **Post-midnight trips (`timeSec >= 86400`):**
   - Preserve the itinerary's `serviceDate` on `ActiveTripSession` across midnight (`00:00–02:59 AM`) using `toServiceClock` / `SERVICE_DAY_CUTOFF_SEC` so 12:15 AM rides don't reset at midnight.
5. **Privacy & Terms (`/privacy` and `/terms`):**
   - Update **both** [`apps/web/src/app/privacy/page.tsx`](../apps/web/src/app/privacy/page.tsx) and [`apps/web/src/app/terms/page.tsx`](../apps/web/src/app/terms/page.tsx) to state explicitly that active solo trips and the ride logbook (covering both solo trips and locally saved past Train Sync rides) are stored strictly on the user's device (`localStorage`) and are **never tracked, logged, or sent to Tidebound's servers**.
   - Clarify the two existing boundaries accurately: (a) optional background alerts (both `T - 10 min` pre-boarding alerts and `1/2/5 min` exit Stop Alarms) send only an anonymous `(tripId, stopId, kind, leadMinutes)` and Web Push subscription to `/v1/push/alarms` with a 4-hour ephemeral TTL, and (b) active Train Sync rooms remain ephemeral 4-hour server sessions with zero long-term server ride history.

---

## §6. Proposed Implementation Slices & File Map

| Slice | Scope | Primary Files |
| --- | --- | --- |
| **Slice 1** | `bart-math` core engine, shape distance, `buildSyncRideReceipt`, & passing-through logbook stats | `packages/bart-math/src/active-trip.ts`, `ride-log.ts`, `active-trip.test.ts`, `ride-log.test.ts`, `index.ts` |
| **Slice 2** | Backend `kind: "boarding"` push alarm extension, Web `ActiveTripProvider`, `/plan` **`Start trip`** button, mutual-exclusivity gates with Train Sync, `/trip` live view, default-on auto Stop Alarm + boarding push, & `/` Upcoming strip | `apps/backend/src/push/push-service.ts`, `push-service.test.ts`, `routes/v1.ts`, `apps/backend/README.md`; `packages/bart-ui/src/copy.ts`; `apps/web/src/lib/push.ts`, `active-trip.tsx`, `upcoming-alerts.ts`, `preferences.tsx`; `apps/web/src/components/transit/ItineraryCard.tsx`; `apps/web/src/app/trip/page.tsx`, `components/pages/ActiveTripView.tsx`, `PlanView.tsx`, `SyncHomeView.tsx`, `SyncRoomView.tsx`, `HomeView.tsx`, `Header.tsx`, `BottomNav.tsx` |
| **Slice 3** | `/map` live pin, target-train highlight, line-filter bypass, & top strip | `apps/web/src/lib/map-style.ts`, `map-style.test.ts`; `apps/web/src/components/transit/MapCanvas.tsx`; `apps/web/src/components/pages/MapView.tsx` |
| **Slice 4** | Ride Receipt, Sync completion local logging, `/plan/logbook` UI (`All \| Solo \| Train Sync`), `/settings` JSON export/import/clear, `/privacy`, `/terms`, & docs | `apps/web/src/app/plan/logbook/page.tsx`, `components/pages/LogbookView.tsx`, `components/transit/RideReceiptCard.tsx`, `components/pages/SyncRoomView.tsx`, `HomeView.tsx`, `SettingsView.tsx`, `app/privacy/page.tsx`, `app/terms/page.tsx`, `docs/PLAN.md`, `docs/plan.html`, `docs/REAL-WORLD.md` |

---

## §7. Locked Decisions (2026-12-04)

1. **Logbook placement:** `Plan | Logbook` segmented switcher at the top of `/plan` backed by `/plan/logbook` (plus a compact 3-item `"Recent rides"` strip on `/plan` when `From`/`To` are empty).
2. **Auto Stop Alarm & boarding push default:** **ON by default** (`autoAlarmEnabled: true`) when starting a trip—sending anonymous background Web Push alerts for both **`T - 10 min` pre-boarding** (`kind: "boarding"`) and **exit/transfer stops** (`kind: "arrival"`, using `/settings` `defaultAlarmLeadMin`) via `POST /v1/push/alarms` (4h ephemeral TTL), with a 1-tap toggle on `/trip`.
3. **Station completion rule:** **Passing-through** counts — every station boarded at, transferred at, exited at, or passed through on a ridden leg marks that station visited.
4. **Mutual exclusivity (Either / Or):** A rider can have either an active Train Sync or an active solo trip, never both simultaneously (`/plan` blocks `Start trip` during an active Sync; `/sync` and `/sync/[code]` block Start/Join during an active solo trip).
5. **Train Sync logbook integration:** Completed Train Sync rides (`ARRIVED` / `LIKELY_ARRIVED` with `>= 1` leg) also save locally as `mode: "sync"` entries in the Logbook with zero room codes or friend names stored.
6. **Privacy & Terms disclosure:** Both `/privacy` and `/terms` must be updated alongside shipping to confirm active trips and ride logbooks stay strictly local on-device and are never tracked or sent to Tidebound's servers.
