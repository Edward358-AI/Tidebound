# @tidebound/bart-data

Static BART system data, generated from BART's GTFS feed and checked in. Because the data is
in the repo, consumers and tests are deterministic and work offline. The data model is
defined by the Zod schemas in [`src/schemas.ts`](src/schemas.ts); everything below is a
summary of them.

```ts
import {
  stations,
  lines,
  timetable,
  fares,
  shapes,
  transfers,
  meta,
  segmentProfiles,
} from "@tidebound/bart-data";
```

## Refreshing

```bash
pnpm refresh-data                                                                                     # download from bart.gov
pnpm --filter @tidebound/bart-data refresh -- --from-file feed.zip                                     # use a local zip
pnpm --filter @tidebound/bart-data check-schedule                                                      # is BART's file newer?
pnpm --filter @tidebound/bart-data calibrate-profiles                                                  # Pass A: calibrate from local NDJSON logs
pnpm --filter @tidebound/bart-data calibrate-profiles -- --traces path/to/traces --align-logs          # Pass B: merge .gpx/.json traces + lag summary
```

A daily GitHub job (`.github/workflows/refresh-schedule.yml`, T-28) runs `check-schedule`.
It makes one request without downloading anything, and compares the file BART's permalink
points to with `meta.sourceFile` (`src/pipeline/schedule-status.ts`). When an active-period feed
differs, it runs `pnpm refresh-data` and `pnpm check` and lands the result on `main`; if BART
posts a future-dated feed early while the checked-in schedule is still valid, it waits until that
start date without failing expiry checks. It fails instead if the link stops pointing at a
`google_transit_*.zip`, or if `meta.calendarEndDate` is within 7 days and BART has posted nothing
newer.

The pipeline (`src/pipeline/`) parses the zip strictly (`csv.ts`, `gtfs.ts`), transforms it
(`transform.ts`), validates every output against the schemas, and only then writes
`generated/`. If anything is inconsistent (a stop on an unknown platform, times going
backwards, a fare with no price), it throws and writes nothing. After refreshing, run
`pnpm check`. `src/generated.test.ts` checks invariants over the real data.

Refresh whenever BART publishes a new feed. BART's permalink redirects to a dated file such as
`google_transit_20260810-20270108_v04.zip`: the schedule period, then the revision. That name,
recorded as `meta.sourceFile`, is what tells feeds apart; `meta.feedVersion` stays `72` across
revisions. When refreshing from a local zip, keep BART's file name, since `--from-file` records
it. Also watch `meta.calendarEndDate`: the timetable stops having service after that date. The
checked-in dataset is `google_transit_20260810-20270108_v04.zip` (service `20260810`–`20270110`,
50 stations, 6,644 trips).

## Files

| File                    | Contents                                                                                                                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stations.json`         | 50 stations: `id` (4-letter abbr), name, coordinates, `platforms[]` (`stopId`, rider-facing `code`, coordinates), `entrances[]` (`[lat, lng]`), `lines[]` served, `isTransfer`, `geofenceRadiusM`                                                                                         |
| `lines.json`            | One entry per line (`yellow`, `orange`, …, `grey`, plus bus bridges): `color`/`textColor` from GTFS `route_color`, `kind` (`rail`/`bus`), `realtime`, and the directional GTFS `routes[]` that make up the line                                                                           |
| `timetable.json`        | **Minified.** `platforms[]` is a lookup table of platform `stopId`s. `services` maps service id → day flags (Mon..Sun), date range, `added`/`removed` exception dates. `trips[]` holds `id`, `routeId`, `serviceId`, `directionId`, `headsign`, `shapeId`, and `stopTimes[]`              |
| `fares.json`            | `categories[]` (`clipper` base, `youth`, `senior`, `start`). `fares` maps fareId → { category → **cents** }. `od[origin][destination]` → fareId; it covers all 50×50 pairs                                                                                                                |
| `shapes.json`           | **Minified.** shapeId → ordered `[lat, lng, distTraveled]` points along the track                                                                                                                                                                                                         |
| `transfers.json`        | Platform-level GTFS transfer rules (`fromStopId`, `toStopId`, type, min time, route pair)                                                                                                                                                                                                 |
| `meta.json`             | Format version, feed version, publisher, feed and calendar date windows, fetch time, source URL, BART's file name (`sourceFile`), zip SHA-256, counts                                                                                                                                     |
| `segment-profiles.json` | **Minified (<25 KB).** Directed rail segment calibration (`<FROM>-><TO>`): `medianRunSec`, `scheduledRunSec`, optional `originDwellSec`, 21-sample `curve`, `samples`, and `source` (`physics` / `log-calibrated` / `gps-calibrated`) generated by Pass A + Pass B (`calibrate-profiles`) |

### Stop-time tuples

`trip.stopTimes` entries are `[platformIndex, arrivalSec, departureSec]`:

- `platformIndex` points into `timetable.platforms`. Map that `stopId` to its station through
  `stations[].platforms`.
- Times are **seconds since midnight of the service day** and can exceed 86,400 for trips that
  run past midnight (for example, `25:00:00` = 90,000).
- Stop times are sorted by stop sequence and never go backwards.

A trip runs on a date if its service's day flag for that weekday is set, the date falls
within `startDate..endDate`, and the date isn't in `removed`, or if the date is in `added`.

### Feed quirks worth knowing

- `feed_info`'s published end date can be stale. The service calendars are authoritative,
  which is why `meta` records both.
- Platform-level stops are named like `A10-1` (station code + track). The parent station is
  the 4-letter abbreviation, which is also the fare zone id.
- The Grey line (OAK airport connector) has `realtime: false`, and bus-bridge routes appear
  in the feed when BART schedules them.
