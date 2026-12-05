# High-Accuracy Train Tracking Specification (Layers 1–3)

Canonical specification for improving `/map` and `bart-math` train positioning accuracy beyond linear timetable interpolation, compensating for BART's lack of a public `VehiclePositions` GTFS-RT feed.

> [!NOTE]
> Preserves Tidebound's core constraints ([`AGENTS.md`](../AGENTS.md) §3): zero database, zero user accounts, zero server-side PII. Everything in Layers 1 and 2 runs purely from `bart-data`, `bart-math`, existing public GTFS-RT/ETD feeds, and offline-compiled anonymous speed profiles.

---

## 1. Problem Statement & Measured Field Baseline

Live ride verification on BART showed train crossings on straight/padded corridors (e.g., **Colma → Daly City**) physically occurring **~15–20 seconds ahead** of the rendered map arrows, while curved corridors (e.g., **Balboa Park → Daly City**) appeared nearly on time.

Four compounding causes in the current pipeline explain the ~15–20 s discrepancy:

1. **Built-in ~10 s backward tweening (`apps/web/src/components/transit/MapCanvas.tsx`):**
   - Each 10-second poll/socket update at time $T$ tweens markers from `prev` ($T - 10\text{ s}$) → `next` ($T$) over the *following* 10 seconds ($T \to T + 10\text{ s}$).
   - Every arrow is therefore systematically ~10 seconds behind the server's latest snapshot, plus BART's ~5–10 s upstream GTFS-RT prediction publish latency (~15–20 s total lag).
2. **Flat constant-speed linear interpolation (`packages/bart-math/src/positions.ts`):**
   - `progress = (timeSec - fromStop.departureSec) / (toStop.arrivalSec - fromStop.departureSec)` maps linearly onto track distance along GTFS `shapes`.
   - It ignores BART's **ATO (Automatic Train Operation)** physics: ~1.0 m/s² acceleration, ~1.2 m/s² braking, speed-coded ceilings through tight curves/junctions (e.g., I-280/Broad St curve entering Daly City), and ~70–80 mph straightaways.
3. **Zero modeled platform dwell on intermediate stops:**
   - Many intermediate GTFS stops publish `arrivalSec === departureSec` (no explicit dwell window), causing rendered arrows to fly past platforms instead of pausing during ~15–30 s boardings.
4. **Asymmetric timetable padding:**
   - Merge/terminus approaches (e.g., `COLM → DALY`, airport approaches, junction approaches) carry hidden schedule buffer, making real ATO runs noticeably faster than linear segment time — whereas tight curves slow trains down and partially mask the 10–20 s lag.

---

## 2. Architecture Overview (3-Layer Design)

BART runs on **ATO block speed codes**, making normalized distance-vs-time $d(t)$ curves between consecutive stations highly repeatable — including underground segments (Transbay Tube, Market St subway, Berkeley Hills tunnel, Colma–SFO) where GPS signals fail.

```mermaid
flowchart TD
    subgraph L1["Layer 1 — Zero-Data Kinematics & Forward Dead-Reckoning (T-40)"]
        S["GTFS shapes (bart-data)"] --> PHYS["Curvature & ATO Physics Solver<br/>(v_max, curve radius R, accel/decel)"]
        PHYS --> PROF["Normalized d(t) Curve<br/>21 samples / directed pair"]
        DWELL["Modeled Station Dwell (~20s)<br/>+ Live ETD 'Leaving' anchor"] --> POS["bart-math deriveTrainPositions<br/>(curve lookup + speedMps / computedAtMs)"]
        PROF --> POS
        POS --> DR["MapCanvas Forward Dead-Reckoning<br/>(extrapolate T -> T+10s, 1.5s correction blend)"]
    end

    subgraph L2["Layer 2 — Offline Empirical GPS & Log Calibration (T-56)"]
        LOGS["Backend Raw NDJSON Logs<br/>(ETD/RT run-time & dwell medians)"] --> COMP["bart-data calibrate-profiles CLI<br/>(snap, outlier reject, median d(t) & dwell)"]
        GPX["External .gpx / .json Ride Traces<br/>(capture UX postponed / TBD)"] --> COMP
        COMP --> JSON["bart-data/generated/segment-profiles.json<br/>(~15-20 KB checked-in, Zod-validated)"]
        JSON -.->|"Replaces physics prior where samples >= 3"| POS
    end

    subgraph L3["Layer 3 — Opt-In Live Crowdsourced GPS Assist (Future Phase 3/4, T-57)"]
        APP["Phase 3 Expo Mobile App<br/>(Opt-in while Boarded)"] -->|"On-device snap: (tripId, trackDistM, speedMps)<br/>Zero raw lat/lng, zero device ID"| MEM["Backend In-Memory Buffer<br/>(60s TTL, median/anti-spoof filter)"]
        MEM -.->|"Overrides estimate above ground;<br/>falls back to L1+L2 in tunnels"| POS
    end
```

---

## 3. Layer 1 — Zero-Data Kinematics, Dwell Modeling, Dead-Reckoning & Micro-Location Copy (`T-40`)

Ships immediately with zero user data, improving both above-ground and underground train accuracy.

### 3.1 Curvature & ATO Physics Profile Generator (`bart-math`)

Using the existing `[lat, lng, distTraveled]` polylines in GTFS `shapes`:

1. **Segment resampling:** Extract the projected sub-polyline between each directed station pair `(fromStationId, toStationId)` and resample at ~30 m intervals (smoothing vertex jitter so tiny GPS digitization wiggles do not create false tight curves).
2. **Local curve radius $R(s)$:** Compute 3-point Menger curvature radius at each interior sample point $s_i$:
   $$R_i = \frac{|p_{i-1} p_i| \cdot |p_i p_{i+1}| \cdot |p_{i-1} p_{i+1}|}{4 \cdot \text{Area}(\triangle p_{i-1} p_i p_{i+1})}$$
3. **Static speed ceiling $v_{\max}(s)$:** Clamp speed at each sample by BART ATO defaults:
   - Cruise ceiling: $v_{\text{cruise}} = 33.5\text{ m/s}$ (~75 mph rail cruise)
   - Lateral curve ceiling: $v_{\text{curve}}(s) = \sqrt{a_{\text{lat}} \cdot R(s)}$ with comfort lateral acceleration limit $a_{\text{lat}} = 1.0\text{ m/s}^2$
   - Boundary & approach limits: $v(0) = 0$, $v(L) = 0$, capped over the final ~120 m platform berth entry (~15 m/s)
4. **Two-pass kinematic envelope:**
   - **Forward pass (acceleration $a = 1.0\text{ m/s}^2$):** $v_i = \min\big(v_{\max}(s_i), \sqrt{v_{i-1}^2 + 2 a \Delta s}\big)$
   - **Backward pass (service braking $d = 1.2\text{ m/s}^2$):** $v_i = \min\big(v_i, \sqrt{v_{i+1}^2 + 2 d \Delta s}\big)$
5. **Time integration & normalization:** Integrate $\Delta t_i = \frac{2 \Delta s}{v_{i-1} + v_i}$ to cumulative time $T(s)$, normalize both $u = T(s) / T(L) \in [0, 1]$ and $d = s / L \in [0, 1]$, and sample $f_{A \to B}(u)$ at 21 uniform 5% time steps ($u \in \{0.00, 0.05, \dots, 1.00\}$).
   - Purely deterministic per `(fromStationId, toStationId)` (or segment geometry hash) and cached inside `TransitIndex` (`WeakMap<BartStaticData, TransitIndex>`).
   - Evaluate instantaneous normalized velocity $f'_{A\to B}(u)$ to report realistic speed right out of stations, around curves, and into braking zones.

### 3.2 Modeled Station Dwell & Live `"Leaving"` Anchor

- **Synthetic rail dwell fallback (`bart-math`):** When a non-terminal rail stop has `stop.arrivalSec === stop.departureSec` (zero published dwell in GTFS), split a default **`20 s` dwell** (`DEFAULT_MODELED_DWELL_SEC = 20`) cleanly centered/carved out of the segment boundary, capped at `<= 25%` of adjacent segment duration (`Math.min(20, Math.floor(segSpan * 0.25))`) so short downtown hops (e.g., `MONT ↔ EMBR`) never eat half a run.
- **Explicit GTFS/GTFS-RT dwell priority:** Whenever `stop.departureSec > stop.arrivalSec`, preserve the published/live dwell verbatim. Layer 2 calibrated `originDwellSec` overrides `DEFAULT_MODELED_DWELL_SEC` once populated.
- **Optional live `"Leaving"` departure anchor (`apps/backend` + `bart-math`):** When BART ETD at `fromStation` reports `isLeaving` (`minutes === 0`) for the matched `tripId` while GTFS-RT hasn't updated that stop's departure timestamp yet, treat departure as `<= now` rather than pinning `AT_STATION` past physical pull-out.

### 3.3 Additive `TrainPosition` Kinematics Metadata

Extend `TrainPosition` in [`packages/bart-math/src/positions.ts`](../packages/bart-math/src/positions.ts) with two **optional, backward-compatible** fields:

```ts
/** Instantaneous along-track speed estimate (m/s) at evaluation time (`0` when `AT_STATION` or held). */
speedMps?: number;
/** Epoch ms timestamp at which this position & speed were evaluated (server clock). */
computedAtMs?: number;
```

No breaking schema changes to `/v1/trains`, `/v1/trains/:tripId`, or `train:position` socket payloads; offline `deriveTrainPositions` populates `computedAtMs = nowMs()` cleanly too.

### 3.4 Client Forward Dead-Reckoning (`MapCanvas.tsx` + `track-snap.ts`)

Replace the current ~10 s lagging `prev → next` tween with **forward extrapolation along `StitchedTrack.alongM`**:

1. **Track velocity & extrapolated target:**
   - Using `serverNowMs()` ([`server-clock.ts`](../apps/web/src/lib/server-clock.ts)), elapsed time since server evaluation is:
     $$\Delta t = \text{clamp}\left(\frac{\text{serverNowMs}() - \text{computedAtMs}}{1000},\; 0,\; 12\right)$$
   - Extrapolate forward distance along `StitchedTrack` using `speedMps` (zero when `train.status === "AT_STATION"` or `(train.heldSec ?? 0) >= 240`), signed by travel direction relative to `StitchedTrack.coords`.
   - **Next-station clamp:** Stop forward extrapolation at the projected `alongM` of `nextStationId` (no train overshoots a station into the next block without a fresh snapshot confirming departure).
2. **Smooth poll-correction blend (~1.5 s):**
   - When a fresh 10 s poll/push arrives with a new `(lat, lng)` / `alongM`, compute correction residual $\delta = \text{renderedAlongM} - \text{targetAlongM}$.
   - Rather than teleporting (`SNAP`) or chasing from $T - 10\text{ s}$, decay $\delta \to 0$ exponentially / ease-out over `CORRECTION_BLEND_MS = 1500` ms while continuing forward motion at `speedMps`.
   - Snap immediately if $|\delta| > \text{SNAP\_DISTANCE\_METERS}$, direction reverses at a terminus, `document.hidden === true`, or `prefers-reduced-motion` is enabled.

### 3.5 Micro-Location Copy (`MapView.tsx` + pure helper in `bart-math`)

Surface rider-friendly micro-location labels derived purely from `(train, stationById, progress)` inside `MapView`'s selected-train card (`positionText`) — replacing generic `"Between A and B"` when more specific context is reliable:

- `AT_STATION`: `"At <Station Name> Platform <code?>"` (e.g., `"At Embarcadero Platform 2"`).
- `IN_TRANSIT` across Transbay corridor (`EMBR ↔ WOAK`): `"In Transbay Tube"` for mid-tube progress (`0.12 <= progress <= 0.88`).
- `IN_TRANSIT` within final approach (`progress >= 0.8` or `etaNextSec <= 45`): `"Approaching <Next Station>"` (e.g., `"Approaching MacArthur"`).
- All other mid-segment states: retain `"Between <Previous> and <Next>"`.

---

## 4. Layer 2 — Offline-Compiled Empirical Calibration Dataset (`T-56`)

Replaces pure physics assumptions with observed BART speeds, segment run times, platform dwells, and timetable-padding ratios **compiled offline** into a tiny checked-in dataset (`~15–20 KB`) inside `@tidebound/bart-data`. Works in tunnels and offline with zero runtime server storage.

### 4.1 Checked-In Static Schema (`packages/bart-data`)

Add `segmentProfileSchema` / `segmentProfilesSchema` in [`packages/bart-data/src/schemas.ts`](../packages/bart-data/src/schemas.ts) and generate `packages/bart-data/generated/segment-profiles.json`:

```ts
export const segmentProfileSchema = z.object({
  /** Empirical median station-to-station run time excluding dwell (seconds). */
  medianRunSec: z.number().positive(),
  /** Baseline GTFS scheduled run time at calibration time (seconds), to measure timetable padding. */
  scheduledRunSec: z.number().positive(),
  /** Calibrated median platform dwell at the origin station (seconds), if observed. */
  originDwellSec: z.number().nonnegative().optional(),
  /** 21 monotonically non-decreasing distance fractions in [0, 1] at 5% time steps (0.00..1.00). */
  curve: z.array(z.number().min(0).max(1)).length(21),
  /** Clean sample count aggregated into this segment (0 = physics prior only). */
  samples: z.number().int().nonnegative(),
  source: z.enum(["physics", "log-calibrated", "gps-calibrated"]),
});

export const segmentProfilesSchema = z.object({
  generatedAt: z.string(),
  /** Keyed by directed station pair "<FROM_STN>-><TO_STN>", e.g. "COLM->DALY". */
  segments: z.record(z.string().regex(/^[A-Z0-9]{4}->[A-Z0-9]{4}$/), segmentProfileSchema),
});
```

Wire as optional `segmentProfiles?: SegmentProfiles` on `BartStaticData` (`packages/bart-math/src/types.ts`) so existing tests and fixtures keep passing untouched. At ~100–110 directed rail station pairs × ~150 bytes each, the checked-in JSON stays **under ~20 KB**.

### 4.2 Two-Pass Offline Calibration CLI (`calibrate-profiles`)

Run locally by the maintainer (`pnpm --filter @tidebound/bart-data calibrate-profiles`) to emit `generated/segment-profiles.json`:

- **Pass A — Zero-GPS Log Calibration (all 50 stations, including tunnels):**
  - Reads existing backend raw NDJSON logs (`apps/backend/src/poller/raw-logger.ts`: GTFS-RT `TripUpdates` + ETD snapshots).
  - Extracts actual stop-to-stop transition durations and station dwells across non-delayed trips (excluding outliers > 1.35× scheduled run or stalled/held events).
  - Updates `medianRunSec` and `originDwellSec` across every directed pair (`source: "log-calibrated"`), keeping Layer 1's curvature/ATO curve shape scaled to observed run times.
- **Pass B — Empirical GPS Trace Calibration (above-ground speed curves):**
  - Ingests standard external `.gpx` or normalized `.json` ride files (`[lat, lng, timestampMs, accuracyM?]`) from local folders.
  - **Filtering & track snapping:** Drop fixes with `accuracyM > 30`, snap onto `shapes` rejecting off-track fixes (`> 100 m`, e.g., highway/Uber detours or tunnel multipath), drop tunnel signal blackouts (`gap > 15 s`), and discard held/stalled segment traversals (`duration > 1.35 * medianRunSec`).
  - **Aggregation:** Slice each valid ride by directed station passage (`<FROM>-><TO>`). Once `samples >= 3` for a segment, compute point-wise median `d(t)` at the 21 5%-time buckets and enforce monotonicity (`source: "gps-calibrated"`).
  - **Underground segment rule:** Underground segments (`EMBR->WOAK`, downtown SF, Berkeley Hills tunnel, Colma–SFO portals) retain Pass A run times + Layer 1 ATO physics curves since surface GPS drops out inside tubes.
- **Timetable-padding compensation (`bart-math/src/positions.ts`):**
  - When `medianRunSec` is systematically shorter than the live segment span `scheduledSpan` (e.g., `COLM → DALY` merge padding), compute elapsed fraction against `effectiveSpan = lerp(scheduledSpan, medianRunSec, confidence)` — **strictly clamping `progress <= 0.98`** so a train never renders as having passed `toStop` until its arrival timestamp / GTFS-RT update clears it.

### 4.3 Trace Collection UX Status (Postponed / TBD)

> [!NOTE]
> **Postponed pending maintainer verdict:** How real rider GPS traces are recorded/imported (e.g., external `.gpx` apps vs Phase 3 native ride logbook exports vs an opt-in browser utility) is intentionally left **TBD** for now.
> - `apps/web` **stays 100% location-free** (no `navigator.geolocation` permission prompts or recorder UI yet).
> - Layer 1 physics + Pass A backend-log calibration (`medianRunSec` + `originDwellSec`) deliver major accuracy gains without needing any GPS trace capture feature first.

### 4.4 Privacy & Hygiene Invariants

- Raw `.gpx` / `.json` traces are local maintainer calibration inputs only — **never** committed to git (`.gitignore`) and **never** sent to `apps/backend`.
- Only anonymous, aggregated segment statistics (`segment-profiles.json`) ship inside `packages/bart-data`.

---

## 5. Layer 3 — Future Phase 3/4 Opt-In Live Crowdsourced GPS Assist (`T-57`, Roadmap Only)

Live crowdsourced train tracking (similar to Transit App's GO) solves what historical profiles cannot: spotting real-time early/late departures or mid-tunnel-exit holds **before** BART's GTFS-RT feed refreshes. Because this requires active rider density (~50 peak trains) and background location access, it is explicitly scoped for **Phase 3 (Expo native mobile) / Phase 4 (optimization)**.

**Hard privacy & zero-DB contract (`AGENTS.md` §3):**
1. **Explicit opt-in only while riding:** Only active in the Phase 3 mobile app when a rider explicitly opts in and has tapped `Boarded` (coupled to a resolved `tripId`). Never tracks passively.
2. **On-device track snapping:** Raw GPS `(lat, lng)` **never leaves the phone**. The mobile app snaps location locally against `bart-data` `shapes` and emits only anonymous telemetry:
   `{ tripId, trackDistM, speedMps, accuracyM, observedAtMs }` — zero `lat`/`lng`, zero `deviceId`/`riderToken`, zero cookies, zero database persistence.
3. **Ephemeral backend consensus + anti-spoofing:**
   - Stored solely in an in-memory ring buffer per `tripId` with **60-second TTL**.
   - **Plausibility gate:** Reject samples failing accuracy (`> 35 m`), off-line progress bounds, impossible speeds (`> 38 m/s`), or jumps > 250 m ahead/behind recent snapshots without intermediate progression; aggregate via median when 2+ corroborating samples exist, or bounded-rate sanity check on a single verified rider.
   - Rate-limited per IP and per `tripId`.
4. **Graceful underground fallback:** When entering the Transbay Tube or subway tunnels (or when 0 opt-in riders are aboard), predictions automatically blend back to **Layer 1 + Layer 2** without jumps.
5. Requires explicit [`/privacy`](../apps/web/src/app/privacy/page.tsx) and [`/terms`](../apps/web/src/app/terms/page.tsx) updates before shipping in Phase 3/4.

---

## 6. Chunked Implementation Roadmap & Field Verification

### Implementation Chunks (Future Work)
1. **Layer 1A — Kinematics & Dwell (`T-40`, `bart-math`):** Curvature + ATO $d(t)$ solver, default 20 s intermediate rail dwell, micro-location copy helper, and optional `speedMps`/`computedAtMs` on `TrainPosition`.
2. **Layer 1B — Dead-Reckoning & Card UI (`T-40`, `apps/web`):** `MapCanvas.tsx` + `track-snap.ts` forward dead-reckoning with ~1.5 s smooth poll-correction blending and `MapView.tsx` micro-location strings.
3. **Layer 2A — Schema & Log Calibration (`T-56`, `bart-data` + `bart-math`):** `segmentProfilesSchema`, `segment-profiles.json`, Pass A raw NDJSON log calibrator CLI, and bounded padding compensation in `positions.ts`.
4. **Layer 2B — GPS Trace Compiler (`T-56`, `bart-data`):** Pass B `.gpx`/`.json` trace ingestion once the maintainer finalizes trace capture UX.
5. **Layer 3 — Crowdsourced Mobile Assist (`T-57`, Phase 3/4):** On-device snapping telemetry + ephemeral 60 s consensus buffer after native app launch.

### Field Evaluation Protocol (`docs/REAL-WORLD.md`)
- **Metric 1 (Crossing accuracy):** On padded straight segments (e.g., `COLM → DALY`) and curved segments (`BALB → DALY`), measure $|t_{\text{physical crossing}} - t_{\text{map crossing}}|$ during real rides; target **`< 5 s`** after Layer 1 + 2 (down from ~15–20 s).
- **Metric 2 (Dwell realism):** Arrows dwell at stations (`AT_STATION` / `"At <Station> Platform"`) rather than sliding through zero-dwell intermediate stops.
- **Metric 3 (Smoothness):** Fresh 10 s updates converge smoothly over ~1.5 s without backward jitter or overshooting platforms.
