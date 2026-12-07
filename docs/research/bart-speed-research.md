# BART speed research for `kinematics.ts` / `TRAIN-TRACKING.md`

Collected 2026-12-05, extended 2026-12-06. Sources:

- the Bay Area Transit Discord (only that server);
- DNP_10's speed-code track map (vector PDF), traced per station pair into [`speedcodes-dnp10.csv`](speedcodes-dnp10.csv);
- OpenStreetMap `maxspeed` tags, mapped onto station pairs in [`osm-maxspeed-pairs.txt`](osm-maxspeed-pairs.txt) (© OpenStreetMap contributors, ODbL);
- BART's 2013 SCOA report;
- run times measured from two days of the backend's logged ETD feed;
- BART's own GTFS in `packages/bart-data/generated`;
- official eBART and OAC specs.

**r/BART could not be read.** Reddit is refused by all three tools ("not allowed due to safety restrictions"): Claude in Chrome (tried twice), the built-in browser, and web search. No code was changed.

## Key to the numbers

- BART speed codes (MUX ATC): **0 / 6 / 18 / 27 / 36 / 50 / 70 / 80 mph**. "PL2 is 70 70 50 36 27 18 06" (Great Western Panda). Under the default performance level PL2, an 80-code track runs at 70. PL1 allows 80 mph and a higher acceleration rate. It is used only to recover delays and is rare now. [1][2][3]
- **Trains run about 2 mph under every code.** jleeeeee, from cab-ride video: "For PL 2 that would be going from 80 70 50 36 27 18 06 to 70 68 48 34 24 16 04." This applies to both legacy and FOTF cars, and to PL1 too (DNP_10). [4][5] That is exactly the model's 68.5 / 48 / 34.5, so **the convention is confirmed**.
- Model caps below use **code − 2 mph**: 18→16 mph (7.2 m/s), 27→25 mph (11.2 m/s), 36→34.5 mph (15.4 m/s), 50→48 mph (21.5 m/s), 70/80→68.5 mph (30.6 m/s).
- BART's own 2013 SCOA report lists the same "fixed gears": 0, 6, 18, 27, 36, 50 and 70 mph. It says some sections are designed for 80 mph, but 70 is the maximum in use and 80 is unlikely to return (motor wear, propulsion failures, track maintenance). [S1 p. 23]
- `speedcodes-dnp10.csv` reads `from,to,track_m,code:meters;…`. Codes come from the colored track map. Each pair's total is scaled to the real GTFS shape distance, which is the same true-scale geometry the app uses. Inside a pair, though, DNP_10's diagram stretches some stretches more than others, so a zone edge can sit a few hundred meters off (±30% of a zone's length). Where OSM has tags, its zone edges are real track positions, and `osm-maxspeed-pairs.txt` gives them in meters from the first station along our own GTFS shapes. The map's "80" color is the legend's "70/80", so it runs at 68.5 under PL2.

## Civil-limit table

| from → to | cap mph (m/s) | zone / location | source | confidence |
|---|---|---|---|---|
| WOAK ↔ EMBR | 68.5 (30.6), no civil cap below PL2 | Transbay Tube: 80-code track run at PL2 70 | [6][7][8], map | **high** |
| WOAK ↔ EMBR (WOAK end) | 48 (21.5) for ~480 m (WOAK MP 1.55 → 1.85), then 70 to MP 2.67, then 80 | **BART's official table** [S2]. OSM (50 to ~1.15 km) and the map (to ~1.8 km) overstate it. The model's generic approach step-down still applies into WOAK | [S2], OSM, map, logs | **high** |
| WOAK ↔ EMBR (EMBR end) | 48 (21.5) for the last ~640 m (MP 7.0 → 7.40), 34.5 through EMBR (MP 7.41–7.63) | Official table [S2] | [S2] | **high** |
| EMBR → MONT → POWL → CIVC → 16TH → 24TH (and reverse) | 48 (21.5) segment cap, 34.5 station zones | Market St subway: 50 between stations, 36 inside stations. Traindragon's cab notes give 36-mph station zones of about 0.15 mi | [10], map | **high** |
| MONT → EMBR, POWL → MONT, CIVC → POWL (departure) | 25 (11.2), first ~200–380 m | 27-code departures on the eastbound/northbound Market St track | map | low |
| 24TH ↔ GLEN | 68.5 for ~0.4 km, 34.5 long GLEN approach (~1.3 km southbound) | Traindragon: M-line MP 10.46–10.72 at 36 (24th St zone), 11.34–12.18 at 80 | [10], map | medium |
| GLEN ↔ BALB | 48 (21.5) | 50 between, 36 zones (Traindragon: MP 13.30–13.52 at 36 for Balboa Park) | [10], map | **high** |
| BALB ↔ DALY | **Civil code:** 50 with long 36 zones per OSM (Nov 2024) and Traindragon; the map says 80 southbound. **Today's trains run slower than any of these:** about 230 s southbound and 214 s northbound stop to stop, roughly a 36 code with a 27 stretch (~1.2 km southbound, ~0.5 km northbound) | Matches the long-running Daly City–Balboa slow order reported Mar 2025–Nov 2026. The measured times can't settle 80 vs 50 while it lasts | OSM, [10], map, [11], logs | measured: medium; civil code: medium for 50 |
| DALY ↔ COLM | 36 most of the way, 48 at most for ~0.5 km, 25 (27-code) near DALY | Curve south of Daly City. OSM is mostly 36. The map adds ~0.5 km of 50. Both fit the measured times within 14 s | OSM, map, logs | medium |
| 12TH ↔ LAKE | **16 (7.2)** on the Wye curve (~0.2 km OSM, ~0.7 km map), 34.5 around it | Oakland Wye K–A curves (Orange). BART's diagram marks both curves 18 as the operating speed. "others = 18mph, though technically originally designed for 27mph" | [S1 Fig. 8], [12], OSM, map | **high** |
| WOAK ↔ LAKE | **16 (7.2)** on the direct M–A leg, ~1.0–1.3 km | Oakland Wye M1/M2 (Blue/Green): 18 is an imposed restriction, cut from the 27 design code after design problems that BART says were fixed; kept as a precaution. Measured: WOAK→LAKE fits the map's 1.3 km of 18 (+13 s); OSM's 0.75 km would be 57 s too fast. LAKE→WOAK lands between the two (~1 km) | [S1 Fig. 8], [12], OSM, map, logs | **high** (code), medium (length) |
| WOAK → 12TH | **Depends on the line.** Yellow (to Antioch): center **CX** track at **34.5 (15.4)**, arriving on 12th St platform 3 (upper level). Red (to Richmond): **C1** track via the **16 (7.2)** curve, arriving on platform 1 (lower level) | BART diagram: CX 36, the M2→C1 curve an imposed 18. Platform use comes from 2 days of ETD logs (Yellow on platform 3 107/107 times, Red on platform 1 61/62). Measured Red runs take ~75 s longer than Yellow; the simulation predicts 66 s | [S1 Fig. 8], [12][13], OSM, logs | **high** |
| 12TH → WOAK | **16 (7.2)** on the C2 → M1 curve (~0.9 km), then 27/36/50/36 into WOAK | All southbound trains. BART diagram: imposed 18. The OSM profile matches the measured time exactly (0 s); the map is within 5 s | [S1 Fig. 8], OSM, map, logs | **high** |
| 12TH ↔ 19TH | 25–34.5 (27/36-code) | Oakland subway: 27-code at both platforms | map | medium |
| 19TH ↔ MCAR | 48 max. Map: 27-code final ~425 m into 19TH, and 19TH→MCAR all 36 | Oakland subway and the MCAR interlocking. Traindragon: MCAR is "best guess 50mph because of all the turnouts". The all-36 profile and a mirrored 50-in-the-middle profile both simulate to 173 s, so the dispute doesn't change run times. Measured: within 10 s | [13], map, logs | medium (timing), low (exact codes) |
| ASHB → MCAR, ROCK → MCAR (last ~260–330 m) | **25 (11.2)** | MCAR interlocking approach is 27-code, slower than the model's 16.1 m/s for 450 m | map | medium |
| MCAR → ROCK | **Map profile**: 36 for ~0.4 km, 68.5 for ~0.9 km, 48 for ~0.5 km, 34.5 into ROCK | C line out of MacArthur. Measured times fit the map (−6 s). Traindragon's "C-line MP 0–1.6 at 36" is measured from the Oakland Wye [S3], so it covers the Oakland subway, not this segment | map, logs | medium |
| ASHB ↔ DBRK ↔ NBRK | 48 (21.5) segment cap | Berkeley subway: 36/50/36 | map | medium |
| ROCK ↔ ORIN | 68.5 (30.6) | Berkeley Hills Tunnel: 80-code track, straight, run at PL2 70. ORIN→ROCK matches the map (+1 s). ROCK→ORIN runs 38 s faster than the map's profile allows, so the map's slow zones on that side (1.2 km of 36 into ORIN, 1.5 km of 50 out of ROCK) are too long | [6], map, logs | **high** (cruise), low (eastbound zone lengths) |
| CONC ↔ NCON ↔ PITT | 68.5 cruise, PITT approach 25 (27-code ~0.7 km) | 80-code in the middle | map | medium |
| CAST → WDUB (last ~2.9 km) | **48 (21.5)** | "the slow section right before WDUB in the dublin direction is always 48 mph" and "between Dublin Hills Regional Open Space Preserve and Sri Sai Temple there is a 48 mph speed restriction" (Powell Transfer, twice). The map agrees: 50 for ~2.9 km. **BART's 2013 SCOA report:** several miles of the L line were cut from 70 to 50 mph about ten years before 2013, because tire blowouts on I-580 throw debris onto the track. So it is a standing restriction, in place since about 2003 | [S1 p. 23], [14][15], map | **high** |
| WDUB → CAST (first ~3.3 km) | 48 (21.5) | Same 50-code stretch, reverse direction | map | medium |
| WDUB ↔ DUBL | 48, 27-code ~330 m at DUBL | Terminal approach | map | medium |
| BAYF → CAST | **48 (21.5)** nearly the whole way | The maintainer's GPX held 47.6–48.6 mph for almost all 4.8 km, with one brief bump to ~57–59. The map's two 80-code stretches would make the run 17 s faster than the GPX. **Keep the model's whole-segment 48 cap** | GPX (`TRAIN-TRACKING.md` §1.2), map | **high** |
| CAST → BAYF (last ~3.3 km) | 48 for ~2.35 km, then 34.5 for ~0.95 km | Approach to the BAYF junction. The model has 48 for only 1,200 m | map | low-medium |
| BAYF ↔ HAYW | 68.5 middle, 48 for ~1.1 km into BAYF northbound | HAYW yard/junction | map | medium |
| WARM ↔ MLPT, MLPT ↔ BERY | 68.5 (30.6) for ~8.3–8.7 km and ~3.1–3.8 km | 80-code track, straight | map | **high** |
| SBRN ↔ SFIA, SFIA ↔ MLBR | 34.5 (15.4) on both SFO Wye legs | "both legs 36" on the map, matching the model's 16.1 m/s. OSM tags only the main line here (70 and 50), not the Wye legs | map, OSM | medium |
| SSAN ↔ SBRN, COLM ↔ SSAN | 68.5 in the middle (~2.2–2.4 km and ~1.9 km), 48 for ~0.3–0.8 km at each end, 34.5 in station zones | OSM, true-scale positions in `osm-maxspeed-pairs.txt` | OSM | medium |
| SBRN ↔ MLBR | 68.5 most of the way, 48 for ~0.3 km out of SBRN and ~0.25–0.3 km at the SFO Wye junction. The last ~1.3 km into MLBR is untagged | OSM. Within the tagged part, the model's 16.1 m/s 500 m depart cap at SBRN is stricter than OSM's 36→50 | OSM | medium |
| SFIA → MLBR, SBRN → MLBR (last ~300–360 m) | **16 (7.2)** | Millbrae stub: 27 then 18 into the platform | map | medium |
| SFIA stub platforms | 25 → 16 → 4 | SFO stub approach steps 27 → 18 → 6 | map | medium |
| Yards (HAYW/CONC leads etc.) | 34.5 (36-code) | "Yard speed seems to be 36 mph" | [16] | low |
| Grades (3–4%) | a few mph below code, briefly | Traindragon: "all the 3-4% grades on BART can slow trains down a few mph for a few moments" | [5] | low |

Not found anywhere: a separate EMBR-turnback limit, Berkeley Hills portal/grade limits beyond the codes above, and any WARM↔MLPT↔BERY interlocking limit below 36. OSM has no tags there either.

## Fleet and traction

| item | value | source | confidence |
|---|---|---|---|
| Max accel/decel (spec) | "Maximum Acceleration and Deceleration Rates, in either direction, regardless of consist 3.0 ±0.3 mph/s" | [17] | high (quoted spec) |
| Accel taper | "the acceleration starts to drop off at around 30 mph". Wikipedia: 3.0 mph/s held to 31 mph. Matches `ACCEL_TAPER_KNEE_MPS` | [17], [W1] | high |
| PL1 accel | up to 3.3 mph/s (hearsay, twice) | [17][18] | low |
| Emergency/max braking | BART newsletter: a car "going 80 can slow to zero in about 20 to 25 seconds" (3.2–4.0 mph/s) | [8] | medium (quote relayed in chat) |
| Service braking | No new data. Model 2.0 mph/s stays (from the maintainer's GPX) | — | — |
| PL2 top | 68 mph since ~Jan 2026 (Almaden: "PL2 has been modified to a 68 mph max"). jleeeeee: every code runs 2–3 under | [3][4] | high |
| Speed-code wet-rail issue | Staff told the board that abrupt code downgrades between blocks cause wet-weather skids, to be fixed by CBTC | earlier Discord read | medium |

## OAC (Oakland Airport Connector, Doppelmayr Cable Liner)

| item | value | source | confidence |
|---|---|---|---|
| Top speed | 30 mph (48 km/h) operating. Doppelmayr design max 50 km/h (31 mph, 14 m/s) | [W2][W3][W4] | high |
| Average speed | 24 mph (39 km/h) | [W2] | high |
| Trip time | 8.5 min terminal to terminal (Doppelmayr, Mass Transit). GTFS schedules 540 s for 5,147 m (21.3 mph average) | [W3][W4], GTFS | high |
| Length | 3.2 mi. GTFS shape 5,147 m | [W2], GTFS | high |
| Accel/decel | not found | — | — |
| Mid-line dip / intermediate slowing | not found. Cable-driven at constant line speed | — | — |
| COLS ↔ OAC transfer | GTFS `minTransferTimeSec` 240 s. Speedrun schedule uses 5 min | GTFS, [19] | high |
| Turnaround at OAK | "stay on the train (1 min)" in the speedrun schedule | [19] | medium |

## eBART (Stadler GTW 2/6 DMU)

| item | value | source | confidence |
|---|---|---|---|
| Top speed | **75 mph** (BART 2018 rider guide, Wikipedia, Stadler datasheet 120 km/h). In Discord, "BART tops at 80, ebart 75" got a ✅. A "79mph" claim conflicts and is unsupported | [W5][W6][W7], [20] | high (75) |
| Average speed | BART guide: 60 mph. GTFS PCTR ↔ ANTC: 9,855 m in 420 s = 52.5 mph scheduled average | [W5], GTFS | high |
| Accel/decel | not found for the GTW. The only figure (3.0 mph/s) is the BART mainline one | — | — |
| PITT transfer | Cross-platform timed transfer at the Pittsburg/Bay Point transfer platform. Only the Antioch-signed Yellow train connects ("only every other one. Main runs every 10 minutes, eBART every 20", Oct 2025). Speedrun schedule: 4 min transfer. GTFS models Antioch trips as through trips: PITT dwell 60 s on every trip, and PITT → PCTR scheduled 660 s for 4.9 km because the transfer is folded in | [21], [19], GTFS | high |
| Fleet | 8 GTW units | [W5] | high |

## Dwell and timed transfers (for `BUSY_HUB_STATIONS`)

**Measured physical dwells** (Powell Transfer, stopwatch, 2026-02-20, southbound Richmond line):

| ECDN | ECP | NBRK | DBRK | ASHB |
|---|---|---|---|---|
| 37 s, 31 s | 25 s, 34 s | "not super long" | 20 s | 19 s |

A slow operator two days earlier dwelled "30-40 seconds at most stations" [22]. Together with the maintainer's GPX (COLS 39 s, SANL 33 s, BAYF 36 s), the model's **30 s standard / 36 s hub is right**. No downtown (EMBR–CIVC) measurements were found.

**Scheduled holds in GTFS** (weekday, minute-rounded, so 0 s really means <60 s):

- **MCAR:** southbound Orange (Richmond → Berryessa) holds **180 s all day** (58/60 trips). This is the timed Orange ↔ Red/Yellow transfer: "orange line gets slowed down by the timed transfer" (Almaden) [9]. Northbound Orange (→ Richmond) and Antioch/Richmond Yellow/Red: 60 s. Southbound Yellow and Red: 0.
- **19TH:** 60 s on every trip.
- **BAYF:** 60 s on southbound trips from SF toward Berryessa/Dublin. Northbound: 0.
- **PITT:** 60 s on every Antioch/SFO through trip (eBART transfer).
- **SFO turnback:** "only about a minute thirty" with a second operator meeting the train (Jul 2025) [23].
- `transfers.json` has no `transferType 1` (timed) rows, only minimum-time rows.

So MCAR, 19TH, PITT and southbound BAYF already have scheduled `arrival ≠ departure` holds that `positions.ts` uses directly. The `BUSY_HUB_STATIONS` fallback only matters where GTFS publishes 0.

## OpenStreetMap `maxspeed`

I downloaded all 1,238 BART-gauge (1,676 mm) track ways from the Overpass API. 165 carry `maxspeed`, all in BART's code values (18/27/36/50/70/80 mph), and 136 also carry `railway:preferred_direction`, which gives each track's direction. I matched them onto our GTFS shapes ([`osm-maxspeed-pairs.txt`](osm-maxspeed-pairs.txt), in meters from the first station). Who tagged them and from what:

| area | mapper, date | stated source | independence |
|---|---|---|---|
| South of Balboa Park: BALB, DALY, COLM, SSAN, SBRN, SFIA, MLBR | AmpereBEEP, 2024-11-19 (124 ways) | none stated (iD with Bing imagery) | Independent of DNP_10's map, but the source is unknown |
| West Oakland approaches | AmpereBEEP, 2024-11-19 | none stated | same |
| Oakland Wye | hotseventyfive, 2026-05-16 | BART SCOA Final Report, June 2013 ("interpreting a simplified diagram") | Official BART source; see below |
| Transbay Tube | Vas111, 2026-01-21 | "Wikipedia; www.bart.gov" | Whole tunnel tagged 80 from general knowledge, not block data |

There are no tags on the rest of the system: East Bay, the Market St subway, the C, R, L and S lines, and eBART.

## BART SCOA report (2013), new official source [S1]

*BART Sustainable Communities Operations Analysis, Final Report*, Arup for BART, June 2013:

- **p. 20, Figure 8, "Current BART Operating Speeds at Oakland Wye".** M1 and M2 (WOAK↔LAKE direct): 18, an "imposed speed restriction" cut from the 27 design code. CX track: 36 on the curve, 50 approaching 12th St. M2→C1 curve (WOAK→12th St lower level): imposed 18. C2→M1 curve (12th St→WOAK): imposed 18. Both A↔C curves (LAKE↔12th St): 18 as the normal operating speed. At the stations: WOAK 50, LAKE 36, C1 at 12th St 36. The report says BART fixed the original design problems but kept the 18s as a precaution, and that scheduled run times through the Wye include 10% padding.
- **p. 23.** The L-line 70→50 restriction (I-580 debris), the "fixed gears" list, and 80 mph no longer used.
- **p. 21.** Train-control reliability hotspots at the junctions near MacArthur, San Bruno and Bay Fair, and at Daly City, where train-control generations meet.
- **Its appendices** (A1 Wye running times and speeds, A2 running times at other key locations, A4 the 2012 Systra signal-capacity study) are separate documents and are not online.

## Measured run times from the backend logs

**Method.**

- **Source data.** The backend logs every ETD poll. I used `2026-12-04` (Friday) and `2026-12-05` (Saturday), which is 6,176 feed snapshots and 16,845 "Leaving" intervals. I didn't use 2026-12-06 because of the Tube single-tracking.
- **What "Leaving" means.** Per the maintainer's GPX alignment, "Leaving" turns on ~17–27 s before a train stops and turns off ~3–12 s after it starts.
- **Measurement.** For each pair A→B, I took the time from "Leaving" turning off at A to it turning on at B, for the same destination, in order. Headways are much longer than run times, so the matching is unambiguous.
- **Precision.** BART's feed changes on a ~15 s grid, so single readings are coarse. Medians over n = 70–300 trains are steady.
- **Calibration.** The four GPX-timed pairs give true stop-to-stop time ≈ log interval + 33.5 s (offsets 26, 34, 37, 37). My Python copy of the model's motion rules (no curvature caps) matches the GPX within +10 / +10 / +1 / −6 s, and the map's profiles within 2–6 s on three of the four. So differences under ~15 s are noise.

"obs − exp" below = measured log interval minus (simulated run − 33.5 s). **Positive means trains are slower than the profile predicts.**

| pair | n | log median | best fit | rejected |
|---|---|---|---|---|
| BALB → DALY | 168 | 196 s | none: OSM +53, Traindragon 50 +69, map 80 +93 | all. Trains run slower than every civil profile (slow order) |
| DALY → BALB | 299 | 180 s | none: map +28, OSM +36 | same |
| MCAR → ROCK | 107 | 105 s | map −6 | Traindragon all-36: −38 |
| WOAK → 12TH, Yellow to Antioch (CX) | 75 | ~165 s | CX 36 (+20) | — |
| WOAK → 12TH, Red to Richmond (C1) | 62 | ~240 s | C1 18 (+30) | — |
| 12TH → WOAK | 168 | 209 s | OSM/SCOA C2 18 (0), map (+5) | — |
| WOAK → EMBR | 301 | 346 s | OSM +4, map −11 | — |
| EMBR → WOAK | 301 | 346 s | OSM +17 | map −40 (1.4 km of 36 into WOAK) |
| WOAK → LAKE | 134 | 284 s | map +13 | OSM +57 (18 zone too short) |
| LAKE → WOAK | 134 | 241 s | between map −29 and OSM +26 | — |
| 19TH → MCAR | 246 | 149 s | both profiles +10 (identical sims) | — |
| MCAR → 19TH | 246 | 135 s | map −4 | — |
| ROCK → ORIN | 108 | 255 s | — | map −38 (slow zones too long) |
| ORIN → ROCK | 104 | 285 s | map +1 | — |
| DALY → COLM | 170 | 165 s | OSM +4, map +14 | — |
| COLM → DALY | 167 | 150 s | map 0, OSM −11 | — |

**Caveat.** Each arrival station's "Leaving" can turn on a little earlier or later. Most arrival stations show the usual ~60 s "Leaving" span. MCAR shows ~90 s because of its 60 s scheduled hold, and WOAK ~74 s. So read single ±15 s results loosely and ±30 s results as real.

## Official BART speed table (public records request 20-139, April 2020) [S2]

In 2020 BART answered a public records request about BART kinematics with a spreadsheet, `Dublin-Powell_Stats_20-04.xlsx`, which is public on the portal. Its second sheet is **"Maximum ATO train speeds within area"** by line and milepost. It covers the L line (DUBL→BAYF), the A line (BAYF→Wye) and the M line (Wye→POWL). It is copied into [`bart-max-ato-speeds-2020.csv`](bart-max-ato-speeds-2020.csv). The first sheet gives station mileposts and says "BART trains accelerate/decelerate at 3.0 +/- 0.3 mph/s", an official confirmation of the model's rate.

- **Mileposts:** all lines start at MP 0.00 in the Oakland Wye (BART's answer to request 22-355 [S3]).
- **Station mileposts:**
  - L line: DUBL 23.93, WDUB 22.31, CAST 13.87.
  - A line: BAYF 10.87, SANL 8.32, COLS 5.36, FTVL 3.26, LAKE 0.52.
  - M line: WOAK 1.55, EMBR 7.40, MONT 7.76, POWL 8.20.
- **What the table is:** design / ATC maximum speeds. It does **not** include administrative restrictions. It shows the Wye's A-leg at its 27 design code, not the imposed 18 that trains still run, and it shows the L line at 70/80 where trains run 50.
- **Check against real trains** (table + the model's generic 1150 m / 520 m approach step-down, simulated):

  | pair | sim | real | real − sim |
  |---|---|---|---|
  | FTVL→COLS | 160 | 161 (GPX) | +1 |
  | COLS→SANL | 205 | 215 (GPX) | +10 |
  | SANL→BAYF | 183 | 187 (GPX) | +4 |
  | BAYF→CAST | 228 | 248 (GPX) | +20 |
  | CAST→WDUB | 494 | ~544 (logs) | +50 |
  | WDUB→CAST | 493 | ~572 (logs) | +79 |
  | WOAK→EMBR / EMBR→WOAK | 361 / 363 | ~380 (logs) | +19 / +16 |
  | MONT↔POWL | 60 | ~78 (logs) | +19 |

  The A line matches, so **the model's approach step-down plus the official codes is right there**. The L line runs 20–80 s slower than its codes, which is the 2013 I-580 debris restriction still in force over roughly 4–6 km between BAYF and WDUB (plus BAYF→CAST, per the GPX). The steady +16–19 s on every M-line pair is more likely the SF stations' "Leaving" signal turning on earlier than a track-speed difference.
- **Tube, officially:** from WOAK (MP 1.55), 50 to MP 1.85 (~480 m), 70 to MP 2.67, 80 to MP 7.0, 50 to EMBR (MP 7.40, the last ~640 m), 36 through EMBR (7.41–7.63), then 50 to MONT and POWL. 70+80 cover 88% of WOAK→EMBR. That matches Traindragon's notes (80 from MP 1.7 to 6.86) and is close to OSM. The map's 1.4 km of 50 out of WOAK and 3.3 km of ≤50 into WOAK are wrong.

## Source disagreements: how they resolved

1. **BALB → DALY southbound (map 80 vs Traindragon 50):** OSM (Nov 2024) also says 50, so the civil code is most likely 50 with long 36 zones. But today's trains run well below even that, in both directions (≈230 s south, ≈214 s north). That fits the long-running slow order [11]. **For the app, model what trains do now**, and revisit if BART lifts it. The 80-vs-50 question can't be checked against live trains until then.
2. **MCAR → ROCK (Traindragon all-36 vs map):** this was never a real conflict. BART's mileposts start at the Oakland Wye [S3], so Traindragon's "C-line MP 0–1.6 at 36, 1.6–2.2 at 50" describes the Oakland subway (Wye → 12TH → 19TH → partway to MCAR), not MacArthur→Rockridge. The map fits MCAR→ROCK's measured times (−6 s). **Resolved: map.** His MP 1.6–2.2 at 50 also supports a 50 block between 19TH and MCAR (item 5).
3. **WOAK ↔ 12TH track:** **resolved by line.** Yellow uses CX at 36, and Red uses C1 through the 18 curve; the logs show it on every train. Southbound is C2 at 18 for everyone.
4. **Tube 80 share:** **resolved by BART's own table** [S2]: 50 for only ~480 m west of WOAK, 70 to MP 2.67, 80 to MP 7.0, and 50 for the last ~640 m into EMBR. Traindragon's numbers were right. The 80-vs-70 split is moot under PL2 anyway.
5. **19TH → MCAR all-36:** it doesn't matter for timing. Both versions simulate to 173 s, and the measured time agrees within 10 s.

## What this suggests for the model (not applied)

1. **Oakland Wye:**
   - WOAK↔LAKE: cap at **7.2 m/s** for ~1.0–1.3 km.
   - 12TH↔LAKE: cap at **7.2 m/s** on the curve.
   - 12TH→WOAK: **7.2 m/s** for ~0.9 km.
   - WOAK→12TH depends on the line: Yellow 15.4 m/s on CX, Red 7.2 m/s on C1. That needs a per-line zone, because `getZoneCap` keys only on station pairs today.
   - The existing curvature note in `TRAIN-TRACKING.md` (WOAK↔LAKE radius 132–154 m gives a 25.7–27.8 mph cap) is looser than the 18 code. The 18 is an imposed restriction, not geometry.
   - **BALB↔DALY:** add a current-conditions cap. 15.4 m/s with ~1.2 km at 11.2 (southbound), or ~0.5 km (northbound), matches today's trains. Mark it in a comment as tied to the slow order.
2. **Subway segment caps at 21.5 m/s:** EMBR↔…↔24TH, GLEN↔BALB, ASHB↔DBRK↔NBRK, MCAR↔ASHB; 12TH↔19TH ≤ 15.4.
3. **CAST ↔ WDUB:** trains run 50–80 s slower than the official 70/80 codes, so roughly 4–6 km of the I-580 stretch is still held to 50. Start with a 21.5 m/s cap for ~2,900 m into WDUB (CAST→WDUB) and ~3,300 m out of WDUB (WDUB→CAST). Lengthen the caps until they match the logged times, ideally with the maintainer's GPX of this stretch.
4. **27-code approaches (11.2 m/s, ~250–425 m):** into MCAR from ASHB/ROCK, into 19TH from MCAR, into PITT from NCON, into DUBL, into DALY from COLM. **18-code (7.2 m/s, ~300 m)** into MLBR.
5. **Tube, Berkeley Hills Tunnel, WARM↔MLPT↔BERY:** keep PL2 68.5. No civil limit below it was found. **Keep BAYF→CAST's whole-segment 48** (GPX beats the map there).
6. **Use the log method on all 96 pairs.** Before changing constants, run the real `positions.ts`/`kinematics.ts` (with curvature caps) against the same log medians for every pair. Then fix only the pairs that are off by more than ~20 s. The measurement scripts are in [`scripts/`](scripts/). The Python simulator used for the hypothesis tests above was a rough stand-in (±15 s, no curvature caps) and was not kept.

   ```
   python -I docs/research/scripts/etd_events.py events.json apps/backend/logs/<day>-etd.ndjson [...]
   python -I docs/research/scripts/pair_runs.py events.json
   ```

   `pair_runs.py` prints the median "Leaving"-off → "Leaving"-on interval per pair. True stop-to-stop time ≈ that + 33.5 s (calibrated on the GPX pairs).
7. **eBART:** cruise 33.5 m/s (75 mph) on PCTR ↔ ANTC if it is ever modeled separately. **OAC:** constant ~13.4 m/s (30 mph) cable speed, 540 s scheduled.

## Other places to look

Checked this round:

- OSM: done.
- BART's SCOA report: done.
- BART's Hatch "operational simulation" documents (6M6137 A10, A17): only one- or two-page work orders, no speed data.
- Web search for a current Daly City–Balboa slow-zone notice: nothing official. It found 2026 news about weekend 24th St–Daly City shutdowns for the new train-control (CBTC) work.

Not yet tried, most useful first:

1. **The maintainer's own GPX rides.** The 2026-12-06 DUBL→CIVC→DBRK→DUBL ride covers CAST↔WDUB's 48 zone, the Market St and Berkeley subways, and the Wye. The planned 2026-12-12 MLBR↔SBRN passes cover the SFO Wye. GPX is second-by-second truth and beats everything here.
2. **More log days.** A full weekday plus the method above, run on all 96 pairs, would show every place the model's run times are off. That is more useful than chasing codes one pair at a time.
3. **A public records request to BART.** File it at https://bart.nextrequest.com (the District Secretary's portal). It's free for electronic copies, BART must reply within 10 days (extendable by 14), and requests and released documents are usually published on the portal.
   - **Precedent:** request 20-139 got the official speed table above, so asking for "the same table for the rest of the system" names an existing record type. That matters, because BART closes vague requests (it did with 20-38 and 23-8).
   - **Filed:** request **26-670** (ours, filed 2026-12-06, first reply due about 2026-12-16) asks for the 20-139 table for the whole system, all station mileposts, and the list of standing speed restrictions.
   - **Pending:** request **26-481** (filed 2026-09-29 by someone else, due 2026-12-18) asks for system-wide civil and operational speed profiles. Watch it first; anything BART releases there will likely be published.
   - **Likely withheld:** ATC/CLLD drawings and train-control logs (20-368 was refused as exempt). Don't ask for those.
   - **Also on the portal:** 25-65 (Bay Fair–San Leandro restricted speeds), 25-298 (Tube slow running), 24-447 (the wet-weather "rain file" with speed changes by location), and 25-66 / 24-472 (Fleet of the Future speed commands). Their answers went only to the requesters.
4. **Cab-ride videos on YouTube** for specific segments (DNP_10's source). Slow to do; best kept for one-off checks like ROCK→ORIN eastbound.
5. **r/BART.** All three tools refuse Reddit. A thread the maintainer reads and pastes in can be checked the same way.

## Sources

Discord (server 1037174936046944297):

- [1] PL1 description (jadepenguin, quoted; reads like an AI summary): https://discord.com/channels/1037174936046944297/1037176654759473263/1478577260322754781
- [2] PL2 code table (Great Western Panda): https://discord.com/channels/1037174936046944297/1037176654759473263/1464814828068671538
- [3] PL2 68 mph (Almaden Nationalist): https://discord.com/channels/1037174936046944297/1037176654759473263/1464320592491708438
- [4] 2 mph under every code (jleeeeee): https://discord.com/channels/1037174936046944297/1037176654759473263/1464448150298296551
- [5] 2 mph under even in PL1, grades (DNP_10, Traindragon): https://discord.com/channels/1037174936046944297/1037176654759473263/1574680133460172857
- [6] Tube and Berkeley Hills Tunnel capable of 80, run 70 (Noor): https://discord.com/channels/1037174936046944297/1037176654759473263/1263978327220162590
- [7] "track speed is 80", 70 normally (Daniel): https://discord.com/channels/1037174936046944297/1037176654759473263/1319492053461106780
- [8] 70 in service, 80 no longer used for delays; BART newsletter braking quote: https://discord.com/channels/1037174936046944297/1037176654759473263/1399590515451629749
- [9] Portal → Wye ~45 mph, 70 vs 80 through the TBT, MCAR timed transfer: https://discord.com/channels/1037174936046944297/1037176654759473263/1426681104299069470
- [10] Traindragon's cab-observed C/M-line milepost speed codes: https://discord.com/channels/1037174936046944297/1037176654759473263/1578139005860581566
- [11] Daly City–Balboa slow zone (temporary): https://discord.com/channels/1037174936046944297/1037176654759473263/1348553435863056385
- [12] Oakland Wye: "CX = 36mph, others = 18mph": https://discord.com/channels/1037174936046944297/1037176654759473263/1558722306753175574
- [13] CX 36 correction; WOAK/MCAR at 50 (Traindragon on DNP_10's WIP map): https://discord.com/channels/1037174936046944297/1242297493174353950/1559771169001971844
- [14] 48 mph before WDUB: https://discord.com/channels/1037174936046944297/1037176654759473263/1445104119692918997
- [15] 48 mph restriction near Dublin Hills: https://discord.com/channels/1037174936046944297/1037176654759473263/1406774279865106482
- [16] Yard speed 36: https://discord.com/channels/1037174936046944297/1037176654759473263/1389253295482077275
- [17] 3.0 ±0.3 mph/s spec; taper at ~30 mph: https://discord.com/channels/1037174936046944297/1037176654759473263/1414835650921893941
- [18] 3 mph/s, optional 3.3 at PL1: https://discord.com/channels/1037174936046944297/1037176654759473263/1542211014400024658
- [19] 2026 speedrun schedule (OAC, eBART, transfer times), Community BART Speedrun channel, message 1546250406202441849
- [20] "BART tops at 80, ebart 75": https://discord.com/channels/1037174936046944297/1037176654759473263/1571522608749478042
- [21] eBART timed transfer, every other train: https://discord.com/channels/1037174936046944297/1037176654759473263/1429936459716100148
- [22] Measured dwells (Powell Transfer): https://discord.com/channels/1037174936046944297/1292014750670127105/1474544107358654545
- [23] SFO turnback ~1:30: https://discord.com/channels/1037174936046944297/1037176654759473263/1391882328976130130
- DNP_10 final speed-code track map (PDF, "based on ride videos"): https://discord.com/channels/1037174936046944297/1242297493174353950/1573884191052009512

Web:

- [W1] https://en.wikipedia.org/wiki/Bay_Area_Rapid_Transit_rolling_stock
- [W2] https://en.wikipedia.org/wiki/Oakland_Airport_Connector
- [W3] https://www.masstransitmag.com/rail/media-gallery/12123429/oac
- [W4] https://newsroom.doppelmayr.com/fi/doppelmayr/press/new-mobility-for-san-francisco-bay-area-press
- [W5] https://www.bart.gov/index.php/news/articles/2018/news20180525
- [W6] https://en.wikipedia.org/wiki/EBART
- [W7] https://www.scribd.com/document/597513733/gebart0615e-us (Stadler GTW datasheet)
- [S2] BART public records request 20-139 (2020), released `Dublin-Powell_Stats_20-04.xlsx`: https://bart.nextrequest.com/requests/20-139
- [S3] BART public records request 22-355 (2022), "All lines begin at mile post 0.00 in the Oakland wye": https://bart.nextrequest.com/requests/22-355
- [S4] Pending request 26-481, system-wide speed profiles: https://bart.nextrequest.com/requests/26-481
- [S5] Our request 26-670 (2026-12-06), whole-system max ATO speed table, station mileposts, standing restrictions: https://bart.nextrequest.com/requests/26-670
- BART work plans 6M8119 B.14 (2018) and 6M8148 B.08 (2020): civil speed through mainline No. 10 turnouts reduced from 27 to 18 mph at specified interlockings; profiles come from BART's "Profile Generator Program" and are recorded on Control Limit Line Diagrams (CLLDs)
- [S1] BART SCOA Final Report, June 2013 (Arup): https://www.bart.gov/sites/default/files/docs/BART%20SCOA%20Final%20Report%20June%202013.pdf (pp. 20–23)
- OpenStreetMap via Overpass API (`way["railway"]["gauge"="1676"]`), pulled 2026-12-06; changesets 159345664, 159344823 (AmpereBEEP), 182761471 (hotseventyfive), 177532758 (Vas111). © OpenStreetMap contributors, ODbL
- Backend ETD logs `2026-12-04-etd.ndjson`, `2026-12-05-etd.ndjson` (local, not committed)
