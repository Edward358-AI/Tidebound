# Train Sync v2 — Rework Specification

**Status:** Approved — decisions locked on 2026-12-04  
**Date:** 2026-12-04  
**Scope:** `packages/bart-math`, `packages/bart-ui`, `apps/backend`, `apps/web`

Train Sync is Tidebound's flagship feature: friends starting from different BART stations meet cleanly on the same train or transfer station, with live re-planning when trains shift or break. This spec reworks Train Sync to handle real-world edge cases cleanly: service cutoffs, bus bridges, mid-trip edits, live 1-tap check-ins, 3–4 rider groups, host controls & change requests, join-code previews, and "went dark" recovery.

---

## Core Architecture & Privacy Invariants

All changes must preserve Tidebound's existing architecture (`AGENTS.md`, `docs/PLAN.md §4`):

- **Zero accounts, zero DB, zero PII / GPS:** No user accounts, no location requests, and no long-term history. All room/rider state stays in `SessionStore` with a 4-hour TTL (checkpointed as ephemeral JSON under `/data` when `STATE_DIR` is active, never stored permanently).
- **Server-authoritative, single-source-of-truth dynamism:** All state transitions — `BOARDING_PROMPT` (`T-5m`), `+2m` `ASSUMED_MISSED`, grace-window expiry, dynamic group rollback, transfer auto-advance, `ARRIVAL_PROMPT`, `LIKELY_ARRIVED`, ghost-train / `NO_SERVICE_REMAINING` detection, `COMPLETED`, and live train telemetry for `BOARDED` riders — are evaluated and committed **exclusively on the Northflank backend** (single always-on Node 26 + `socket.io` process) and broadcast instantaneously to room `sync:<CODE>`. Clients never independently compute divergent room states; they only send intents (queuing offline in tunnels) and render the canonical server state so every rider sees the exact same thing in sync.
- **No hard-coded stations or lines:** Every transfer nexus, line corridor, bus bridge route, and next-service lookup is derived purely from `@tidebound/bart-data`.
- **Pure transit math in `@tidebound/bart-math`:** Availability diagnostics, locked-train replanning, bus bridge time estimation, and check-in state evaluation live as pure `(staticData, overlay, ...) -> result` functions. Backend and clients remain thin coordinators.

---

## §1. Service Availability, Pre-Flight Diagnostics & Bus Bridges

### Problem Today

In `apps/backend/src/routes/v1.ts` (`POST /v1/sync/:code/plan`), whenever `planSync(...)` returns `null` (for example at 1:00 AM after service hours, at a closed station, or when no northbound Orange/Green trains are running toward a rider's destination), the server sets:

```ts
status: itinerary ? "SYNC_OK" : "BROKEN",
lastBreakReasons: [],
```

`SyncStatusBanner` (`apps/web/src/components/transit/SyncComponents.tsx`) then falls back to `"A delay broke the connection."` even though no plan ever existed and no delay occurred. Meanwhile, `POST /v1/sync` and `POST /v1/sync/:code/join` only verify that the station ID exists (`index.stationById.has(...)`) — letting riders create syncs from closed stations or impossible corridors.

### 1.1 Pre-Flight Availability Diagnostics (`bart-math`)

Add a pure function in `packages/bart-math` (for example `src/sync-availability.ts`, re-exported from `src/index.ts`):

```ts
export type SyncAvailabilityCode =
  | "OK"
  | "STATION_CLOSED"
  | "NO_CORRIDOR_SERVICE"
  | "BUS_BRIDGE_SCHEDULED"
  | "BUS_BRIDGE_UNSCHEDULED"
  | "NO_OVERLAP_WINDOW";

export interface SyncAvailabilityIssue {
  code: SyncAvailabilityCode;
  stationId?: StationId;
  lineId?: string;
  directionId?: 0 | 1 | null;
  /** Next scheduled departure from the origin/corridor, if known (seconds since service-day midnight). */
  nextServiceSec?: number;
  /** Bus bridge estimate when an unplanned bus bridge covers the gap. */
  busEstimateMin?: { min: number; max: number };
  message: string;
}

export interface SyncAvailabilityResult {
  canCreateOrJoin: boolean;
  issues: SyncAvailabilityIssue[];
}
```

How `diagnoseSyncAvailability(staticData, overlay, disruptions, params)` evaluates a rider `(origin, destination?, timeSec, serviceDate, searchWindowSec)`:

1. **Origin departure check:** Query `getActiveResolvedTrips(...)` (honoring cancellations and skipped stops) plus active `Disruption[]` from `DisruptionWatcher`:
   - If zero rail or GTFS bus trips depart `origin` in `[timeSec, timeSec + searchWindowSec]`:
     - If an active `no-service` disruption at `origin` has `busBridge: true` (unplanned emergency bus bridge), see §1.3 Case B.
     - Otherwise find the earliest upcoming trip at `origin` (later today or next service day) to populate `nextServiceSec`, and return `canCreateOrJoin: false` with `code: "STATION_CLOSED"` (e.g., _"No trains leaving Fremont right now. Next train at 5:04 AM."_).
2. **Corridor reachability check (when `destination` is known):**
   - Check whether `origin` can reach `destination` within `[timeSec, timeSec + searchWindowSec]` via active rail or scheduled GTFS bus trips (`planTrip(...)` / reachable graph).
   - If unreachable by rail/scheduled bus, inspect whether an active `no-service` disruption with `busBridge: true` connects the disconnected components (see §1.3 Case B).
   - If truly unreachable (for example, no northbound Orange/Green service at that hour toward the destination), compute `nextServiceSec` for the earliest departing A→B trip and return `canCreateOrJoin: false` with `code: "NO_CORRIDOR_SERVICE"` (e.g., _"No northbound service from Berryessa toward Embarcadero right now. Next train at 5:02 AM."_).
3. **Overlap check (when 2+ riders are already in the room):**
   - If every rider has active service individually, yet `planSync(...)` returns `null` inside `searchWindowSec`, return `code: "NO_OVERLAP_WINDOW"` (suggesting a wider departure window or meeting directly at `destination` via `nexus-meet`).

### 1.2 Endpoint & UI Pre-Flight Validation

- **New endpoint:** `GET /v1/sync/check?origin=<STN>&destination=<STN>&timeSec=<N>&code=<CODE>`
  - Evaluates `diagnoseSyncAvailability` for the rider (and optionally against an existing room `code`'s riders/destination).
  - Reused directly on `/sync` (debounced ~200 ms when selecting Start/Join stations or destination) and on `/sync/[code]`.
- **Enforce on mutations:** `POST /v1/sync`, `POST /v1/sync/:code/join`, and `PATCH /v1/sync/:code/riders/:riderId` call the same check server-side and reject closed origins or impossible A→B corridors with HTTP `400` + structured `{ error, code: "STATION_CLOSED" | "NO_CORRIDOR_SERVICE", nextServiceSec }` rather than creating an unplannable room.
- **UI UX on block:** Disable the submit button when blocked, show the exact reason inline (_"No northbound service from Berryessa toward MacArthur right now · next train at 5:02 AM"_), and optionally offer a 1-tap **"Set departure to 5:02 AM"** chip if planning ahead for morning service.

### 1.3 Bus Bridges — Computing Ride Times & Sync Behavior

BART operates two distinct kinds of bus bridges. Tidebound handles them through two distinct paths:

| Type                                         | Detection                                                                                                                                                                                                       | Travel Time Source                                                                                                                                                                                                                                                | Sync Behavior                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Case A: Planned GTFS Bus Bridge**          | BART GTFS includes `kind: "bus"` (`realtime: false`) routes such as `BridgeA` (`routeId: "BB-A"`) and `BridgeB` (`routeId: "BB-B"`) in `packages/bart-data/generated/lines.json`.                               | **Exact scheduled duration from GTFS `stopTimes`.**                                                                                                                                                                                                               | Allow creating/joining sync. Enforce a **bus-uncertainty buffer** (`MIN_BUS_TRANSFER_BUFFER_SEC = 600`, i.e., +10 min margin on top of standard GTFS transfer rules when transferring off a `kind === "bus"` leg, since buses lack GTFS-RT and hit street traffic). Badge the leg in UI as **"Bus bridge · scheduled time (extra transfer buffer)"**. |
| **Case B: Unplanned / Emergency Bus Bridge** | `DisruptionWatcher` reports `kind: "no-service"` with `busBridge: true` (matched from BART alert text mentioning bus bridge / AC Transit / SamTrans / Muni), and **no** GTFS `kind: "bus"` trips serve the gap. | **Rough coordinate-based estimate for context only** (`stations.json`):<br>`roadKm = haversineKm(a, b) * 1.3` (urban street detour factor)<br>`rideMin = roadKm / 0.35` (~21 km/h average urban bus speed)<br>Wait/boarding slack: `+10 min` min / `+20 min` max. | **Block creating/joining inside the unscheduled bus gap** (unscheduled bridge timing is too unpredictable). Show the disruption warning + rough bus-ride estimate for context, and offer a **1-tap button to start/join the sync at the far rail station after the bus bridge**.                                                                      |

---

## §2. Dynamic Updates to Your Origin / Current Station & Shared Destination

Riders regularly change plans mid-trip: someone is running late, decides to drive to a closer station (e.g., West Oakland instead of Fremont), gets off early, or the group picks a different hangout stop.

### 2.1 New Endpoints

1. **`PATCH /v1/sync/:code/riders/:riderId`** — Edit a rider's own origin/current point & readiness:
   - Zod body (all fields optional, at least one required):
     - `origin?: string` (or current station if moving mid-ride)
     - `label?: string`
     - `earliestDepartureSec?: number` (allows `"Ready now"`, `"+5 min"`, `"+10 min"`, or a specific time)
     - `carPosition?: { mode: "zone"; value: "front" | "middle" | "back" } | { mode: "car"; car: number; totalCars: number } | null`
   - Runs `diagnoseSyncAvailability` on the new station/time; rejects closed stations cleanly with §1.1's error payload.
   - If the rider manually changes `origin` while their progress is `"BOARDED"`, clear `boardedTripId`, reset `progress = "WAITING"` / `activeLegIndex = 0`, and treat the new station as their starting point at `nowSec`.
   - Automatically triggers `planSync` (locking any _other_ riders who are still `BOARDED`) and broadcasts `sync:update` + Web Push notifications if any train changes.

2. **`PATCH /v1/sync/:code`** — **Host-only** shared room edits (`x-rider-token` matching `hostRiderId`):
   - Zod body:
     - `destination?: string | null` (passing `null` switches to "just meet at a station / on a train")
     - `nexusHint?: string | null`
     - `padding?: { minMinutes: number; maxMinutes: number }`
     - `isLocked?: boolean` (locks/unlocks room against new joiners via §6.5)
   - Non-host riders cannot mutate shared room settings directly; they submit a destination change request (§6.3) for host approval.
   - Stores a lightweight `lastChangeSummary` string on `SyncSession` (e.g., `"Alex changed destination to Powell St"`), immediately triggers `planSync` (respecting `lockedTrip` for any rider already on a train), broadcasts `sync:update`, and notifies background push watchers.

3. **`DELETE /v1/sync/:code/riders/:riderId`** — Real "Leave sync" & Host Kick:
   - Today clicking "Leave" only clears `localStorage` on one phone, leaving a ghost rider stuck inside the server session.
   - Allowed for **self** (`x-rider-token` matching `:riderId`) or by the **Host** kicking another rider (§6.2).
   - Removes the rider from `session.riders` (plus their push watcher and pending requests) and notifies remaining riders (_"Alex left the sync"_ or _"Removed by host"_):
     - If the Host leaves while `>= 1` rider remains, auto-promote the next earliest-joined rider to `hostRiderId` (§6.4).
     - If `>= 2` riders remain, replans automatically for the remaining riders.
     - If `1` rider remains, transitions cleanly back to `status: "WAITING"`, `itinerary: null`.
     - If `0` riders remain, deletes the session from `SessionStore`.

### 2.2 Planner Constraint: Locked Already-Boarded Riders (`bart-math`)

When a rider edits `destination`, a 3rd rider joins, or another rider misses a train while Rider A is already on a train, `planSync` must **never** tell Rider A to magically time-travel onto an earlier or parallel train at their origin.

Extend `SyncRiderInput` in `packages/bart-math/src/sync.ts`:

```ts
export interface SyncRiderInput {
  id: string;
  origin: StationId;
  earliestDepartureSec?: number;
  /** Set when this rider is already on a moving train (`BOARDED`). */
  lockedTrip?: {
    tripId: string;
    /** Station/stop index from which downstream exits and transfers remain valid. */
    currentStopIndex: number;
  };
}
```

Behavior inside `planSync`:

- For a locked rider, their first leg **must** start on `lockedTrip.tripId` (only considering downstream non-skipped stops `>= currentStopIndex`).
- They can either stay on `lockedTrip.tripId` all the way to `meetStationId` / `destination`, or exit at any downstream transfer stop to catch a connecting train toward the group.
- Recomputing `meetStationId` or switching `sharedTripId` therefore automatically finds solutions where the already-boarded rider continues forward cleanly (for example, meeting at MacArthur or West Oakland instead of an earlier station they already passed).

---

## §3. Live Interactive Ride Instructions & Check-In State Machine

Because Tidebound collects **no GPS/location data**, ride progression uses a **1-tap honor-system check-in** reinforced by live BART GTFS-RT/ETD train telemetry (`deriveTrainPosition` and `deriveUpcomingStops`).

Design rule #1: **Every automatic or manual state transition must be reversible via Undo**, because commuters forget to tap buttons, put their phone in their pocket, or accidentally tap while walking up stairs.

### 3.1 Data Model on `SyncSessionRider`

```ts
export type RiderLegStatus =
  | "WAITING" // More than 10 min before live boarding
  | "BOARDING_PROMPT" // Live T-10 min through T+2 min boarding window
  | "BOARDED" // Confirmed on board leg.tripId
  | "ASSUMED_MISSED" // +2 min past live departure (and train left ETD) with no press
  | "MISSED" // Confirmed missed (triggers immediate replan)
  | "ARRIVAL_PROMPT" // Final leg: T-5 min before live arrival through T+5 min after
  | "ARRIVED" // Confirmed exited at target station
  | "LIKELY_ARRIVED" // Final leg: +5 min past live arrival with no press (quiet completion)
  | "MISSED_STOP"; // Missed final exit; overshoot recovery shown
```

Per-rider fields stored inside `SyncSession.riders[]`:

- `activeLegIndex: number` (`0`-based index into that rider's `legs`)
- `progress: RiderLegStatus`
- `boardedTripId: string | null`
- `progressUpdatedAtMs: number`
- `carPosition?: CarPosition | null` (optional Front/Middle/Back or `Car X of Y`)

### 3.2 Lifecycle & State Transitions

```mermaid
stateDiagram-v2
    [*] --> WAITING
    WAITING --> BOARDING_PROMPT : "T - 10 min before live dep"
    BOARDING_PROMPT --> BOARDED : "Tap Boarded"
    BOARDING_PROMPT --> MISSED : "Tap Missed"
    BOARDING_PROMPT --> ASSUMED_MISSED : "Auto at live dep + 2 min & departed"
    ASSUMED_MISSED --> BOARDED : "Tap I actually made it (Undo)"
    ASSUMED_MISSED --> MISSED : "Confirm / grace expires -> replan"
    BOARDED --> WAITING : "Transfer leg passed -> activeLegIndex++"
    BOARDED --> ARRIVAL_PROMPT : "Final leg at T - 5 min before arrival"
    MISSED --> WAITING : "New plan computed"
    ARRIVAL_PROMPT --> ARRIVED : "Tap Arrived"
    ARRIVAL_PROMPT --> MISSED_STOP : "Tap Missed stop"
    ARRIVAL_PROMPT --> LIKELY_ARRIVED : "Auto at live arr + 5 min (quiet)"
    MISSED_STOP --> ARRIVED : "Ride-back confirmed"
    LIKELY_ARRIVED --> MISSED_STOP : "Oops missed stop (5 min window)"
    ARRIVED --> [*]
```

### 3.3 Exact Window & Behavior Rules

All timing checks use **live predicted times** (`leg.departureSec` / `leg.arrivalSec` updated continuously from GTFS-RT `TripUpdates` via `replanSync`), never stale scheduled times when a train is delayed:

1. **Boarding prompt window (`T - 10 min` before `leg.departureSec`):**
   - When `nowSec >= leg.departureSec - 600` (`BOARDING_LEAD_SEC = 600s`), the rider moves from `WAITING` → `BOARDING_PROMPT` (applies to leg 0 _and_ subsequent transfer legs!).
   - UI hides the readiness toggle and highlights the active instruction step with two equal 1-tap actions:
     - **`Boarded`** (primary)
     - **`Missed`** (secondary)
   - If Web Push is active and backgrounded, fire the boarding push at `T - 10 min` (`"Leaving in ~10 min — tap Boarded or Missed"`).

2. **Tapping `Boarded`:**
   - Sets `progress = "BOARDED"`, `boardedTripId = leg.tripId`.
   - **What other riders see:** Backend derives the live train status from `deriveTrainPosition(staticData, overlay, leg.tripId, now)` and surfaces it directly on the group card and `RiderList`:
     - _Example:_ `"Maya · On Yellow train toward Antioch (approaching MacArthur, +1m)"`
     - Even while Maya rides underground through the Berkeley Hills or Transbay Tube with zero signal, other riders keep seeing her live train advance.
   - **Transfer auto-advancement:** On multi-leg trips (`activeLegIndex < legs.length - 1`), once BART's live position for `leg.tripId` reaches or passes `leg.destinationStationId`, automatically advance `activeLegIndex += 1` and move into `WAITING` / `BOARDING_PROMPT` for the transfer train — with a small `"Still on the first train?"` undo link.
   - **Undo safety valve:** `"Not on this train?"` sits quietly below the active status for 5 min so accidental taps revert cleanly to `BOARDING_PROMPT` / `MISSED`.

3. **Tapping `Missed`:**
   - Immediately sets `progress = "MISSED"`, clears `boardedTripId`, advances that rider's `earliestDepartureSec = nowSec` at `leg.originStationId`, and replans the whole room (keeping any already-`BOARDED` riders locked via §2.2).
   - Broadcasts `sync:update` so everyone else immediately sees: _"Alex missed the 8:14 train at Fremont — switching group plan…"_

4. **Auto-Miss detection (Live Dep `+ 2 min`):**
   - Evaluated on the backend 10-second loop (`socket.ts` / sync watcher) so it works even if the rider's screen is off:
     - Rider is still `WAITING` or `BOARDING_PROMPT` on `leg`, **AND**
     - `nowSec >= leg.departureSec + 120` (2 minutes past live predicted departure), **AND**
     - On `realtime: true` lines when feeds are fresh: confirm `leg.tripId` is no longer in upcoming stops/departures at `leg.originStationId` (via `deriveUpcomingStops` / ETD). When feeds are stale or the line is schedule-only, fall back strictly to `nowSec >= leg.departureSec + 120`.
   - **Graceful handling (`ASSUMED_MISSED` with dynamic rollback):**
     - Immediately computes a **standby replacement plan** (`planSync` with `earliestDepartureSec = nowSec`) while holding in `ASSUMED_MISSED` for a **60–90 s grace window** before switching the whole room.
     - Rider's screen switches to an amber prompt: **"Did you miss the 8:14 train? Assuming missed."** with **`I actually made it`** and **`Switch to next train`** (adopts standby immediately).
     - Other riders see: _"Alex hasn't confirmed boarding (assumed missed) — backup plan ready."_
     - After the 60–90 s grace countdown (or immediately if another rider hits `T - 5 min` on a dependent train), commits `MISSED` + switches the room to the replacement plan.
     - **Dynamic group rollback:** If the rider taps **`I actually made it`** (either during the grace window OR within a **5-min recovery window** after the room switched), mark them `BOARDED` on their original `tripId`, lock them onto that moving train (`lockedTrip` from §2.2), and dynamically roll back / re-sync the whole group onto the compatible plan (broadcasting `sync:update` and push alerts if any other rider's plan changed).

5. **Final-Leg Arrival Check-In (`T - 5 min` before arrival through `T + 5 min` after):**
   - Triggers when `activeLegIndex === legs.length - 1` and `progress === "BOARDED"`, once `nowSec >= lastLeg.arrivalSec - 300`:
     - Card switches from boarding controls to arrival check-in:
       - **`Arrived at [Station]`** → sets `progress = "ARRIVED"`. When all riders are `ARRIVED` (or `LIKELY_ARRIVED`), room status moves to `COMPLETED` (_"Everyone arrived at Embarcadero"_), pausing further replans and push alerts.
       - **`Missed stop`** → sets `progress = "MISSED_STOP"`. Backend inspects `deriveUpcomingStops` for `lastLeg.tripId` to find the **next upcoming stop** ahead on that train, computes the quick reverse train/platform back to `targetStation`, displays a 1-tap **"Get off at [Next Station] & catch [Return Line] back"** recovery card, and informs the group (_"Alex missed Embarcadero — heading back from Montgomery (+6 min)"_).
   - **Stays open until `T + 5 min` after live arrival:** If the rider never taps either button by `lastLeg.arrivalSec + 300`, transition quietly to `LIKELY_ARRIVED` (_"Arrived (unconfirmed)"_) instead of throwing an alarm — riders often pocket their phones exiting the gates. Keep a small `"Actually missed my stop"` link visible for another 5 minutes.

### 3.4 Endpoint & Offline Queue

- **Endpoint:** `POST /v1/sync/:code/riders/:riderId/progress`
  - Body: `{ action: "BOARDED" | "MISSED" | "UNDO_BOARDED" | "ARRIVED" | "MISSED_STOP", carPosition? }`
  - Idempotent per `(riderId, activeLegIndex, action)`.
- **Tunnel resilience:** If a rider taps `Boarded` or `Arrived` inside a dead zone, `SyncRoomView` queues the pending mutation in `localStorage` and replays it automatically as soon as the API/socket reconnects.

---

## §4. Live "Went Dark" / Last-Train & Ghost-Train Recovery

### Problem Today

1. `replanSync` in `packages/bart-math/src/sync.ts` only flags `TRIP_CANCELED` when GTFS-RT explicitly sends `CANCELED`. If BART drops/short-turns a train so it disappears from live `TripUpdates` + ETD ("ghost train"), or if the final Blue line train leaves Dublin/Pleasanton without the rider boarding, `replanSync` can leave `status: "SYNC_OK"` against the static timetable.
2. In `apps/backend/src/realtime/socket.ts`, once `session.status === "BROKEN"` (with no replacement), the 10-second loop has an early `continue`:
   ```ts
   if (!session.itinerary || session.status === "BROKEN" || ...) continue;
   ```
   That means the room is permanently frozen and stops reacting to new live BART updates.

### New Behavior

1. **Cross-check live feeds for unboarded imminent legs:** On every snapshot tick when live `TripUpdates` and `ETD` are fresh (`!meta.stale`), verify each unboarded rider's imminent `realtime: true` leg (within 20 min of departure):
   - If the trip is absent from both `overlay.trips` (unconfirmed scheduled trip) and the origin station's live `ETD` departures inside the boarding/approach window, flag `TRIP_UNCONFIRMED_LIVE` and immediately run `replanSync` / `planSync` against real live data.
2. **Explicit `NO_SERVICE_REMAINING` ("went dark") status:**
   - Distinct from `"A delay broke the connection"` (`BROKEN`): entered whenever a live replan (after a miss, cancellation, ghost trip, or cutoff) returns `planSync(...) === null` and `diagnoseSyncAvailability(...)` shows zero remaining service for ≥1 rider (e.g., missed last Blue line train from Dublin/Pleasanton tonight).
   - Room stores exact per-rider reason + `nextServiceSec` (_"No more Blue line trains leaving Dublin/Pleasanton tonight. Next train at 5:01 AM."_) and sends a high-priority Web Push to subscribed riders so nobody waits on an empty platform.
   - Surface immediate recovery actions on that rider's card: **"Change my station"** (e.g., Uber/drive to Bay Fair via §2) and **"Leave sync"** (via §2 so the other riders can keep syncing cleanly).
3. **Never freeze broken/dark rooms:** Keep re-evaluating `BROKEN` / `NO_SERVICE_REMAINING` rooms periodically (for example every 60 s or on significant feed change) and immediately on any rider/room edit, so if BART restores a train or a rider moves to another station, the room automatically recovers to `SYNC_OK`.

---

## §5. Support for 3–4 Riders & `"You"` Indicator

### 5.1 Group Cap & Multi-Rider Lifecycle

- **Confirmed cap:** **4 riders** (`MAX_RIDERS_PER_SYNC_SESSION = 4` in `apps/backend/src/routes/v1-context.ts`). Computationally safe (`planSync` per-rider reachability is linear in rider count and only ~15–20 transfer hubs exist), and fits mobile `MergeDiagram` cleanly.
- **Let Riders 3–4 join an already-planned room (`SyncRoomView.tsx`):**
  - Fix the current check (`recognized || res.session.status !== "WAITING"`) that forces unrecognized visitors in a `SYNC_OK` room into passive spectator mode.
  - When a visitor opens `/sync/[code]` without a stored `riderId`:
    - Show the **Room Preview** (§7) + **Join this sync** form as long as `riders.length < 4` and `!session.isLocked` (and offer a quiet `"Just watch live plan"` toggle below).
    - If `session.isLocked`, show `"This sync is locked by the host"`.
    - If `riders.length >= 4`, show `"Room is full (4/4 riders)"` with read-only live tracking.
  - **Auto-replan on 3rd–4th join:** `POST /v1/sync/:code/join` triggers `planSync` automatically whenever `riders.length >= 2` (respecting `lockedTrip` for riders already `BOARDED`) and broadcasts `sync:update` (`RIDER_JOINED`) to everyone in the room.
- **Multi-track `MergeDiagram`:**
  - Generalize `apps/web/src/components/transit/MergeDiagram.tsx` from hardcoded `riderA`/`riderB` to `N = 2..4` parallel rider tracks converging onto `meetStationId`, highlighting your own track and marking `BOARDED` / `ARRIVED` nodes.
- **Group-aware copy & push:**
  - Replace hardcoded `"Two riders"` / `"your friend"` copy across `SyncHomeView`, `SyncComponents`, `sync-perspective.ts`, and `push-service.ts` with dynamic rider names (`"Maya & Sam"`, `"Waiting for more riders (up to 4)"`).

### 5.2 `"You"` & `"Host"` Indicators in `RiderList`

Today `RiderList` (`apps/web/src/components/transit/SyncComponents.tsx`) ignores `myRiderId` and hardcodes two slots (`riders[0]`, `riders[1]`), so Riders 2–4 or users with default names (`"Rider 1"`, `"Rider 2"`) cannot tell which row is theirs or who created the room.

Update `RiderList` to accept `session`, `myRiderId`, and host/self callbacks:

- Render all current riders (`2..4` rows, plus one optional `"Open spot · Share code (2/4)"` footer row when `< 4` and unlocked).
- Clearly show the **`Host`** badge (visible to everyone in the room) on the row where `rider.id === session.hostRiderId`.
- Clearly mark the row where `rider.id === myRiderId`:
  - Accent dot + **`You`** badge right next to the rider's name and any `Host` badge (e.g., `Alex [Host] [You] · Fremont`).
  - Inline **`Edit`** action directly on your own row (§2.1) so changing your station, name, or readiness is unambiguous and one tap away.
- Show Host-only per-rider controls on other rows (`Remove` with 1-tap confirm, `Make host`, and `Nudge` when that rider is in `BOARDING_PROMPT` or `ASSUMED_MISSED`).
- Show each rider's live progress status on the right (`Boarded · Yellow → Antioch`, `Assumed missed`, `Arrived`, `Waiting`).

---

## §6. Host / Organizer Controls & Ephemeral Auth

To keep the creator in control without adding user accounts or databases, the server tracks `hostRiderId` (initially `rider-1`) alongside an ephemeral per-rider secret token.

### 6.1 Host Identity & Ephemeral `riderToken` Auth (Zero Accounts)

- On `POST /v1/sync` and `POST /v1/sync/:code/join`, the server generates a random UUID `riderToken` for that rider and returns `{ session, riderId, riderToken }` in the direct HTTP response.
- Each browser stores `riderToken` next to `riderId` in `localStorage` (`sync-storage.ts`).
- `riderToken` is persisted server-side in `sessions.json` (4h TTL), **never** returned by `GET /v1/sync/:code`, and **never** broadcast over `socket.io`.
- Mutating endpoints require header `x-rider-token`:
  - **Host-only routes** (`PATCH /v1/sync/:code`, `DELETE /v1/sync/:code`, `POST .../host`, `POST .../requests/:id/resolve`, kicking another rider, `POST .../nudge`) require `x-rider-token` to match `session.hostRiderId`'s token (`403` otherwise).
  - **Self routes** (`PATCH .../riders/:riderId`, `POST .../progress`, `POST .../requests`, self-leave) require `x-rider-token` to match `:riderId`'s token.

### 6.2 Kick Riders (`DELETE /v1/sync/:code/riders/:targetRiderId`)

- Host taps **`Remove`** (1-step inline confirm) on any non-host rider row.
- Server removes the rider, clears their Web Push sync watcher and any pending change requests they submitted, and broadcasts `sync:update` (`RIDER_KICKED`, with `kickedRiderId` and `kickedByLabel`).
- The removed rider's client clears its local active sync state and displays `"You were removed from this sync by Alex"`.
- Remaining riders stay synced (`lockedTrip` honored; reverts to `WAITING` if 1 rider remains).

### 6.3 Host-Only Destination Edits & Rider Change Requests (with Live Impact Preview)

- Only the Host can change `destination`, `nexusHint`, or `padding` directly (`PATCH /v1/sync/:code`).
- Non-host riders get a **`Suggest destination`** control backed by:
  - `POST /v1/sync/:code/requests` with `{ destination: StationId | null }` (capped at **1 pending request per rider** at a time, replacing their own earlier pending suggestion if they send another).
  - Server runs §1.1 availability check first (rejecting closed/unreachable destinations before notifying the Host).
  - Server also dry-runs `planSync` (honoring any `lockedTrip`) to attach a concise **live impact preview** onto the request (e.g., `"Same meet train · arrives +4 min later"`, `"Switches everyone to next train (+12 min)"`, or `"Incompatible with Alex's boarded train"`).
- **Host approval UX:** Inline banner in the Host's room (plus a Web Push notification if backgrounded): _"Maya suggested changing destination to Powell St · Same meet train (+4 min)"_ with **`Approve & replan`** and **`Decline`** (`POST /v1/sync/:code/requests/:requestId/resolve` `{ decision: "APPROVE" | "DECLINE" }`).
- **Rider visibility:** While open, other riders see _"Destination change to Powell St pending host approval"_. Requesters can cancel their own pending request (`DELETE /v1/sync/:code/requests/:requestId`).

### 6.4 Automatic Host Succession & Manual `Transfer host`

- **Auto-succession:** If the Host leaves via `DELETE /v1/sync/:code/riders/:hostId` while other riders remain, the server automatically promotes the earliest-joined remaining rider (`riders[0]`) to `hostRiderId` and broadcasts `HOST_CHANGED` (_"Maya is now the host"_). Rooms never become unmanageable.
- **Manual handoff:** The Host can transfer ownership anytime via `POST /v1/sync/:code/host` (`{ nextHostRiderId }`), which updates `hostRiderId` immediately and broadcasts `HOST_CHANGED`.

### 6.5 Lock / Unlock Room (`isLocked`)

- Host can toggle **`Lock room`** / **`Unlock room`** via `PATCH /v1/sync/:code` (`{ isLocked }`).
- Useful once the group is settled, or right after kicking an unwanted joiner so the share code can't be reused.
- While `isLocked === true`, `POST /v1/sync/:code/join` returns HTTP `403` (_"This sync is locked by the host"_). Existing riders continue normally.

### 6.6 End Sync for Everyone (`DELETE /v1/sync/:code`)

- Host gets an **`End sync for all`** action (with confirmation dialog).
- Immediately deletes the session from `SessionStore`, removes all push watchers for `code`, and broadcasts `ROOM_ENDED` (_"Alex ended this sync"_). All connected phones exit cleanly and clear their active sync banners.

### 6.7 Rate-Limited Host "Nudge" (`POST /v1/sync/:code/riders/:targetRiderId/nudge`)

- Enabled on non-host rider rows **only** when that rider is in `BOARDING_PROMPT` or `ASSUMED_MISSED`.
- Rate-limited on the backend to **1 nudge every 2 minutes per target rider**.
- Sends an immediate Web Push alert (if subscribed) + live `socket.io` prompt (`"Alex nudged you — did you make the 8:14 train?"`) to help wake a distracted rider before the grace window closes.

---

## §7. Join Code Preview

Whether entering a 6-character code on `/sync` (`SyncHomeView.tsx`) or opening `/sync/[code]` directly before joining:

- Once 6 valid code characters are entered, debounce **200 ms** and call `GET /v1/sync/:code`.
- Render a compact **Room Preview card** inline under the code input (and above the join form on `/sync/[code]`):
  - **Who's already in:** e.g., `Alex (Host · Fremont) · Maya (Hayward)` with a `2 / 4` capacity badge.
  - **Final destination:** e.g., `→ Embarcadero` _(or `Meeting on train / transfer station` when unset)_.
  - **Room state summary:** `Waiting to plan` · `Planned · meet at MacArthur at 8:42 AM` · `In progress · 1 on board`.
  - **Pre-join compatibility check:** Runs §1.1 check against the joiner's selected station & the room's destination so any closed station or missing corridor warning appears _before_ pressing **Join sync**.
  - **Edge states:**
    - `404` / expired: inline _"No active sync with code `K7P-4M2` (expired or check for typos)."_
    - `isLocked`: _"This sync is locked by the host"_ (plus optional read-only plan link if enabled).
    - `4 / 4` full: _"This sync is full (4/4 riders)"_ + **"View live plan"** button.

---

## §8. Extra Features (Committed in Slice D)

1. **Two-phase `On time` / `Catch next train` toggle (`> 10 min` before departure):** Replaces the earlier `Now / +5m / +10m / Custom / Skip this train` chip row with a 2-state segmented toggle above `T - 10 min`: `On time` (default) vs `Catch next train` (sets `earliestDepartureSec = activeLeg.departureSec + 1` and tracks `skippedTripId`). Enforces a 30s server cooldown (`429`) against rapid toggling and silently resets back to `On time` once the skipped train actually departs in live data (delayed trains don't bounce riders back) or when entering `T - 10 min`.
2. **1-tap Car Picker inside `Boarded` (unifies backlog task `T-37`):** Immediately after tapping **Boarded**, allow optionally picking `Front` / `Middle` / `Back` (or `Car 3 of 8` derived from live ETD `length`). Shows `"Maya · Car 3 of 8 (Middle)"` to other riders so friends actually end up in the same car, not just on the same train.
3. **"Return Sync" button upon completion:** Once a sync hits `COMPLETED`, offer a 1-tap **"Sync the ride back"** button that creates a new room starting everyone from the shared `destination` (or reverse trip) cleanly.

---

## §9. Technical Summary (Types, Routes & Socket Events)

### New / Updated REST Endpoints

Mutating room and rider routes verify `x-rider-token` (host-only vs self-only):

| Method & Path                                     | Auth      | Purpose                                   | Notes                                                                                      |
| ------------------------------------------------- | --------- | ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /v1/sync/check`                              | None      | Pre-flight service check                  | Returns `SyncAvailabilityResult` for `origin`, `destination?`, `timeSec`, `code?`          |
| `POST /v1/sync`                                   | None      | Create room (creator becomes Host)        | Runs availability check; returns `{ session, riderId, riderToken }`                        |
| `POST /v1/sync/:code/join`                        | None      | Join room (up to 4; blocked if locked)    | Runs availability check; replans if `>= 2` (`lockedTrip`); returns `riderToken`            |
| `PATCH /v1/sync/:code`                            | Host      | Edit destination / nexus / padding / lock | Auto-replans (`lockedTrip`); broadcasts `SETTINGS_UPDATED` / `ROOM_LOCKED` / `ADJUSTED`    |
| `DELETE /v1/sync/:code`                           | Host      | End sync for everyone                     | Deletes session + push watchers; broadcasts `ROOM_ENDED`                                   |
| `POST /v1/sync/:code/host`                        | Host      | Transfer host role                        | Sets `hostRiderId = nextHostRiderId`; broadcasts `HOST_CHANGED`                            |
| `POST /v1/sync/:code/requests`                    | Self      | Suggest destination change                | Availability check + live impact preview via dry-run `planSync`                            |
| `POST /v1/sync/:code/requests/:requestId/resolve` | Host      | Approve or decline change request         | On approve, updates destination, replans (`lockedTrip`), broadcasts update                 |
| `DELETE /v1/sync/:code/requests/:requestId`       | Self      | Cancel own pending request                | Clears pending card                                                                        |
| `PATCH /v1/sync/:code/riders/:riderId`            | Self      | Edit station / name / ready time / car    | Re-checks availability; clears `boardedTripId` if changing station; replans                |
| `DELETE /v1/sync/:code/riders/:riderId`           | Self/Host | Leave room or Host kick                   | Removes rider + watchers; auto-succeeds Host if needed; broadcasts `RIDER_LEFT` / `KICKED` |
| `POST /v1/sync/:code/riders/:riderId/progress`    | Self      | Live 1-tap check-in                       | `BOARDED`, `MISSED`, `UNDO_BOARDED`, `ARRIVED`, `MISSED_STOP` + optional `carPosition`     |
| `POST /v1/sync/:code/riders/:riderId/nudge`       | Host      | Nudge late/unconfirmed rider              | Rate-limited 1 / 2 min per rider; pushes alert when `BOARDING_PROMPT` / `ASSUMED_MISSED`   |

### `socket.io` Updates

Keep `sync:state` and `sync:update` backward-compatible on room `sync:<CODE>`, with the single backend instance acting as canonical state owner and broadcasting identical updated `SyncSession` snapshots (stamped with monotonic `updatedAtMs` / `revision` so out-of-order client packets never overwrite newer state) plus per-rider `liveTrainStatus` (derived from `deriveTrainPosition` on each 10s snapshot tick so every rider sees _"Approaching MacArthur · +1m"_ together):

- `"PLANNED"` | `"ADJUSTED"` | `"BROKEN"` _(existing)_
- `"RIDER_JOINED"` | `"RIDER_LEFT"` | `"RIDER_KICKED"` | `"HOST_CHANGED"` | `"ROOM_LOCKED"` | `"SETTINGS_UPDATED"`
- `"CHANGE_REQUESTED"` | `"CHANGE_REQUEST_RESOLVED"`
- `"RIDER_PROGRESS"` _(check-ins, live train advance, car update, Undo / rollback, Host nudge)_
- `"NO_SERVICE_REMAINING"` _(went dark / last train missed with zero remaining service)_
- `"COMPLETED"` _(all riders arrived)_ | `"ROOM_ENDED"` _(host closed sync for all)_

### Privacy & Persistence Impact

- Stored inside existing ephemeral 4h-TTL `sessions.json` / `push-state.json` on `/data` (`STATE_DIR`). Zero long-term storage, zero GPS, zero accounts. `riderToken` stays on the rider's device and inside ephemeral server state, never broadcast to other riders.
- When check-ins, host controls, car selection, and mid-trip edits ship, update `apps/web/src/app/privacy/page.tsx` in the same commit to document that ephemeral check-in status (e.g., boarded/arrived state, car number, and destination suggestions) is shared temporarily inside the 4h sync room.

---

## §10. Recommended Rollout Slices

Each slice can land and pass `pnpm check` independently:

1. **Slice A — Service Diagnostics, Bus Bridges & Join Preview (§1 + §7)**
   - `bart-math`: `diagnoseSyncAvailability`, scheduled GTFS bus bridge transfer buffer (`+10m`), coordinate-based emergency bus hint + far-station redirect.
   - `backend`: `GET /v1/sync/check`, pre-flight enforcement on `POST /v1/sync` & `/join`.
   - `web`: inline blocking messages + next-train cue + far-station emergency bridge CTA on Start/Join, 6-char debounced Room Preview card on `/sync` & `/sync/[code]` (including `(Host)` and lock state).
2. **Slice B — Dynamic Edits, Host Controls & 3–4 Rider Support (§2 + §5 + §6)**
   - `bart-math`: `lockedTrip` support in `planSync` / `replanSync`.
   - `backend`: `MAX_RIDERS_PER_SYNC_SESSION = 4`, `hostRiderId` + `riderToken` auth, Host-only `PATCH /v1/sync/:code` (`destination`, `isLocked`), `DELETE /v1/sync/:code`, `POST .../host` + auto-succession, destination change requests with live impact preview, `PATCH .../riders/:riderId`, `DELETE .../riders/:riderId` (self leave + Host kick), auto-replan on rider 3–4 join.
   - `web`: general 2–4 track `MergeDiagram`, `RiderList` with **`Host`** + **`You`** badges + inline `Edit` / `Remove` / `Make host` + real `Leave` + Host request approval UI, join-in-progress on `/sync/[code]`, group copy.
3. **Slice C — Live Check-In State Machine, "Went Dark" Recovery & Host Nudge (§3 + §4 + §6.7)**
   - `bart-math` + `backend`: `RiderLegStatus` state machine, `POST .../progress`, 10s backend watcher for `T-10m` prompts (`BOARDING_10M`), `+2m` live-departure `ASSUMED_MISSED` with 60–90 s grace + dynamic group rollback on `"I actually made it"`, rate-limited `POST .../nudge`, unconfirmed ghost-train check, `NO_SERVICE_REMAINING`, `T+5m` quiet `LIKELY_ARRIVED`, `MISSED_STOP` overshoot finder.
   - `web`: interactive instruction buttons (`Boarded`/`Missed`, `Arrived`/`Missed stop`, `I actually made it` rollback), Host `Nudge` action, live other-rider train tracking row, went-dark recovery CTA, offline tap queue.
4. **Slice D — Extra Features (§8)**
   - Two-phase `On time` / `Catch next train` toggle (`> 10m` out, 30s cooldown & live auto-reset), 1-tap Car Picker inside `Boarded` (incorporating `T-37`), and `Return Sync` button.

Verification requirements across slices:

- Synthetic unit tests in `bart-math` (closed station, no A→B direction, GTFS bus bridge + emergency bridge block/redirect, 3–4 rider convergence, `lockedTrip`, dynamic rollback, went-dark fallback) and `apps/backend` (every endpoint, `riderToken` authorization checks, Host kick/succession/lock/end/nudge/requests, 10s auto-miss loop, state persistence across restart).
- Real-world BART verification checklist entries added to `docs/REAL-WORLD.md` (missed train auto-detection timing against live BART ETD disappearance, late-night last-train went-dark transition, Transbay Tube check-in queue replay).

---

## §11. Locked Decisions

| Topic                                       | Decision                                                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Unplanned emergency bus bridges**      | Block creating/joining inside an unscheduled bridge gap, show rough estimated bridge time for context, and provide a 1-tap button to start/join at the far rail station after the bus.          |
| **2. Auto-miss at live departure `+2 min`** | Hold in `ASSUMED_MISSED` (60–90 s grace window with standby plan ready) before switching everyone; tapping `"I actually made it"` dynamically locks `BOARDED` and rolls the group back cleanly. |
| **3. Group rider cap**                      | Cap at **4 riders** (`MAX_RIDERS_PER_SYNC_SESSION = 4`), with compact mobile track spacing on `MergeDiagram`.                                                                                   |
| **4. Extra features (§8)**                  | Two-phase `On time` / `Catch next train` toggle (`> 10m` out, 30s cooldown & live auto-reset), 1-tap Car Picker in `Boarded`, and `Return Sync`.                                                |
| **5. Host / organizer controls (§6)**       | Creator is visible `Host`; Host-only destination/lock/end/kick/succession/nudge + rider change requests with live impact preview, secured with invisible per-device ephemeral `riderToken`.     |

---

## §12. Edge Cases & Guardrails

### 12.1 BART Network & Data Quirks

1. **Closed or bypassed `destination` (even when `origin` is open):** Police/medical holds or track work can close a single downtown station (such as Powell St) while trains continue passing through without stopping. `diagnoseSyncAvailability` checks **arrivals at `destination`** too, returning `DESTINATION_CLOSED` (_"Trains are currently bypassing Powell St — try Montgomery or Civic Center"_).
2. **OAK Airport Connector (`grey`, `realtime: false`) & Antioch eBART (`PCTR`/`ANTC`):**
   - `OAKL ↔ COLS` publishes no live GTFS-RT or ETDs, and `PCTR`/`ANTC` report unmatched trip IDs in GTFS-RT (`AGENTS.md` / `apps/backend/README.md`).
   - The ghost-train detector (§4) and `+2m` auto-miss ETD check **must skip `realtime: false` legs** and verify Antioch-extension legs against station ETD rather than `tripId` equality so riders on those segments are never falsely marked missed.
3. **`origin === destination` (`"I'm already there"`):** A rider already waiting at `destination` (or starting at the Host's `nexusHint`) is treated as a valid `0-leg` stationary participant (_"Waiting at Embarcadero"_) rather than being blocked or routed onto a train out and back.
4. **All riders at the exact same `origin` with no `destination`:** Without a destination (or `nexusHint`), there is no direction of travel to solve. Prompt the Host to choose a destination or meeting station.

### 12.2 Impossible & Suboptimal `nexusHint` (Meeting Station) Guardrails

Although nearly any connected rail station looks reachable in daytime, four real failure modes occur when the Host picks an explicit `nexusHint` (for example Walnut Creek `WCRK`, Fremont `FRMT`, or Antioch `ANTC`):

5. **No direct shared train from `nexusHint` → `destination`:** `planSync`'s `same-train` and `nexus-board` families (`packages/bart-math/src/sync.ts`) require **one shared train** carrying the converged group from `meetStationId` all the way to `destination`. Because no single BART line runs `WCRK → DUBL` (Yellow vs. Blue) or `FRMT → SFIA` (Blue/Green terminate at Daly City) or `WCRK → OAKL` (`grey` connector), picking `nexusHint = WCRK` with `destination = DUBL` forces `nexus-board` to fail and causes `nexus-meet` to stop early at `nexusHint`, leaving the final leg unplanned. **Fix:** detect when no direct rail line connects `nexusHint → destination`, either support a shared multi-leg post-meet tail (`routeSharedTail` from `meetStationId` → `destination`) or reject with a clear `"No direct train from Walnut Creek to Dublin/Pleasanton"` warning + 1-tap **"Let Tidebound pick the best transfer station"**.
6. **Transfer-cap overflow (`maxTransfersPerRider = 2`):** A rider starting at `OAKL` (`grey`) meeting via `nexusHint = ANTC` (`OAKL → COLS → MCAR → PITT → ANTC`) needs 3 transfers before `meetStationId`. Under `maxTransfersPerRider = 2`, `OAKL` has zero path to `ANTC`. **Fix:** auto-allow `maxTransfersPerRider = 3` whenever a rider's origin or destination is `OAKL`, `PCTR`, or `ANTC` (where an extra transfer is topological), and surface an explicit `"Too many transfers required to reach [nexusHint]"` message if a hub still exceeds the cap.
7. **Late-night backtracking cutoff & one-way outages at `nexusHint`:** A rider group starting at `EMBR`, `DBRK`, and `ANTC` with `destination = SFIA` and `nexusHint = WCRK` works mid-day, but around ~11:30 PM riders coming inbound from `EMBR`/`DBRK` out to `WCRK` can arrive at `WCRK` _after_ the last southbound Yellow train departs — or hit a one-way closure through `WCRK` — even while direct `EMBR`/`DBRK` → `SFIA` trains still run. **Fix:** detect when relaxing `nexusHint` makes an otherwise impossible room valid and surface _"Cannot sync via Walnut Creek right now — late-night connections don't align"_ with a 1-tap **"Let Tidebound pick the best hub"** button.
8. **Extreme backtracking warning (possible, just poor UX):** Whenever `nexusHint` is set and `planSync` succeeds, dry-run `planSync` without `nexusHint` (`bestOptimal`). If forcing `nexusHint` adds `>= 20 min` extra travel time for any rider (e.g., `EMBR` riders detouring through `WCRK` to reach `SFIA`), show a non-blocking Host suggestion: _"Meeting at Walnut Creek adds ~75 min of backtracking for Alex — MacArthur saves ~65 min"_ with a 1-tap switch button.

### 12.3 Timing, Late-Night & Group Geometry

9. **Post-midnight calendar rollover:** After midnight (`timeSec > 86400` on the ending service day), zero trips remain on today's GTFS calendar. The `"Next train at …"` lookup in `diagnoseSyncAvailability` must roll forward to the next active GTFS `serviceDate` (correctly distinguishing ~5:00 AM weekdays, ~6:00 AM Saturdays, and ~8:00 AM Sundays).
10. **Wide `earliestDepartureSec` gaps:** If Rider 1 is `Now` (5:00 PM) and Rider 2 sets `7:30 PM`, a search window anchored strictly to 5:00 PM cannot overlap. Anchor the room horizon to `max(earliestDepartureSec)` (clamped to the 4-hour room TTL) and warn clearly if one rider's ready time forces a long platform wait.
11. **Late joiner while boarded riders are nearly at `destination`:** If Riders 1–2 are `BOARDED` 3 minutes from `destination` and Rider 3 joins from far away, locking `lockedTrip` makes riding together physically impossible. Fall back gracefully to **`nexus-meet` at `destination`** (_"Alex & Maya will arrive first; you'll meet them at Embarcadero at 9:15 AM"_) instead of failing with `NO_OVERLAP_WINDOW`.
12. **Locked boarded rider heading away (no `destination` set):** If no destination is set and Rider 1 already tapped `Boarded` riding _away_ from Rider 2, detect zero forward convergence along `lockedTrip` and show _"Alex's train is heading away from the group — switch directions at [Next Station] to meet."_

### 12.4 Live Check-In & State Machine Guardrails

13. **`lockedTrip` canceled or short-turned mid-ride:** If a train carrying a `BOARDED` rider gets canceled or short-turned early (for example turned back at 24th St Mission), automatically unlock `lockedTrip`, move that rider to `WAITING` at the train's last valid stop, alert them (_"Your train was short-turned at 24th St — updating plan"_), and replan immediately.
14. **Chained auto-miss guard on multi-leg transfers:** Never open `BOARDING_PROMPT` or start the `+2m` `ASSUMED_MISSED` timer on `legIndex + 1` until `legIndex` has actually reached or passed the transfer station in BART's live position data — preventing a delayed first train from falsely marking a second train missed before arrival.
15. **Atomic server updates + monotonic `revision`:** All rider actions, host actions, and 10-second loop transitions increment a monotonic `revision` integer on the single-process Node server; web clients discard any socket packet whose `revision < localRevision`.
16. **Room 4h TTL expiry mid-ride:** If a room crosses its 4-hour TTL while open on a rider's screen, display a clear `"This sync expired after 4 hours"` state with a 1-tap **"Start a new sync"** shortcut rather than a generic 404 error.
