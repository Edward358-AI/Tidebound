# High-Accuracy Train Tracking Specification (Layers 1–3)

Canonical specification for improving `/map` and `bart-math` train positioning accuracy beyond linear timetable interpolation, compensating for BART's lack of a public `VehiclePositions` GTFS-RT feed.

> [!NOTE]
> **Status (2026-12-06): Layers 1 (`T-40`) & 2 (`T-56`) implemented; Layer 3 (`T-57`) stays Phase 3/4 roadmap.** Preserves Tidebound's core constraints ([`AGENTS.md`](../AGENTS.md) §3): zero database, zero user accounts, zero server-side PII. Everything in Layers 1 and 2 runs purely from `bart-data`, `bart-math`, existing public GTFS-RT/ETD feeds, and offline-compiled anonymous speed profiles.

---

## 1. Problem Statement & Measured Field Baseline

Live ride verification on BART surfaced two concrete accuracy issues and a tab-sleep visual quirk:

- **Corridor lag (~15–20 s):** Straight/padded corridors (e.g., **Colma → Daly City**) physically crossed **~15–20 seconds ahead** of rendered map arrows, while curved corridors (e.g., **Balboa Park → Daly City**) appeared nearly on time.
- **False departure during live platform holds (`Fruitvale 15:43–15:53`):** BART's ETD feed reported `Leaving` (`minutes === 0`) for 5–9+ continuous minutes while a Blue-line train sat held on Fruitvale Platform 1. Because `deriveTrainPositions` reads only GTFS-RT `TripUpdates` (ignoring ETD) and `resolveTripSchedule` carried the downstream Coliseum delay forward, `/map` drifted the train halfway toward Coliseum instead of holding it at Fruitvale. (`T-32` caught `Held (+8m)` / `Held (+9m)` via ETA slip once downstream slip crossed 4 min, though `AT_STATION → IN_TRANSIT` flips restart `deriveHeldTrains`'s station timer.)
- **Tab-wake "300 mph" catch-up zoom:** `live-data.tsx` pauses polling when backgrounded (`document.hidden`). Returning from another app feeds `MapCanvas` a snapshot 30–90 s newer; any train that moved `< SNAP_DISTANCE_METERS` (`2,000 m`) is interpolated across 10 s instead of snapping cleanly.

Four root causes in the current pipeline drive the systematic error:

1. **Built-in ~10 s backward tweening (`apps/web/src/components/transit/MapCanvas.tsx`):**
   - Each 10-second poll/socket update at time $T$ tweens markers from `prev` ($T - 10\text{ s}$) → `next` ($T$) over the *following* 10 seconds ($T \to T + 10\text{ s}$).
   - Every arrow is therefore systematically ~10 seconds behind the server's latest snapshot, plus BART's ~10–30 s upstream track-circuit → GTFS-RT propagation latency.
2. **Flat constant-speed linear interpolation (`packages/bart-math/src/positions.ts`):**
   - `progress = (timeSec - fromStop.departureSec) / (toStop.arrivalSec - fromStop.departureSec)` maps linearly onto track distance along GTFS `shapes`.
   - It ignores BART's **ATO (Automatic Train Operation)** physics: snappy **3.0 mph/s ($1.34\text{ m/s}^2$)** low-speed acceleration tapering at high speed, ~1.2 m/s² service braking, discrete speed-coded ceilings through curves/junctions (e.g., I-280/Broad St curve entering Daly City), and Performance Level 2 (~70 mph) straightaways.
3. **Zero modeled platform dwell on intermediate stops & missing ETD platform-pin:**
   - Many intermediate GTFS stops publish `arrivalSec === departureSec` (no explicit dwell window), causing rendered arrows to fly past platforms instead of pausing during ~20–45 s dwells.
   - Worse, BART sets ETD to `"Leaving"` upon platform berth and leaves `"Leaving"` active until physical departure — while `positions.ts` never consults ETD to hold delayed platform trains at `AT_STATION`.
4. **Asymmetric timetable padding:**
   - Merge/terminus approaches (e.g., `COLM → DALY`, airport approaches, junction approaches) carry hidden schedule buffer, making real ATO runs noticeably faster than linear segment time — whereas tight curves slow trains down and partially mask the 10–20 s lag.

### 1.1 Empirical Baseline from Local `2026-12-05` Logs & GTFS Geometry

Read-only replay of ~3.3 hours of local NDJSON feeds (`apps/backend/logs/2026-12-05-{etd,tripUpdates}.ndjson`) paired with `packages/bart-data/generated/shapes.json` confirmed our field observations quantitatively:

- **Oakland Wye curvature matches real BART speed limits:** 3-point Menger curvature on GTFS `shapes.json` (`a_lat = 1.0 m/s²`) derives the real Oakland Wye slowdowns automatically without hard-coding:
  - `WOAK ↔ 12TH`: min curve radius **`151–155 m`** → **`27.5–27.9 mph`** cap
  - `WOAK ↔ LAKE`: min curve radius **`132–154 m`** → **`25.7–27.8 mph`** cap (`WOAK → LAKE` averaged ~18.7 mph across `350 s` real run+dwell)
  - `12TH ↔ LAKE`: min curve radius **`112–122 m`** → **`23.7–24.7 mph`** cap (`12TH → LAKE` `197 s` vs `LAKE → 12TH` `177 s`)
- **Corridor run-time skew vs 60 s-rounded GTFS timetable (observed stop-clear medians including 1 dwell):**
  - `COLM → DALY`: **`223 s`** observed vs `240 s` scheduled (**-17 s faster**, matching the observed ~15–20 s physical crossing lead).
  - `DALY → COLM`: **`229 s`** observed vs `300 s` scheduled (**-71 s faster**, heavy terminal padding).
  - `BALB → DALY`: **`256 s`** observed vs `240 s` scheduled (**+16 s slower**, canceling client lag so crossings appeared on time).
  - `WOAK → 12TH`: **`254 s`** observed vs `300 s` scheduled (**-46 s faster**); `LAKE → 12TH`: **`177 s`** observed vs `120 s` scheduled (**+57 s slower**); `EMBR → WOAK`: **`416 s`** observed vs `420 s` scheduled (-4 s, steady Transbay Tube).
- **GTFS-RT transport lag is negligible:** `receivedAtMs - FeedHeader.timestamp` across 1,201 ticks measured **`p50 = 0.8 s`** (`p90 = 1.6 s`, `max = 2.2 s`) — so API polling lag is almost entirely upstream inside BART's track-circuit pipeline rather than network fetch delay.
- **ETD `"Leaving"` spans ~53–63 s (498 departures):** Median continuous `"Leaving"` duration is **`62–63 s`** at `WOAK`/`12TH`/`LAKE`/`FTVL`/`COLS`/`BALB` (`p25 = 52–53 s`, `p75 = 69–83 s`, `p90 = 74–96 s`) and **`53 s`** at `COLM`/`EMBR` (up to `p90 = 124 s` at `DALY`). Because `"Leaving"` activates roughly **30–40 s *before*** stopping (while braking in) and stays active through the dwell, `"Leaving"` alone is too coarse to mark arrival or departure on its own.

### 1.2 Empirical Ground Truth from `2026-12-05` Paired Strava GPX + NDJSON Logs (Provisional, `n = 1`)

Cross-alignment of an 850-point 1 Hz Strava GPX trace (`tripId=1968968`, Blue eastbound `FTVL → COLS → SANL → BAYF → CAST`, `15:46:42–16:07:19 PST`, including the Fruitvale hold) against local `2026-12-05` / `2026-12-06` backend `etd` and `tripUpdates` NDJSON logs uncovered four concrete behaviors. **Provisional `n = 1` sample** — pending validation against broader upcoming multi-station rides (`DUBL → CIVC → DBRK → DUBL` during Sunday's Transbay Tube Red/Green single-tracking outage, plus repeated `MLBR ↔ SBRN` passes):

1. **Wayside ATO step-down approach (`68 → 48 → 34 mph`):**
   - **Mainline cruise (`FTVL → COLS`, `COLS → SANL`, `SANL → BAYF`):** Sustained **`68.0–68.6 mph`** (PL2 `70 mph` wayside code, held even while ~8 min late).
   - **Two-step approach plateaus:** Trains did **not** cruise at 68 mph into a single last-moment brake ramp. Instead, wayside blocks stepped down cleanly ~1.5–2 mph below the `70 / 50 / 36 mph` MUX codes: **Step 1 `47.7–48.4 mph`** starting ~1.1–1.5 km out, then **Step 2 `33.8–34.5 mph`** (~450–650 m out, held flat for **30–50 s**), followed by ~15 s service braking (`~2.0 mph/s`) to a stop.
   - **Junction / grade corridor (`BAYF → CAST`):** Held **`47.6–48.6 mph`** across nearly the full 4.8 km (`BAYF` junction + I-580 grade/curves; one brief ~57–59 mph bump) before **`33.2–34.4 mph`** into Castro Valley.
   - **Model accuracy benchmark (moving phase vs GPX):**

     | Segment | True Run | Linear (`RMS / Max`) | Symmetric ATO (`RMS / Max`) | **Step-Down ATO (`RMS / Max`)** | Sim Time vs True |
     | --- | ---: | :---: | :---: | :---: | :---: |
     | `FTVL → COLS` | `161 s` | `294 m / 480 m` | `225 m / 381 m` | **`70 m / 108 m`** | `160 s vs 161 s` |
     | `COLS → SANL` | `215 s` | `367 m / 574 m` | `287 m / 478 m` | **`102 m / 178 m`** | `204 s vs 215 s` |
     | `SANL → BAYF` | `187 s` | `271 m / 443 m` | `147 m / 276 m` | **`51 m / 88 m`** | `183 s vs 187 s` |
     | `BAYF → CAST` | `248 s` | `177 m / 324 m` | `86 m / 150 m` | **`20 m / 42 m`** | `250 s vs 248 s` |

2. **Measured physical dwells vs GTFS schedule (`33–39 s` vs `18 s`):**
   - True wheel-stop to wheel-start dwells measured **`39 s` at `COLS`**, **`33 s` at `SANL`**, and **`36 s` at `BAYF`** (Strava auto-pause un-paused cleanly on initial roll-out), while BART GTFS hardcoded **`18 s`** at `COLS`/`SANL` and `36 s` at `BAYF`.
   - GTFS-RT **arrival** predictions were accurate within **`4–13 s`** (`+4 s` `COLS`, `+5 s` `SANL`, `+13 s` `BAYF`, `-9 s` `CAST`), whereas GTFS-RT **departures** ran `10–17 s` early at `COLS`/`SANL` because of the `18 s` scheduled dwell.
3. **Second-by-second alignment (`GPX wheels` vs `ETD "Leaving"` vs `GTFS-RT stop-drop`):**
   - **ETD `"Leaving"` ON:** Turned on **`17–27 s` before physical wheel-stop** (feed timestamp; `3–19 s` on poll receipt) right as the train entered the `34 mph` final approach block.
   - **ETD `"Leaving"` OFF:** Cleared **`+3 to +12 s` after wheel-start** (feed time; `+18 to +30 s` on poll receipt).
   - **GTFS-RT stop-drop (`stopTimeUpdate[0]` advancing):** Dropped **`+6 to +20 s` after wheel-start** (`+7 to +21 s` on poll receipt — faster than ETD clear on 3 of 4 stops).
   - **Fruitvale hold signature (`15:43:17 → 15:51:54`):** **Both** feeds confirmed the train stayed berthed — ETD held `Leaving`, and GTFS-RT retained `FTVL` as `stopTimeUpdate[0]` (frozen at `15:43:55 / 15:44:13` while downstream `COLS` delay incremented) until `15:52:14`. Taking `min(gtfsRtStopDropMs, etdLeavingClearMs) - 10–12 s` recovered physical pull-out within **`±5 s`** across every stop.

---

## 2. Architecture Overview (3-Layer Design)

BART runs on **ATO block speed codes**, making normalized distance-vs-time $d(t)$ curves between consecutive stations highly repeatable — including underground segments (Transbay Tube, Market St subway, Berkeley Hills tunnel, Colma–SFO) where GPS signals fail.

```mermaid
flowchart TD
    subgraph L1["Layer 1 — Zero-Data Kinematics & Forward Dead-Reckoning (T-40)"]
        S["GTFS shapes (bart-data)"] --> PHYS["Curvature & ATO Physics Solver<br/>(v_max, curve radius R, accel/decel)"]
        PHYS --> PROF["Normalized d(t) Curve<br/>21 samples / directed pair"]
        DWELL["Station-Tier Dwell +<br/>Inverted ETD 'Leaving' Pin"] --> POS["bart-math deriveTrainPositions<br/>(curve lookup + speedMps / computedAtMs)"]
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

> [!NOTE]
> **True 1:1 map scaling (`generate-network.mjs`):** `/map` renders real WGS-84 `(lng, lat)` coordinates simplified from GTFS `shapes.json` to `0.00004°` (~4 m) over MapLibre/Protomaps street tiles. Because all physics curves and `track-snap.ts` distances (`alongM`) operate in real meters, train positions scale accurately across every zoom level automatically (no viewport rescaling needed; `shared-track.mjs` only offsets parallel lines visually by a few pixels). OpenRailwayMap `maxspeed` tags may serve as an optional offline sanity check, not a primary runtime source.

Using the existing `[lat, lng, distTraveled]` polylines in GTFS `shapes`:

1. **Segment resampling:** Extract the projected sub-polyline between each directed station pair `(fromStationId, toStationId)` and resample at ~30 m intervals (smoothing vertex jitter so tiny GPS digitization wiggles do not create false tight curves).
2. **Local curve radius $R(s)$:** Compute 3-point Menger curvature radius at each interior sample point $s_i$:
   $$R_i = \frac{|p_{i-1} p_i| \cdot |p_i p_{i+1}| \cdot |p_{i-1} p_{i+1}|}{4 \cdot \text{Area}(\triangle p_{i-1} p_i p_{i+1})}$$
3. **Static speed ceiling $v_{\max}(s)$:** Clamp speed at each sample using documented **BART ATO & Fleet of the Future engineering limits** (wayside discrete MUX speed codes: `0, 6, 18, 27, 36, 50, 70, 80 mph`):
   - **Operational cruise ceiling (Performance Level 2 default):** Nominal `70 mph` code yields **$v_{\text{cruise}} \approx 30.6\text{–}31.3\text{ m/s}$ (`~68.5–70 mph`)** (empirically steady at `68.0–68.6 mph` in `2026-12-05` GPX even when running late; `80 mph` / $35.8\text{ m/s}$ reserved for PL1 headroom).
   - **Lateral curve ceiling:** $v_{\text{curve}}(s) = \sqrt{a_{\text{lat}} \cdot R(s)}$ with comfort lateral acceleration limit $a_{\text{lat}} = 1.0\text{ m/s}^2$, optionally quantized/sanity-checked toward BART MUX code tiers.
   - **Interlocking, junction, grade & fleet slowdowns (`STATIC_ZONE_CAPS`):** Straight-track switches, interlockings, yard throats, steep grades, and non-mainline fleets are invisible to 2D curvature $R(s)$ (`kinematics.ts` supports `segmentCapMps`, `departCapMps`/`departM`, `approachCapMps`/`approachM`, `midZones`, `skipWaysideStepdown`, and optional `lineId`-keyed overrides cached in `index.segmentCurveCache` by `${shapeId|chord}:${lineId ?? "*"}:${from}->${to}`). Verified against BART's June 2013 SCOA Final Report, `bart-max-ato-speeds-2020.csv`, OSM `maxspeed` tags, and 16,845 logged ETD `"Leaving"` intervals (compiled in [`docs/research/`](research/bart-speed-research.md)):
     - **Oakland Wye (`7.2 m/s` / 18-code):** `WOAK↔LAKE`, `12TH↔LAKE`, `12TH->WOAK`, plus **per-line `WOAK->12TH`** (`yellow:WOAK->12TH` via CX Platform 3 at `15.4 m/s` vs `red:WOAK->12TH` via C1 curve at `7.2 m/s`).
     - **Subways & corridors:** Market St / Glen Park / Berkeley / `MCAR->ASHB` (`21.5 m/s`, plus `11.2 m/s` NB Market departures `MONT->EMBR`, `POWL->MONT`, `CIVC->POWL` and `330 m` `11.2 m/s` into `MCAR` from `ASHB`/`ROCK`), `12TH↔19TH` (`15.4 m/s` + `11.2 m/s` platform zones), `19TH↔MCAR` (`21.5 m/s`/`15.4 m/s` + `425 m` `11.2 m/s` into `19TH`), I-580 `CAST↔WDUB` (`21.5 m/s` standing restriction), `CAST->BAYF` (`21.5 m/s` / `15.4 m/s` last ~950 m), SFO Wye partial caps (`SFIA↔SBRN` `15.4 m/s` 1,200 m + `350 m` `7.2 m/s` stub approach into `MLBR`), `DALY↔COLM` (`15.4 m/s` + `450 m` `11.2 m/s` at `DALY`), temporary `BALB↔DALY` slow-order stretch (`15.4 m/s` + `11.2 m/s` ~1,200 m SB / ~500 m NB, revert to `21.5 m/s` once lifted), and `27`-code `11.2 m/s` approaches (`NCON↔PITT`, `WDUB↔DUBL`, `FTVL->LAKE`).
     - **Non-mainline fleets:** **OAC** (`COLS↔OAKL`: `13.4 m/s` / 30 mph Doppelmayr constant cable speed with `skipWaysideStepdown: true`) and **eBART** (`PCTR↔ANTC`: `33.5 m/s` / 75 mph Stadler GTW cruise ceiling).
   - **Boundary & wayside approach step-down blocks:** $v(0) = 0$, $v(L) = 0$, with asymmetric wayside speed-code steps approaching the destination platform (provisional `2026-12-05` GPX constants, overridable per segment in Layer 2): cap the outer approach (~1,150 m out) to **`~48 mph` (`21.5 m/s`)** under the `50 mph` code, and the inner final block (~520 m out) to **`~34.5 mph` (`15.4 m/s`)** under the `36 mph` code before final braking into the platform.
4. **Two-pass tapered kinematic envelope:**
   - **Forward pass (tractive-effort tapered acceleration):** Starting acceleration **$a_0 = 1.34\text{ m/s}^2$ (`3.0 mph/s`)** held up to ~31 mph ($13.9\text{ m/s}$), tapering smoothly toward ~0.78 mph/s ($0.35\text{ m/s}^2$) near 70–80 mph:
     $$a(v) = \begin{cases} 1.34 & v \le 13.9\text{ m/s} \\ \max\big(0.35,\; 1.34 \cdot \frac{13.9}{v}\big) & v > 13.9\text{ m/s} \end{cases}$$
   - **Backward pass (service braking `~2.0 mph/s` / `~0.9–1.2 m/s²`, ~15 s from `34 → 0 mph`):** $v_i = \min\big(v_i, \sqrt{v_{i+1}^2 + 2 d \Delta s}\big)$
5. **Time integration & normalization:** Integrate $\Delta t_i = \frac{2 \Delta s}{v_{i-1} + v_i}$ to cumulative time $T(s)$, normalize both $u = T(s) / T(L) \in [0, 1]$ and $d = s / L \in [0, 1]$, and sample $f_{A \to B}(u)$ at 21 uniform 5% time steps ($u \in \{0.00, 0.05, \dots, 1.00\}$).
   - Purely deterministic per `(fromStationId, toStationId)` (or segment geometry hash) and cached inside `TransitIndex` (`WeakMap<BartStaticData, TransitIndex>`).
   - Evaluate instantaneous normalized velocity $f'_{A\to B}(u)$ to report realistic speed right out of stations, around curves, and into braking zones.

### 3.2 Station-Tier Dwell, Inverted ETD `"Leaving"` Pin & Stuck-Platform Hold Fix (`T-32`)

- **Station-tier modeled dwell fallback (`bart-math`):**
  - Keep GTFS-RT `arrivalSec` as the arrival anchor (empirically accurate within `4–13 s`), and always honor long explicit GTFS / GTFS-RT holds when `stop.departureSec > stop.arrivalSec` (capturing real 1–3+ min holds at turnbacks/junctions such as `DALY`).
  - Note from `2026-12-05` GPX (`n = 1` provisional): `COLS` (`39 s`) and `SANL` (`33 s`) dwelled much longer than GTFS's hardcoded `18 s` (and `BAYF` dwelled `36 s`, matching GTFS `36 s`). Pending multi-ride validation (`DUBL → CIVC → DBRK → DUBL` and `MLBR ↔ SBRN`), use station-tier defaults (**`25–35 s`** standard/suburban, **`32–40 s`** downtown/major transfer hubs `EMBR`, `MONT`, `POWL`, `CIVC`, `12TH`, `19TH`, `WOAK`, `MCAR`, capped at `<= 25%` of adjacent segment span) whenever `arrivalSec === departureSec` — and evaluate raising short `18 s` GTFS non-terminal dwells up to the tier floor once confirmed across additional rides.
  - Layer 2 calibrated `originDwellSec` overrides tier defaults once populated.
- **3-Phase ETD `"Leaving"` & GTFS-RT stop-retention rule (Bug 1 contract):**
  - Because BART's ETD flips to **`Leaving`** (`isLeaving: true` / `minutes === 0`) **`17–27 s` before wheel-stop** (entering the `34 mph` approach block; `~53–63 s` median total duration across 498 observed departures) and stays active alongside GTFS-RT `stopTimeUpdate[0]` retention throughout holds like Fruitvale (`15:43–15:53`), handle platform berth by phase:
    1. **Approaching (`nextStationId === S` while still decelerating into `S`):** When `"Leaving"` turns on at `S`, **do NOT pin early** — keep smoothly decelerating along the step-down braking curve toward `S` so the arrow doesn't teleport onto the station dot ~20–35 s ahead of the real train.
    2. **Berthed / Held (train has reached `previousStationId === S` / `arrivalSec`, and either `etdPinnedStations?.get(tripId) === S` or GTFS-RT still retains `S` as `stopTimeUpdate[0]` past `departureSec`):** **Pin at `AT_STATION` on `S`** (`nextStationId: S`, `progress: 0`, `speedMps: 0`) for as long as either berth signal holds (preventing Fruitvale-style mid-block drift during platform delays).
    3. **Departing (whichever clears first — GTFS-RT `stopTimeUpdate[0]` dropping `S` or ETD `"Leaving"` clearing at `S`):** Record **`observedDepartureMs`** (`Map<string, { stationId: StationId; departedAtMs: number }>` passed via `DeriveTrainPositionsOptions.observedDepartures`, back-calculated as `firstClearMs - departureClearOffsetSec`, provisional **`10–12 s`**) and launch along the `3.0 mph/s` acceleration curve from `observedDepartureMs` instead of stale/rounded `fromStop.departureSec`. Live-QA hardening (`70bd0f1`–`2ed1843`) cascades `observedDepartures` monotonically across downstream stops (`k >= i + 2`), anchors `observedDepSec` once a stop has dropped behind `firstRemainingStu`, and surfaces live pinned/cascaded lateness (`effective - scheduled`) in `delaySec`.
  - **Backend wiring (`packages/bart-math/src/positions.ts` + `apps/backend/src/routes/transit.ts` & `watcher.ts`):** Add optional `etdPinnedStations?: ReadonlyMap<string, StationId>` and `observedDepartures` on `DeriveTrainPositionsOptions`, built once per snapshot via `resolveDepartures` strict `tripId` matching (with `originStopIndex === 0` ±300 s terminal fallback when `resolved === null`).
  - **Sync cross-reference ([`docs/SYNC-MAP.md`](SYNC-MAP.md)):** Pinning held trains at `AT_STATION` also keeps Train Sync riders whose badge moved onto that train during a platform hold visually anchored at the station instead of drifting mid-block.
- **Stuck-`"Leaving"` & transition-safe `Held` detection (Bug 2 contract, `T-32`):**
  - Fix two blind spots uncovered during the Fruitvale hold in [`packages/bart-math/src/disruptions.ts`](../packages/bart-math/src/disruptions.ts) and [`apps/backend/src/disruptions/watcher.ts`](../apps/backend/src/disruptions/watcher.ts):
    1. **Transition-safe lookback suffix:** Do not break `deriveHeldTrains`'s history scan (`disruptions.ts:L168-172`) when `s.nextStationId === train.previousStationId` across an `AT_STATION → IN_TRANSIT` flip at the same station, and retain delay samples while `status === "AT_STATION"` so the first ~2 minutes spent at a platform are never discarded.
    2. **Direct stuck-`"Leaving"` hold signal:** Track `leavingSinceByTrip: Map<string, { stationId: StationId; firstSeenMs: number }>` inside `DisruptionWatcher`. Because normal `"Leaving"` windows have `p50 = 53–63 s` and `p90 ≈ 74–96 s`, emit `HeldTrainInfo` (`heldSec`, `heldSinceMs: firstSeenMs`) only once a resolved `tripId` remains continuously pinned on `"Leaving"` at the same `stationId` for `>= 180_000 ms` (3 min) — or `>= 120_000 ms` (2 min) while `delaySec >= 120` — so normal ~60 s dwells never false-trigger `Held` while real holds surface before `+240 s` of downstream ETA creep. Preserve the scheduled-layover guard (never flag a train as held when GTFS explicitly schedules `departureSec - arrivalSec >= 180` and `now <= scheduledDepartureSec + 120`).

### 3.3 Additive `TrainPosition` Kinematics Metadata

Extend `TrainPosition` in [`packages/bart-math/src/positions.ts`](../packages/bart-math/src/positions.ts) with **optional, backward-compatible** metadata fields:

```ts
/** Instantaneous along-track speed estimate (m/s) at evaluation time (`0` when `AT_STATION` or held). */
speedMps?: number;
/** Epoch ms timestamp at which this position & speed were evaluated (server clock). */
computedAtMs?: number;
/** Derivation basis for this position snapshot (`"etd-pinned" | "rt-calibrated" | "rt-physics" | "scheduled"`). */
positionBasis?: TrainPositionBasis;
```

No breaking schema changes to `/v1/trains`, `/v1/trains/:tripId`, or `train:position` socket payloads; offline `deriveTrainPositions` populates `computedAtMs = nowMs()` and `positionBasis` cleanly too.

### 3.4 Client Forward Dead-Reckoning (`MapCanvas.tsx` + `track-snap.ts`)

Replace the current ~10 s lagging `prev → next` tween with **forward extrapolation along `StitchedTrack.alongM`**:

1. **Track velocity & extrapolated target:**
   - Using `serverNowMs()` ([`server-clock.ts`](../apps/web/src/lib/server-clock.ts)), elapsed time since server evaluation is:
     $$\Delta t = \text{clamp}\left(\frac{\text{serverNowMs}() - \text{computedAtMs}}{1000},\; 0,\; 12\right)$$
   - Extrapolate forward distance along `StitchedTrack` using `speedMps` (zero when `train.status === "AT_STATION"` or `(train.heldSec ?? 0) >= 240`), signed by travel direction relative to `StitchedTrack.coords`.
   - **Next-station clamp:** Stop forward extrapolation at the projected `alongM` of `nextStationId` (no train overshoots a station into the next block without a fresh snapshot confirming departure).
2. **Adaptive smooth poll-correction blend & monotonic overshoot hold:**
   - When a fresh 10 s poll/push arrives with a new `(lat, lng)` / `alongM`, compute correction residual $\delta = \text{renderedAlongM} - \text{targetAlongM}$.
   - Rather than teleporting or chasing from $T - 10\text{ s}$, forward catch-ups extend `CORRECTION_BLEND_MS = 1500` ms up to `MAX_CORRECTION_BLEND_MS = 6000` ms capped at `MAX_BLEND_EXTRA_SPEED_MPS = 25` m/s (snapping when `> MAX_BLEND_DISTANCE_METERS = 350` m).
   - Same-direction moving dead-reckoning overshoots up to `MAX_OVERSHOOT_HOLD_M = 150` m hold monotonically at/ahead of `minForwardAlongM` over up to `MAX_OVERSHOOT_BLEND_MS = 12000` ms until `targetAlongM` catches up, preventing backward snaps or slow slides on curve/approach decelerations.
   - Snap immediately if $|\delta| > 350\text{ m}$ (or `> 150 m` / `AT_STATION` >= `20 m` backward), direction reverses at a terminus, `document.hidden === true`, or `prefers-reduced-motion` is enabled.
3. **Tab-wake snap + micro-fade (Bug 3 contract in `apps/web/src/components/transit/MapCanvas.tsx`):**
   - Because mobile Safari / Chrome suspend background timers, `requestAnimationFrame`, and WebGL canvases (Service Workers cannot touch the DOM either), background DOM polling is not viable on mobile web.
   - Track `lastSnapshotMsRef` and `wasHiddenRef` via `document` `visibilitychange`:
     1. On wake (`visibilitychange` → visible): immediately advance cached `renderedTrainsRef.current` locally forward to `serverNowMs()` on Frame 1 before the fresh network response returns.
     2. When fresh `trains` arrive with `wasHiddenRef.current === true` **or** `now - lastSnapshotMsRef.current > 15_000`: bypass `prepareTrainTween` / `SNAP_DISTANCE_METERS` (`2,000 m`) catch-up interpolation, snap directly to the fresh server coordinates, and animate a `350 ms` opacity fade (`0.25 → 1.0`, skipped under `prefers-reduced-motion`) on the train symbol layers instead of running a 10 s catch-up zoom.

### 3.5 Micro-Location Copy (`MapView.tsx` + pure helper in `bart-math`)

Surface rider-friendly micro-location labels derived purely from `(train, stationById, progress)` inside `MapView`'s selected-train card (`positionText`) — replacing generic `"Between A and B"` when more specific context is reliable:

- `AT_STATION`: `"At <Station Name> Platform <code?>"` (e.g., `"At Embarcadero Platform 2"`).
- `IN_TRANSIT` across Transbay corridor (`EMBR ↔ WOAK`): `"In Transbay Tube"` for mid-tube progress (`0.12 <= progress <= 0.88`).
- `IN_TRANSIT` within final approach (`progress >= 0.8` or `etaNextSec <= 45`): `"Approaching <Next Station>"` (e.g., `"Approaching MacArthur"`).
- All other mid-segment states: retain `"Between <Previous> and <Next>"`.

### 3.6 Same-Track Non-Overtaking ("Follow-the-Leader") Invariant (`positions.ts`)

During backups on a shared corridor (e.g., Orange held near Coliseum → Blue held at Fruitvale → Green queuing behind Blue), two same-direction trains on a single inter-station track physically **cannot pass** each other:

- Run a pure post-pass inside `deriveTrainPositions` grouping active same-direction trains currently traversing the identical directed inter-station link (`previousStationId -> nextStationId`) outside multi-track passing/pocket hubs (`BAYF`, `MCAR`, `DALY`, `HAYW`, `CONC`, terminals).
- Clamp any trailing train's along-track progress/distance to stay at least one minimum safe separation headway (`~200–250 m`) behind a slower or held leading train, preventing phantom overtaking during cascading holds.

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
  - **Underground segment rule:** Underground segments (`EMBR↔WOAK`, Market St `EMBR↔GLEN`, Oakland/Berkeley subways `12TH↔19TH`, `19TH↔MCAR`, `ASHB↔DBRK`, `DBRK↔NBRK`, Berkeley Hills tunnel `ROCK↔ORIN`, and Colma–SFO portals `COLM↔SSAN↔SBRN` in `UNDERGROUND_SEGMENTS`) retain Pass A run times + Layer 1 ATO physics curves since surface GPS drops out inside tubes. `buildCalibratedMotion` in `packages/bart-math/src/positions.ts` overrides `baseMotion.curve` only when `profile.source === "gps-calibrated"`, so `"log-calibrated"` segments continue using live/per-line Layer 1 `d(t)` curves while still applying `medianRunSec` and `originDwellSec` padding compensation.
- **GTFS-RT / ETD dwell & `"Leaving"` sync calibration (`departureClearOffsetSec` + `originDwellSec`):**
  - Cross-align 1 Hz `.gpx` / Strava ride traces against local `apps/backend/logs/<YYYY-MM-DD>-{etd,tripUpdates}.ndjson` (`receivedAtMs` + `FeedHeader.timestamp`, already verified at `p50 = 0.8 s` fetch lag) to measure:
    1. True motionless platform dwell durations (`v < 0.5 m/s`) at standard vs hub stations (`originDwellSec`).
    2. `"Leaving"` onset lead time before physical wheel stop (`v -> 0`).
    3. `"Leaving"` clear lag after physical pull-out (resolving 700-ft train nose exit `0 s` vs tail track-circuit clearance `+5–8 s` for `departureClearOffsetSec`, plus any upstream `feedLatencyOffsetSec`).
  - Combining those three measurements determines the cleanest handoff between braking approach, `AT_STATION` dwell, and `observedDepartureMs` launch despite `"Leaving"`'s ~53–63 s window.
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

## 6. Implementation Status & Field Verification

### Implementation Chunks
1. **✅ Layer 1A — Kinematics, Dwell, Inverted `"Leaving"` Pin & Non-Overtaking (`T-40`, `bart-math` + `backend`):** Implemented in `packages/bart-math/src/kinematics.ts`, `positions.ts`, `disruptions.ts`, and `apps/backend/src/disruptions/watcher.ts` / `routes/transit.ts` (`1ad9ed0`). Curvature + step-down ATO $d(t)$ solver (`68.5 → 48 → 34.5 mph` wayside approach blocks, `3.0 mph/s` tapered accel, `0.9 m/s²` braking, static interlocking/grade slowdowns), station-tier intermediate dwells (`30 s` / `36 s`), dual ETD `"Leaving"` + GTFS-RT `stopTimeUpdate[0]` berth pin, first-clear `observedDepartures` (`11 s` `departureClearOffsetSec` default), stuck-`"Leaving"` `Held` fix, same-track `>= 220 m` follow-the-leader clamp, `formatTrainMicroLocation`, and optional `speedMps`/`computedAtMs` on `TrainPosition`.
2. **✅ Layer 1B — Dead-Reckoning, Wake Snap & Card UI (`T-40`, `apps/web`):** Implemented in `apps/web/src/components/transit/MapCanvas.tsx`, `src/lib/track-snap.ts`, and `src/components/pages/MapView.tsx` (`a712eb8`). Forward dead-reckoning along `StitchedTrack` with `1.5 s` smooth poll-correction blending, instant snap + `350 ms` fade on tab wake (`> 15 s` gap, skipped under `prefers-reduced-motion`), and micro-location copy on selected-train cards.
3. **✅ Layer 2A — Schema & Log Calibration (`T-56`, `bart-data` + `bart-math`):** Implemented in `packages/bart-data/src/schemas.ts`, `generated/segment-profiles.json`, `src/pipeline/calibrate-profiles.ts` (Pass A streaming NDJSON log calibrator), and `packages/bart-math/src/positions.ts` bounded timetable-padding compensation (`<= 0.98` progress clamp) (`98fa576`).
4. **✅ Layer 2B — GPS Trace Compiler & Latency Calibration (`T-56`, `bart-data`):** Implemented in `packages/bart-data/src/pipeline/calibrate-profiles.ts` (`--traces <dir-or-file>` for `.gpx`/`.json` traces with `accuracyM > 30`, `> 100 m` off-track, `> 15 s` gap, and `> 1.35 * medianRunSec` filters, `samples >= 3` point-wise median monotonic 21-sample `gps-calibrated` curves, underground segment preservation, and `--align-logs` paired NDJSON lag cross-alignment summary). Trace capture UX in `apps/web` remains postponed (§4.3; zero geolocation UI).
5. **✅ Live-QA Tracking & Follow Polish (`70bd0f1`–`neon`, `bart-math` + `apps/web`):** Added adaptive catch-up blending (`25 m/s` cap, `6 s` max, `350 m` snap) and monotonic forward overshoot hold (`150 m`, `12 s` max) in `track-snap.ts`, monotonic downstream `observedDepartures` cascade + `firstRemainingStu`-passed anchoring + live pinned/cascaded `delaySec` in `positions.ts`, stale GTFS-RT `"Leaving"` guard in `DepartureBoard.tsx`, live-synced selected-train card + omitted redundant `in now` copy in `MapView.tsx`, and map follow UX (`<= 13` zoom cap on stop, preserve follow + highlight ring + socket + banner across outside/station/other-train clicks, deselect on `Stop following`, auto-unfollow when filtering to a different line).
6. **✅ SCOA/OSM/ETD Speed-Profile & Fleet Calibration (`neon`, `bart-math` + `bart-data` + `docs/research/`):** Updated `STATIC_ZONE_CAPS` in `kinematics.ts` (`7.2 m/s` Oakland Wye, per-line `WOAK->12TH` `yellow` CX vs `red` C1 cached by `lineId`, Market/Oakland/Berkeley subways, I-580 `CAST↔WDUB`, `CAST->BAYF`, SFO Wye `SFIA->SBRN` partial cap + `MLBR` stub `7.2 m/s`, active temporary `BALB↔DALY` slow order, 27-code interlocking approaches, OAC `13.4 m/s` `skipWaysideStepdown`, and eBART `33.5 m/s` ceiling — cutting `|med - sim| >= 20 s` ETD outliers from `41` to `27` across 101 pairs while keeping GPX ground truth intact), restricted `buildCalibratedMotion` in `positions.ts` to override curves only on `gps-calibrated` profiles, expanded `UNDERGROUND_SEGMENTS` in `calibrate-profiles.ts` with Oakland/Berkeley subways (`12TH↔19TH`, `19TH↔MCAR`, `ASHB↔DBRK`, `DBRK↔NBRK`), regenerated `segment-profiles.json` (`84/101` log-calibrated), and committed offline empirical research artifacts under `docs/research/`.
7. **✅ Unscheduled `ADDED` Trip Synthesis & Entity Merge (`neon`, `bart-math` + `apps/backend`):** Merged repeated `feed.entity` entries sharing the same `tripId` and marked `ScheduleRelationship.ADDED` trips (`TripUpdateOverlay.added`) in `parsers.ts` without polluting `unmatchedStopIds` (eBART non-`ADDED` unknowns stay isolated). Added pure `resolveUnscheduledTrip` / `resolveUnscheduledTrips` (`packages/bart-math/src/unscheduled.ts`) inferring rail `(lineId, directionId, routeId)` and terminal-station `headsign` purely from `getLineStationOrder` + static platforms, prepending monotonic approach-window upstream stops when BART drops already-departed origin stops, and wiring into `deriveTrainPositions`, `deriveTrainPosition`, `deriveUpcomingStops`, and `deriveLineHealth`.
8. **Roadmap: Layer 3 — Crowdsourced Mobile Assist (`T-57`, Phase 3/4):** On-device snapping telemetry + ephemeral 60 s consensus buffer after native app launch.

### Required Regression Tests (Bug 1–3 & Core Layer 1 Rules)
- **Bug 1 (3-phase ETD `"Leaving"` + GTFS-RT stop-retention pin & first-clear `observedDepartureMs`):** `deriveTrainPositions` does NOT snap early during approaching `"Leaving"` (`progress < 0.95` into `FTVL`), holds `status: "AT_STATION"` on `FTVL` (`progress: 0`, `speedMps: 0`) once berthed when `etdPinnedStations` maps `tripId -> "FTVL"` or GTFS-RT still retains `FTVL` as `stopTimeUpdate[0]`, and releases smoothly along the step-down ATO curve anchored to `observedDepartureMs` once whichever signal clears first does.
- **Bug 2 (Stuck-`"Leaving"` + flip-safe `Held`):** `deriveHeldTrains` / `DisruptionWatcher` preserves hold continuity across an `FTVL -> COLS` station flip, ignores normal ~53–63 s `"Leaving"` cycles, and emits `HeldTrainInfo` once stuck on `"Leaving"` for `>= 180 s` (or `>= 120 s` when `delaySec >= 120`), while still ignoring scheduled layovers (`departureSec - arrivalSec >= 180`).
- **Bug 3 (Tab-wake snap & micro-fade):** `MapCanvas` / `track-snap` bypasses the 10 s catch-up tween and snaps directly when snapshot gap `> 15_000 ms` or `wasHidden` is set, triggering the `350 ms` fade cleanly without under-`prefers-reduced-motion` animation.
- **Same-track non-overtaking:** Trailing same-direction train on a single inter-station segment is clamped behind a held leading train (`>= ~200 m` headway) instead of overtaking it.

### Field Evaluation Protocol (`docs/REAL-WORLD.md`)
- **Metric 1 (Crossing accuracy):** On padded straight segments (e.g., `COLM → DALY`) and curved segments (`BALB → DALY`), measure $|t_{\text{physical crossing}} - t_{\text{map crossing}}|$ during real rides; target **`< 5 s`** after Layer 1 + 2 (down from ~15–20 s).
- **Metric 2 (Dwell realism):** Arrows dwell at stations (`AT_STATION` / `"At <Station> Platform"`) rather than sliding through zero-dwell intermediate stops.
- **Metric 3 (Smoothness):** Fresh 10 s updates converge smoothly over ~1.5 s without backward jitter or overshooting platforms.
- **Planned multi-ride calibration dataset (`n > 1` validation):** Validate provisional `2026-12-05` dwells (`33–39 s`), `68 → 48 → 34 mph` approach steps, and Oakland Wye / tunnel / outage behavior against upcoming Strava GPX + NDJSON pairs: `DUBL → CIVC → DBRK → DUBL` (during Sunday `2026-12-06` Transbay Tube single-tracking with Red/Green suspended) and repeated `MLBR ↔ SBRN` passes (`2026-12-12`).
