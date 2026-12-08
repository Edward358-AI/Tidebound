# Tidebound design spec (web, Phase 2)

**Status:** settled 2026-12-02; **updated 2026-12-03** for the `/` quick-look dashboard, footer slogan, and transit typography (implemented on branch `neon`, pending maintainer review). The maintainer answered the original open questions (§16).
Change it by updating this file and logging the change in PLAN §12. **Scope:** `packages/bart-ui` (tokens, copy, assets) and `apps/web`.
[`PLAN.md`](PLAN.md) §8 owns scope; this file owns how it looks, moves, and reads. If the two
disagree on a visual detail, this file wins. Update both in the same commit.

There is no Figma file. Design happens in code: build the tokens, then the components, then the
pages. Review happens on Playwright screenshots at 390px and 1440px (§13).

---

## 1. The idea

Tidebound should look like the BART map tote: a black field, thin colored route lines, and small
white labels. **The route line is the only ornament.** It draws the network on the home page,
runs down the side of every itinerary, marks every departure row, and in Train Sync it shows two
riders' lines merging into one train.

Color is information. The six line colors mean their lines. Two signal colors mean "plan
changed" and "plan broken". Everything else is grayscale: true black by default, or white in
the light theme.

**What we promise riders** (the maintainer's wording; use it on the home page, §11.1):
live arrival math, individual train tracking, delay-proof stop alarms, and multi-station
train syncing.

| Promise                     | Where it lives                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Live arrival math           | Countdowns on departure boards (§10.6) and live times in trips (§10.7)                                            |
| Individual train tracking   | Follow train on the map (§11.5)                                                                                   |
| Delay-proof stop alarms     | Stop alarm (§10.13). On the web it works while the tab is open; the background version comes with the mobile app. |
| Multi-station train syncing | Train Sync (§10.8, §11.2)                                                                                         |

Motion has two jobs. On the home dashboard, one opening sequence draws the network graphic. Everywhere else,
motion shows what just changed in the live data.

## 2. What we take from each reference

| Reference         | Take                                                                                                                                                                                                                                                                                                                                                          | Leave                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **vercel.com**    | True-black ground with `#EDEDED` text and almost no color. Crisp 1px structural borders. Pill buttons: filled primary, outlined secondary, never more than two together. A quiet text nav. A hairline-ruled strip at the top of `/`.                                                                                                                          | The SaaS marketing hero, ambient hero glows, and customer-logo strip (ours shows live line status instead). |
| **tailscale.com** | Real product UI as the showpiece instead of illustrations. Status written as dot plus word in a table ("● Online"). In a row of options, only the active one gets a solid fill. Large rounded containers that pair copy with a working piece of UI. A thin utility strip above the header for timely notices. Shape-coded markers (triangle, circle, square). | The warm-grey background, the centered hero, monospace uppercase text, colored per-tab icons.               |
| **x.company**     | Lots of empty black. UI elements arrive with a long, soft ease-out and small travel.                                                                                                                                                                                                                                                                          | The uppercase nav and the asymmetric photo-tile collage. We have no photography; our "tiles" are live data. |

## 3. Logo (locked 2026-12-02)

The mark is a train front drawn in line strokes: a rounded-square body and two rails with a
crossbar in blue, and a rounded windshield with two filled headlights in yellow.

**Master files** (the maintainer's vector sources, kept as-is in `docs/design/`):

- [`tidebound-mark.svg`](design/tidebound-mark.svg): the mark on a transparent background.
- [`tidebound-app-icon.svg`](design/tidebound-app-icon.svg): the mark on a full-bleed `#090B0E`
  square.

| Token            | Hex       | Source                                                      |
| ---------------- | --------- | ----------------------------------------------------------- |
| `--brand-ground` | `#090B0E` | logo background                                             |
| `--brand-blue`   | `#0099CC` | body and rails (the same hex as the Blue line)              |
| `--brand-yellow` | `#FFFF33` | windshield and headlights (the same hex as the Yellow line) |

**Deliverables** (`packages/bart-ui/assets/`, built from the masters when `bart-ui` is
scaffolded):

- `mark.svg`: the transparent master, run through SVGO, with the viewBox trimmed to the
  artwork (the masters carry about 14% padding on each side).
- `mark-mono.svg`: the same paths with every stroke and fill set to `currentColor`.
- `app-icon.svg`: the app-icon master with corners rounded at 22% of its width. Export the
  favicon (32), Apple touch icon (180), and PWA icon (512) from it.
- Wordmark: the text "tidebound", always lowercase, Manrope 600, tracking −0.03em. The header
  lockup is the mark at 24px, an 8px gap, then the wordmark at 20px.

**Rules**

- Brand blue and yellow appear **only inside the mark**. They are the exact Blue and Yellow
  line colors, so using them anywhere else in the UI would read as those lines.
- **Light theme:** the yellow nearly disappears on white (1.07:1). On light grounds, use
  `app-icon` (the mark on its dark tile) wherever the mark appears in color, or `mark-mono` in
  `--text-1` at small sizes.
- Clear space is at least 25% of the mark's width on every side. The minimum size is 16px; below
  24px use `app-icon` or `mark-mono`.
- Don't recolor the mark into line colors, enclose it in a circle (that reads as BART's
  roundel), add effects, rotate it, or set it next to BART's name in a way that suggests
  endorsement.

## 4. Color

There are two themes. **Dark is the default for everyone.** Light is a choice the rider makes
(§4 "Themes"). Both themes use the same token names. Define them in `bart-ui/tokens.css` as
`:root, [data-theme="dark"] { … }` and `[data-theme="light"] { … }`, and mirror them in
`bart-ui/tokens.ts` for MapLibre and SVG code. Contrast ratios are against that theme's `--bg`.

### Dark theme (default): ground, surfaces, borders, text

| Token              | Hex              | Use                                                                                          | Contrast                 |
| ------------------ | ---------------- | -------------------------------------------------------------------------------------------- | ------------------------ |
| `--bg`             | `#000000`        | Page background, header, bottom nav                                                          | —                        |
| `--surface-1`      | `#090B0E`        | Cards, panels, advisory bar, inputs (the logo's ground)                                      | —                        |
| `--surface-2`      | `#111318`        | Modals, popovers, menus, toasts, selected row                                                | —                        |
| `--surface-3`      | `#1A1D23`        | Hover and pressed state of rows and quiet buttons                                            | —                        |
| `--border`         | `#1F232A`        | Hairlines between rows, card edges                                                           | decorative               |
| `--border-strong`  | `#2E333B`        | Section containers, modal edge, secondary button                                             | decorative               |
| `--border-control` | `#5C616B`        | Input and checkbox boundaries                                                                | 3.4:1 (3.2 on surface-1) |
| `--text-1`         | `#EDEDED`        | Primary text, OK status                                                                      | 17.9:1                   |
| `--text-2`         | `#A0A4AC`        | Body copy on marketing sections, metadata, inactive nav                                      | 8.4:1                    |
| `--text-3`         | `#7A7F88`        | Tertiary text. Only on `--bg`, `surface-1`, or `surface-2`; it fails on `surface-3` (4.2:1). | 5.2:1                    |
| `--inverse-bg`     | `#EDEDED`        | Primary button, active tab or segment                                                        | —                        |
| `--inverse-text`   | `#000000`        | Text on `--inverse-bg`                                                                       | 17.9:1                   |
| `--line-casing`    | `none`           | No outline on line strokes; every line color reads on black                                  | —                        |
| `--scrim`          | `#000000` at 72% | Behind modals                                                                                | —                        |

### Light theme

The light theme is the same design printed on white paper: same layout, same motif, same
motion. Only the token values change.

| Token              | Hex              | Use                                                                    | Contrast                 |
| ------------------ | ---------------- | ---------------------------------------------------------------------- | ------------------------ |
| `--bg`             | `#FFFFFF`        | Page background, header, bottom nav                                    | —                        |
| `--surface-1`      | `#F6F6F7`        | Cards, panels, advisory bar, inputs                                    | —                        |
| `--surface-2`      | `#FFFFFF`        | Modals, popovers, menus, toasts (always with a `--border-strong` edge) | —                        |
| `--surface-3`      | `#ECEDEF`        | Hover and pressed state                                                | —                        |
| `--border`         | `#E6E7EA`        | Hairlines                                                              | decorative               |
| `--border-strong`  | `#D2D4D8`        | Containers, modal edge, secondary button                               | decorative               |
| `--border-control` | `#8A8F98`        | Input and checkbox boundaries                                          | 3.3:1 (3.0 on surface-1) |
| `--text-1`         | `#111214`        | Primary text, OK status                                                | 18.7:1                   |
| `--text-2`         | `#50545C`        | Secondary text                                                         | 7.6:1                    |
| `--text-3`         | `#686D76`        | Tertiary text. Same rule as dark: never on `surface-3` (4.4:1).        | 5.2:1                    |
| `--inverse-bg`     | `#111214`        | Primary button, active tab or segment                                  | —                        |
| `--inverse-text`   | `#FFFFFF`        | Text on `--inverse-bg`                                                 | 18.7:1                   |
| `--line-casing`    | `none`           | No gray outline; light-mode line fills meet ≥ 3:1 directly on `--bg`   | —                        |
| `--scrim`          | `#000000` at 40% | Behind modals                                                          | —                        |

**Why bright, colorblind-safe line colors instead of gray casing:** on white, raw dark-mode
pastels fail contrast (`#FFFF33` 1.07:1, `#B0BEC7` 1.9:1, `#FF9933` 2.1:1), neutral `#808080`
casing muddies saturated lines, and dull yellow-ochre collides with medium green under red-green
colorblindness. Using cheerful high-chroma light colors (`LIGHT_LINE_COLORS`: Yellow `#CCA000`,
Orange `#F06A00`, Red `#EC1C24`, Green `#009E6B`, Blue `#0092D1`, Grey `#7A8C9E`, paired in dark
mode with `#FF8019` Orange and `#00E58A` Green) keeps light mode bright without gray borders while
separating Yellow, Orange, Green, and Red across both luminance and the Blue-Yellow axis.

### Signals (sync states and other "look here" moments)

These are deliberately hues that no BART line uses, so a broken sync is never mistaken for the
Red Line. Every signal also has a **shape** and a **word**, so it never relies on color alone.

| Token                  | Dark              | Light             | Shape           | Meaning                                                                   |
| ---------------------- | ----------------- | ----------------- | --------------- | ------------------------------------------------------------------------- |
| (none, use `--text-1`) | `#EDEDED`         | `#111214`         | ● filled circle | Fine: in sync, live                                                       |
| (none, use `--text-2`) | `#A0A4AC`         | `#50545C`         | ○ ring          | Waiting, or data stale                                                    |
| `--signal-attention`   | `#B4A1FF` (9.5:1) | `#6E56CF` (5.4:1) | ▲ triangle      | Something changed: `ADJUSTED`, a tight transfer, an advisory on your line |
| `--signal-critical`    | `#FF6BB5` (8.0:1) | `#C2185B` (5.9:1) | ■ square        | Doesn't work anymore: `BROKEN`, train canceled, offline                   |

"Fine" gets no color on purpose. Color only appears when there's something to notice.

### Lines

Read `line.color` from `@tidebound/bart-data` at runtime and map it through
`getLineColor` / `getLineCssColor` in `@tidebound/bart-ui` (`DARK_LINE_COLORS` on dark,
`LIGHT_LINE_COLORS` on light): Yellow `#FFFF33` (light `#CCA000`), Orange `#FF8019` (light
`#F06A00`), Red `#FF0000` (light `#EC1C24`), Green `#00E58A` (light `#009E6B`), Blue `#0099CC`
(light `#0092D1`), Grey `#B0BEC7` (light `#7A8C9E`). Every line stays distinct across normal and
red-green colorblind vision without gray casing strokes.

1. **Line colors only identify lines.** Never use them for buttons, links, focus rings, status,
   or emphasis.
2. **Never put text on a line-color fill.** BART's own `textColor` pairs fail WCAG AA (white on
   Blue is 3.3:1, on Green 3.7:1, on Red 4.0:1). Lines appear as strokes, bars, and dots next
   to `--text-1` text (§7).
3. **Bus bridges** (`kind: "bus"`, whose `color` is `#000000` and would be invisible) render as
   a dashed `--text-2` stroke labeled "Bus bridge".

### Global rules

- No gradients, glows, drop shadows, blur, or translucency. Only exception: the modal `--scrim`.
  (The flat `#000000` / `#FFFFFF` canvas with crisp 1px `--border` structural edges applies everywhere,
  including `/`.)

### Themes

- **Setting:** `/settings` offers Dark / Light / System (`prefers-color-scheme`), while the header quick-toggle (§10.1) flips between Dark and Light with a 500ms crossfade. The default is Dark.
- **Storage:** the choice lives in `localStorage` (`tidebound.theme`), like every other
  preference.
- **No flash:** a tiny inline script in `<head>` reads the setting and sets `data-theme` on
  `<html>` before first paint (resolving `"system"` through `prefers-color-scheme`).
- **Per theme:** set `color-scheme` (`dark` or `light`) and update
  `<meta name="theme-color">` to the theme's `--bg`.
- **Map and SVG** code read colors from `tokens.ts` for the active theme and redraw when it
  changes.

## 5. Type

**Manrope (`--font-sans`) + JetBrains Mono (`--font-mono`)**, both via `next/font/google` (self-hosted
at build, Latin subset: Manrope weights 400–600, JetBrains Mono weights 500–600). Manrope handles
all prose, headings, station names, and UI labels; JetBrains Mono with tabular figures
(`font-variant-numeric: tabular-nums`) handles numeric transit readouts — departure countdowns,
clock times, platform numbers, headways, fares, and Train Sync share codes — so boards align like
station signage. Check that `tnum` actually renders: `"1111"` and `"8888"` must be the same width.

The scale steps follow the classic typographic scale (12, 14, 16, 18, 24, 30, 36, 48).

| Token        | Size / line height   | Font / Weight | Tracking | Use                                                              |
| ------------ | -------------------- | ------------- | -------- | ---------------------------------------------------------------- |
| `title`      | 36/40 (mobile 30/34) | Sans 500      | −0.03em  | Page titles, station names, section heads                        |
| `heading`    | 24/30                | Sans 600      | −0.02em  | Itinerary time ranges, sync headline, dashboard card titles      |
| `subheading` | 18/26                | Sans 600      | −0.01em  | Panel titles, station board headings, platform headings          |
| `body`       | 16/24                | Sans 400      | 0        | Default; destination names and line labels use 500–600           |
| `small`      | 14/20                | Sans 400      | 0        | Metadata, nav, buttons (500–600)                                 |
| `micro`      | 12/16                | Sans 600      | +0.01em  | Map labels, legal text, bottom-nav labels, compact board headers |
| `numeric-xl` | 48/48                | Mono 500      | −0.02em  | Share code, sync countdown                                       |
| `numeric-l`  | 24/24                | Mono 600      | −0.01em  | Departure countdowns, compact board readouts                     |

- Station, line, and board labels stay crisp at 500–600 weight (nothing goes above 600) rather than
  thin SaaS display type.
- **Sentence case everywhere:** nav, buttons, labels, headings. No all-caps labels, no tracked-out
  eyebrows above headings, and never use monospace for decorative prose or uppercase banners —
  reserve `--font-mono` for numeric transit data (`tnum`, countdowns, clock times, platforms,
  headways, fares, sync codes).
- Keep body text to 68ch or less. Marketing text columns are 32rem.
- Show a number at numeric size with its unit in `small` `--text-2`, as in "**4** min".
- Clock times go through `bart-math`'s `formatServiceTime`, so post-midnight trips (`timeSec ≥
86400`) render correctly.
- Separate metadata with layout (columns, line breaks) or commas. Never use "A · B · C" strings.

## 6. Space, layout, shape

- **Spacing** (4px base): 4, 8, 12, 16, 24, 32, 48, 64, 96, 128 (`--space-1` … `--space-10`).
- **Grid:** 12 columns with 24px gutters and a max content width of 1200px. Side padding is 20px
  under 640px, 32px under 1024px, and 48px above.
- **Breakpoints:** `sm` 640, `md` 768, `lg` 1024, `xl` 1280. Below `md` is the mobile layout,
  with a bottom nav.
- **Alignment:** left-aligned throughout, including empty states. Numbers right-align in their
  column. Only the desktop modal is centered.
- **Radii** follow a hierarchy instead of one size everywhere. The 6px base from PLAN §8 stays.

  | Radius    | Use                                                                  |
  | --------- | -------------------------------------------------------------------- |
  | 6px       | Inputs, chips, line bars, row hover fill, icon buttons, map controls |
  | 12px      | Cards: itinerary, alert, sync banner, toast                          |
  | 20px      | Large containers: home feature panel, map side panel, modal          |
  | full pill | Buttons, freshness pill, segmented-control track                     |

- **Lists are rows, not cards.** Rows are separated by `--border` hairlines. A card means "one
  thing you can act on": an itinerary, an alert, a sync. Never build grids of identical cards.
- **Elevation** comes from stepping up surfaces, never from shadows.
- **Stacking order:** header and bottom nav 40, popover 50, modal 60, toast 70.

## 7. The line motif

This is where all the boldness goes. Use the motif only in the places listed here.

| Element      | Spec                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Route stroke | 3px in UI and 2px on the map at low zoom. Line color, round caps, octilinear joins (0°, 45°, 90°) in diagrams.                                                                                                                                                                                                                                                                              |
| Shared track | Side-by-side strokes with 1px gaps, the way the tote draws them.                                                                                                                                                                                                                                                                                                                            |
| Station dot  | 8px ring, 2px `--text-1` stroke, filled with `--bg`. Transfer stations get a 12px ring. An itinerary's origin and destination are filled `--text-1` dots.                                                                                                                                                                                                                                   |
| Train        | A notched arrow about 16px long in the line color, rotated to the train's bearing so it points the way the train is heading, with a 1.6px `--bg` ring so it separates from the stroke. The notch keeps it from reading as the ▲ attention signal. The shape lives in `apps/web/src/lib/train-arrow.ts`. (Was an 8px dot until 2026-12-02; the maintainer found dots didn't read as trains.) |
| Line tag     | A 16×3px rounded bar in the line color followed by the line name in `--text-1` ("▬ Yellow"). Compact form: the bar only, with `aria-label="Yellow line"`. Edge form: a 3px vertical bar along a row's left edge.                                                                                                                                                                            |
| List marker  | A 6px `--text-3` ring (a station dot). Ordered lists use numbers, and only when the items really are steps.                                                                                                                                                                                                                                                                                 |

Train arrows use a single `1.6px` `--bg` border on both themes (and both the home graphic and the
live map) so arrows cleanly separate from same-colored track beneath without heavy outer rings.

**Used in:** the home network card, the line-status strip, itinerary timelines, the sync merge
diagram, departure rows, the map, and the station page header.

## 8. Motion

Motion takes x.company's feel (long, soft settle, small travel, staggered arrivals) and
concentrates it in one opening moment. Everything else is motion that answers a change.

### Tokens

```css
--ease-out: cubic-bezier(0.16, 1, 0.3, 1); /* long, soft settle */
--ease-in-out: cubic-bezier(0.65, 0, 0.35, 1);
--dur-1: 120ms; /* hover, press */
--dur-2: 240ms; /* state changes, small enter/exit */
--dur-3: 600ms; /* reveals */
--dur-draw: 1200ms; /* one line of the network drawing itself */
--stagger: 60ms; /* cap at 8 items; later items arrive with the 8th */
```

Travel distance is 12px for reveals and 8px for list items, never more than 16px. There are no
scale-ins except the modal (0.98 to 1), and no bounce, spring overshoot, parallax, skeleton
shimmer, or infinite loops (that includes pulsing "live" dots).

### A. Home opening sequence (once per browser session, flag in `sessionStorage`)

Dashboard controls, boards, and the line-status strip render immediately on load with no hero
delay. Only the network graphic runs an opening draw once per session:

| t       | What happens                                                                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0ms     | Each line's route draws along its path (`stroke-dashoffset`, `--dur-draw`), lines staggered by 120ms. Station dots fade in as their stroke reaches them. |
| ~1300ms | Trains fade in at their live positions (`--dur-2`)                                                                                                       |
| after   | Stillness. Trains glide as data arrives (see C).                                                                                                         |

### B. Scroll reveal (home and legal pages only)

Children of a section rise 12px and fade in over `--dur-3` with `--stagger`. This fires once,
when the section is 15% visible. **Tool pages never scroll-reveal.** Plan, Departures, Map,
Alerts, and Sync render immediately.

### C. Response motion (all pages)

| Trigger                                             | Motion                                                                                                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Results arrive (itineraries, first load of a board) | Rows rise 8px and fade in, `--dur-2`, 40ms stagger. Later live refreshes don't re-stagger.                                                                                                                   |
| A countdown digit changes                           | Only the changed digit rolls: the old one slides up and out, the new one in from below (`--dur-2`). It should feel like a departure board.                                                                   |
| A train leaves the board                            | Its row fades and collapses (`--dur-2`), and the rows below slide up (layout/FLIP animation).                                                                                                                |
| Tab or segment change                               | The inverted fill slides to the new option (`--dur-2`, shared layout). Content crossfades.                                                                                                                   |
| Sync status changes                                 | The banner's color and shape crossfade (`--dur-2`). **Every value that changed** (time, platform, station) gets an attention-colored underline for 1200ms that then fades, so riders see exactly what moved. |
| New train positions                                 | Each train forward dead-reckons along the track polyline (`T-40`), blending poll corrections smoothly over `1.5–6 s` and clamping overshoot at `nextStationId`. On tab wake (`> 15 s` gap) or jumps over 2 km, markers snap immediately with a 350ms micro-fade. |
| New snapshot arrives (`snapshot.version` bump)      | The freshness dot brightens once (opacity 0.4 to 1, 600ms). This replaces a pulsing dot.                                                                                                                     |
| Modal opens                                         | Scrim fades in over 160ms. The panel fades and scales from 0.98 to 1 over `--dur-2`.                                                                                                                         |
| Hover / press                                       | Background and border colors change over `--dur-1`. Buttons scale to 0.98 while pressed.                                                                                                                     |

### D. Reduced motion

With `prefers-reduced-motion: reduce`, there's no drawing, rising, rolling, tweening, or scaling.
Opacity crossfades of 120ms or less are allowed. The changed-value underline still appears, but
it holds for 3s and then disappears without fading.

**Implementation:** use CSS transitions for simple state changes. Use `motion` (motion.dev) for
layout/FLIP animations and sequencing, and SVG `stroke-dashoffset` for the network draw. Gate
everything on `useReducedMotion`.

## 9. Voice and copy

Write like station signage: terse, plain, sentence case. Lead with the action or the number:
"Board in 4 min", "Platform 2", "Leaving".

**Use the rider's words, not the system's**

| System term        | UI word                                     |
| ------------------ | ------------------------------------------- |
| itinerary          | trip (Plan), plan (Sync)                    |
| nexus, `nexusHint` | meeting station                             |
| padding            | buffer                                      |
| session            | sync                                        |
| rider (other)      | your friend, or their name if they gave one |
| snapshot stale     | live data delayed                           |

- **Keep one name per action through the whole flow:** "Start a sync" leads to "Sync started";
  "Join" to "Joined"; "Copy link" to "Link copied"; "Save station" to "Saved"; "Follow train"
  to "Following".
- **Errors** say what happened and what to do, without apologizing:
  - "Can't reach Tidebound. Showing trains from 2 min ago."
  - "That code doesn't exist or has expired. Codes last 4 hours."
  - "Pick two different stations."
- **Empty states** invite an action: "No saved stations yet. Search for one to pin it here."
- **Banned in copy:** exclamation marks, emoji, "Oops", "→" in links or buttons, and
  marketing filler.
- "BART" is used only descriptively ("BART trains", "BART's public feeds").
- The required disclaimer comes verbatim from the `bart-ui` constant (PLAN §3). Never
  paraphrase it.

## 10. Components

### 10.1 App shell

**Preview bar (temporary).** While the site runs on sample data (`SAMPLE_DATA_ONLY` in
`apps/web/src/lib/mock-data.ts`), a strip above everything says "Sample data only, not live
BART service." in `small` `--text-2`, centered, on `--bg` with a bottom hairline, on every page
and not dismissible. The header's freshness pill reads "Sample data" with a muted glyph instead
of "Live". Both go when the app reads live data.

**Advisory bar.** This is Tailscale's utility strip, repurposed. It appears **only on Home (`/`)**,
above the header on both desktop (`>= 768px`) and mobile (`< 768px`), whenever a service advisory
(`source: "gtfs-rt"`) is active. Keeping it localized to `/` lets mobile riders see active service
disruptions immediately without squeezing tool sub-pages (`/sync`, `/plan`, `/departures`, `/map`,
`/alerts`, `/stations/*`); on sub-pages, the `Alerts` bottom tab continues to show an
`--signal-attention` dot whenever undismissed live advisories exist.

- Height 40px (single-line truncated strip on mobile `< 768px`, wrapping cleanly on desktop if needed), `surface-1` with a bottom hairline, `small` `--text-2`.
- Content: line tags for `affectedLineIds`, the alert header truncated cleanly, and a
  "Details" link to `/alerts#<id>`. With more than one advisory, it adds "and 2 more".
- Dismissing it (×) hides that alert ID (stored in `localStorage`) until the alert changes.
- Elevator alerts never appear here.

**Header.**

- Height 64px on desktop (`>= 768px`), 48px on mobile (`< 768px`).
- **Desktop (`>= 768px`):** left holds the full lockup (`BrandLockup`) and desktop nav (`Sync`,
  `Plan`, `Departures`, `Map`, `Alerts`) in `small` 500 `--text-2` (`--text-1` with `aria-current`
  on the active page).
- **Mobile (`< 768px`):** left holds the 20px `BrandMark` and the active route's concise title
  (`Tidebound` on `/`, `Train Sync`, `Plan`, `Departures`, `Stations`, `Live map`, `Alerts`,
  `Privacy`, `Terms`) so sub-pages do not repeat a large page `<h1>` + subtitle above content.
- Right: the freshness pill (borderless `● Live` below `768px` when live/fine, expanding on
  stale/offline), notification bell link (`/notifications`), settings gear link (`/settings`), and the theme toggle (lucide `moon` in dark, `sun` in light; `aria-label`
  "Switch to light theme" or "Switch to dark theme"). One click flips the theme and the whole
  page crossfades over 500ms (`--ease-in-out`) through the View Transitions API. With reduced
  motion, or in browsers without view transitions, it switches instantly.
- The header always has a solid `--bg` fill, so content never shows through it. After 8px of
  scroll it gains a bottom hairline.

**Bottom nav** (below `768px`).

- Floating rounded capsule dock (`max-width: 440px`, centered with `12px` side gutters, `10px` + safe-area inset above the bottom edge), `surface-1` fill with a `1px` `--border-strong` edge and `var(--radius-pill)` corners.
- Six items, each a lucide icon (`18px`, `1.5` stroke, `1.85` active) above a compact `clamp(9.5px, 2.6vw, 11px)` label: Home `house`, Sync `merge`, Plan `route`, Arrivals `clock`, Map `map`, Alerts `triangle-alert`.
- `Alerts` renders a 6px `--signal-attention` dot when undismissed `gtfs-rt` advisories exist;
  visiting `/alerts` marks active `gtfs-rt` advisories as seen and clears the dot until a new
  advisory ID appears.
- The active item slides a full-height rounded inner pill (`layoutId="bottom-nav-active-pill"` in `--surface-3` on dark / `--bg` on light) behind the `--text-1` icon and label; inactive items are `--text-2`.

**Footer** (every page except Map).

- Top hairline; text is `small` `--text-3`.
- Row 1: `mark-mono` at 16px, the wordmark (`tidebound`), and the slogan `"Ride smarter with Tidebound."` in `small` `--text-2` (from `SITE_METADATA.defaultDescription` / shared `TAGLINE` constant).
- Row 2: links to All stations, Privacy, Terms, Disclaimer (reopens the modal), and Source
  code, followed by the plain-text line "Schedules and live data from BART's public feeds."
- Row 3: "Tidebound is an unofficial app, not affiliated with or endorsed by BART."

### 10.2 Freshness pill

A 28px pill with a hairline border and `small` text on desktop (`>= 768px`). Below `768px`, when
the feed is live and healthy (`ageMs < STALE_SNAPSHOT_MS` and online), it collapses to a borderless
`● Live` indicator with `aria-label` / tooltip so the mobile bar stays compact yet clear; stale or
offline states still expand the bordered pill (`Data 1 min old` / `Offline`). It reads `snapshot`
(`ageMs`, `stale`) from the latest realtime response. Between responses it adds the time since that
response arrived, timed on the device's own clock (`snapshotAgeMs`). It never compares the device
clock with the server's `updatedAtMs`, because a device clock set hours off would show data hours
old.

| State                                                        | Glyph                 | Text                                            |
| ------------------------------------------------------------ | --------------------- | ----------------------------------------------- |
| `ageMs` < 15s                                                | ● `--text-1`          | "Live". The tooltip shows "Updated 4s ago".     |
| 15–59s (not `stale`)                                         | ● `--text-1`          | "Updated 22s ago"                               |
| `stale` (> 30s fast feeds, >= 60s client, >= 3m alerts-only) | ○ `--text-2`          | "Data 1 min old"                                |
| No connection, delays under 30 min old                       | ○ `--text-2`          | "Estimated" (`~` prefix on estimated times)     |
| No connection, no delays or delays >= 30 min old             | ○ `--text-2`          | "Schedule only" (`~` prefix on estimated times) |
| Requests failing or socket down (or offline on `/sync`)      | ■ `--signal-critical` | "Offline"                                       |

Offline estimates add `"~"` before estimated times (`~4 min`, `~5:42 pm`), and departure/trip
lists show a quiet note above the rows stating whether cached delays or the timetable are in use.

Announce state _transitions_ with `aria-live="polite"`, not every tick. When data is stale,
each departure board also shows one line above the rows: "Live data is 2 min old. Times may be
off."

### 10.3 Buttons and controls

| Control           | Spec                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary button    | Pill, `--inverse-bg` and `--inverse-text`, `small` 500, 40px tall (48px for the main action on mobile), 18px side padding. Hover turns `#FFFFFF`. **One per view.**                                                                                                                                                                                                                                                             |
| Secondary button  | Pill, transparent, 1px `--border-strong`, `--text-1`. Hover fills `surface-2`.                                                                                                                                                                                                                                                                                                                                                  |
| Quiet button      | `--text-2` text with no border. Hover turns `--text-1`. For "Show all", "Later trains", "Leave sync".                                                                                                                                                                                                                                                                                                                           |
| Icon button       | 36px square (44px touch target), radius 6px. For copy, share, close, swap, and zoom. Needs an `aria-label`.                                                                                                                                                                                                                                                                                                                     |
| Text input        | 44px tall, radius 6px, `surface-1`, 1px `--border-control`, 16px text (prevents iOS zoom). Label above in `small` `--text-2`. On focus the border turns `--text-1`. Every input, select, and date or time field stays inside its box at any width (a global rule in `globals.css`); long select options truncate. Fields side by side use `minmax(0, 1fr)` columns, since plain `1fr` won't shrink below the field's own width. |
| Segmented control | A pill track in `surface-1` with a hairline border. The active option gets the inverted fill, which slides between options (Tailscale's active card).                                                                                                                                                                                                                                                                           |
| Filter chip       | Pill with a hairline border and a line tag or label inside. Selected: `--text-1` border and `surface-2` fill.                                                                                                                                                                                                                                                                                                                   |
| Focus ring        | 2px solid `--text-1`, 2px offset, on everything focusable. Never removed.                                                                                                                                                                                                                                                                                                                                                       |

A button group holds two buttons at most. Touch targets are at least 44px.

### 10.4 Line tag and route stroke

These implement §7. The component props are `lineId`, which looks up the line in
`bart-data` `lines`, and `variant`: `full | bar | edge`. Lines with `kind: "bus"` use the
dashed treatment from §4.

### 10.5 Station picker

A combobox following the ARIA 1.2 pattern, built on Radix or React Aria primitives and
restyled.

- Label "Station", placeholder "Search stations".
- Matches word prefixes in station names and the station ID (`EMBR`), all from
  `stations.json`. Don't hard-code aliases.
- Options are ordered: saved stations first, then recent ones (`localStorage`, max 5), then
  matches. Each option shows the station name and, right-aligned, the bar-form line tags of the
  lines serving it, derived from data.
- Keyboard & interaction: clicking, tapping, pressing `Enter`/`Space`/`ArrowDown`, or typing a
  character on the picker opens a `BottomSheet` (`subheader` search input auto-focused at the
  top, scrolling grouped station list below), on both desktop and mobile. Supports `↑`/`↓`,
  `Enter` to select, and `Esc` / drag-down / backdrop tap to dismiss (including when nested inside
  another `BottomSheet`).
- Plan places an icon button between From and To that swaps them.
- No results: "No stations match "{query}"." and a "Browse all stations" link to `/stations`.
- No "use my location" in v1.

### 10.6 Departure board and row

- **Grouped by platform**, because that's where the rider physically goes. Each group has a
  `subheading` ("Platform 2") with the ETD direction in `small` `--text-2` ("Northbound").
- **Row** (56px minimum, hairlines between rows):
  - Left: the edge-form line bar.
  - Middle: the destination name in `body` 500. Under it, in `small` `--text-2`: "10 cars", plus
    "4 min late" when the delay is 60s or more. Rows from the timetable (the response's
    `scheduled` list, for lines BART gives no countdowns for, like the OAK connector) say
    "Scheduled" there instead of a car count.
  - Right: the countdown in `numeric-l` with "min" in `small`, or "Leaving" in `body` 500.
- Rows are sorted by time, four per platform, then a quiet "Show all".
- **Data:** poll `GET /v1/departures/:station` every 10s (there's no socket event for boards).
  Count down locally from `resolved.departureSec` against `toServiceClock(now)`, using one
  shared one-second ticker. "Now" is the server's clock: the device clock plus the offset
  measured at the last response (`server-clock.ts`), so a device clock running minutes fast
  can't turn every row into "Leaving". Stop alarms, the planner, and sync use the same clock. When there's no `resolved`, use the raw `minutes` minus the time
  elapsed since the snapshot.
- A row with a resolved `tripId` links to `/map?train=<tripId>`.
- Elevator outages at the station appear as one compact notice row above the board.
- **States:**
  - Loading: static `surface-1` placeholder bars that appear after 300ms, with no shimmer.
  - Empty: "No trains scheduled from this platform right now."
  - Stale: see §10.2.

### 10.7 Itinerary card (Plan)

A 12px-radius card in `surface-1` with a hairline border.

- **Header:**
  - Left: "5:42 pm – 6:17 pm" in `heading` with tabular figures.
  - Right, right-aligned: the duration ("35 min") over the fare ("$4.95", from `formatCents`).
  - Below: the leg line tags in order, then "1 transfer" in `small` `--text-2`.
- Only the first card starts expanded. The expanded card shows a vertical timeline:

```
●  5:42  Fremont                               Platform 2
│        Green toward Daly City, 6 stops
○  6:01  Bay Fair                              Platform 3
┊        Change trains. 4 min to reach Platform 1.
○  6:05  Bay Fair                              Platform 1
│        Blue toward Daly City, 4 stops
●  6:17  West Oakland
```

- Each leg's stroke is 3px in that leg's line color. A transfer is a dotted `--text-3`
  hairline.
- If `marginSec` < 120, show ▲ `--signal-attention` with "Tight connection: 1 min to spare".
- If `departureDelaySec` ≥ 60, show the live time with "3 min late" in `small` `--text-2`.
  When `realtime` is false, add "Scheduled time" in `--text-3`.
- Each alert in the itinerary's `warnings` appears as a row under the header: ▲ in `--text-2`
  with the alert header, linking to the alert.
- "Other fares" is a disclosure listing `allCategories` from `GET /v1/fare`.
- Each leg offers a quiet "Set stop alarm" for its destination stop (§10.13).

### 10.8 Train Sync components

**Status banner.** A 12px-radius card in `surface-1` at the top of `/sync/[code]`. Its 1px
border takes the state color.

| Session status                | Glyph        | Headline                  | Supporting line                                                      |
| ----------------------------- | ------------ | ------------------------- | -------------------------------------------------------------------- |
| `WAITING`                     | ○ `--text-2` | Waiting for your friend   | Send them the code below.                                            |
| `SYNC_OK`                     | ● `--text-1` | In sync                   | Board at Fremont in 6 min, Platform 2.                               |
| `ADJUSTED`                    | ▲ attention  | Plan updated              | Board at 5:48 pm instead of 5:42 pm. Same train as your friend.      |
| `ADJUSTED` with `planChanged` | ▲ attention  | New train                 | Board the 5:56 pm Green line train at Platform 2.                    |
| `BROKEN`                      | ■ critical   | This plan no longer works | The reason (below), then the new plan or a "Find a new plan" button. |

- **Don't spam riders.** If an `ADJUSTED` event has `planChanged: false` and
  `maxTimeShiftSec` < 60, update the values silently, with no banner change. Larger changes get
  the banner plus the changed-value underline (§8C).
- **`BROKEN` reasons** (`SyncBreakReason.kind`), each naming whose problem it is ("Your train"
  or "Your friend's train"):
  - `TRIP_CANCELED`: "Your train was canceled."
  - `STOP_SKIPPED`: "Your train will skip {station}."
  - `MISSED_TRANSFER`: "Not enough time to change trains at {station}."
  - `MISSED_MEET_TRAIN`: "Your friend can't reach {station} in time."
- If the event carries a non-null `itinerary`, show it right away as the new plan. Otherwise
  show a "Find a new plan" primary button, which calls `POST /v1/sync/:code/plan`.
- Announce `BROKEN` with `aria-live="assertive"` and `ADJUSTED` with `"polite"`.
- Mirror the state in `document.title`, for example "In sync, board in 6 min | Tidebound".

**Countdown.** "Board in **6** min" with the number in `numeric-xl`, directly under the
banner. Below it in `small` `--text-2`: the station and platform.

**Merge diagram (the Sync signature).** An SVG with one vertical track per rider, side by side.

- Each track is a 3px stroke in the color of that rider's approach leg, with station dots at
  boardings and transfers.
- The tracks join with a 45° bend into a single stroke at the meeting station (a 12px ring),
  then continue as one stroke in the shared line's color to the destination, if there is one.
- Labels sit to the right of each node: time (tabular), station, and platform.
- Each rider's name sits just above their track's first node, left-aligned to the track, in
  13px `--text-2`. The names never share a row, so they can't collide however close the
  tracks are or however long the names. Changed 2026-12-02: the names were centered over their
  tracks in one row and overlapped on phones ("YoMaya").

| `SyncItinerary.kind` | Drawing                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `same-train`         | Your friend's track joins your train at their boarding station.                                                      |
| `nexus-board`        | Both tracks run separately to the meeting station, merge, and continue together.                                     |
| `nexus-meet`         | Both tracks end at the meeting station with no shared stroke. Each label shows that rider's wait ("You wait 3 min"). |

On mobile the tracks sit 16px apart. Under the diagram, each rider's `instructions` from
`bart-math` render as a numbered list (they really are steps).

**Share card.**

- "Share this code", then the code in `numeric-xl`, displayed in two groups ("K7P 4M2") for
  reading aloud. The input accepts the code with or without the space, any dashes, or the
  whole link. Set `aria-label` to the code's characters separated by spaces.
- Buttons: "Copy link" (primary) and "Share" (secondary, only when `navigator.share` exists).
- `small` `--text-2`: "Expires at 9:40 pm", from `expiresAtMs`.
- Once the friend joins, the card collapses to one row: "Code K7P 4M2" and "Copy link".

**Rider list.** One row per rider: a glyph, the name ("You", or the friend's `label`, or
"Your friend"), their origin station, and "Joined" or "Waiting".

### 10.9 Alert card

- A ▲ glyph for service alerts or a lucide `accessibility` icon for elevator alerts, in
  `--text-2`.
- `header` in `body` 500.
- `description` in `small` `--text-2`, clamped to three lines with "Show more".
- Affected line tags and station links.
- The active period in `small` `--text-3` ("Until 9:00 pm", "Since 6:10 am").
- If the alert has a `url`, add a quiet "Official notice" link.

### 10.10 Disclaimer modal

- Opens on the first visit and blocks the app until accepted. Store the accepted version in
  `localStorage` (`tidebound.disclaimer`).
- `surface-2`, radius 20px, max width 480px, `--border-strong` edge.
- Contents: the mark (32px), the title "Before you ride" in `heading`, the exact disclaimer
  constant in `body` `--text-1`, and the primary button "I understand".
- No close button, and Esc doesn't dismiss it on first visit. Focus is trapped inside.
- When reopened from the footer, it's a normal dismissible dialog.

### 10.11 Toast

`surface-2`, radius 12px, `small` text. Bottom left on desktop, above the bottom nav on mobile.
It lasts 3s, and only one shows at a time. Toasts are for confirmations only ("Link copied",
"Saved"); errors show inline next to what failed. The one exception with an action is
"Removed {station}" with "Undo", which stays for 5s (§11.4).

### 10.12 Line-status strip (home)

A row at the top of `/` with hairlines above and below.

- Each rail line (`kind: "rail"`, from data) gets a line tag and a compact `12px` single-line status:
  - `"0 advisories"` (● `--text-3`)
  - `"1 advisory"` or `"1+ advisory"` (▲ `--signal-attention`, with full count in `title`)
- Counts come from `GET /v1/alerts`, grouped by `affectedLineIds`.
- Clicking a line opens `/alerts?line=<id>`.
- Layout: six columns on desktop, three columns by two rows on mobile.
- This is our version of Vercel's logo strip and Tailscale's status table.

### 10.13 Stop alarm (web version approved 2026-12-02)

"Wake me before my stop", tied to a specific train, so a delay moves the alarm with it. PLAN §3
puts background alarms on mobile. The web version below **only works while the Tidebound tab
stays open**, and it says so. The mobile app later reuses the same card with a real background
alarm.

- **Entry points:** "Set stop alarm" (secondary) on the map's train card (§11.5), and on each
  leg of an expanded itinerary (§10.7).
- **Card** (`surface-1`, radius 12px):
  - Line tag and "Toward {headsign}".
  - Your stop, from a select of the train's remaining stops.
  - "Alert me" segmented control: 1 min, 2 min (default), 5 min before arrival.
  - The live alarm time in `heading` with tabular figures ("Alarm at 6:15 pm"), plus "Arrives
    6:17 pm" in `small` `--text-2`.
  - Buttons: "Set alarm", then "Cancel alarm".
- **Delay-proof:** every train update recomputes the stop's live arrival time, and the alarm
  time moves with it. When it moves by a minute or more, the alarm time gets the
  attention-colored underline (§8C) and a small line: "Train running 3 min late. Alarm moved to
  6:18 pm."
- **When it fires:**
  - An in-page banner ("Your stop is next: Embarcadero, about 2 min").
  - A short chime.
  - A system notification if the rider allowed it. Ask for notification permission only when
    they set their first alarm, never on page load.
  - Announce it with `aria-live="assertive"`.
- **Honest limits** (shown on the card in `small` `--text-3`): "Keep this tab open. Phones may
  pause it in the background."
- **If the train is canceled** or skips the stop: a ■ critical banner ("Your train won't stop
  at Embarcadero") with a link to plan from where the rider is.
- **Data dependency:** the train payload today only carries the _next_ stop's ETA
  (`etaNextSec`). The alarm needs the live arrival time at every remaining stop. `bart-math`'s
  `resolveTripSchedule` already computes this; expose it as `upcomingStops` on
  `GET /v1/trains/:tripId` and `train:position`, and update `apps/backend/README.md` in the
  same commit.
- **Storage:** active alarms live in `localStorage` (trip ID, stop, lead time), so a reload
  restores them. Nothing goes to the server.

### 10.14 Link previews and page titles

Sync codes spread by text message, so the card that iMessage, Discord, or Slack draws for a
Tidebound link is part of the UI.

- **How:** Next.js `generateMetadata` for titles and descriptions, and `opengraph-image.tsx`
  (`ImageResponse`) for the images.
  - Images are 1200×630, set as `og:image` with `twitter:card = summary_large_image`.
  - Load Manrope into `ImageResponse` from the same font files the app uses.
  - Preview images are **always dark**: a preview is a picture, so it can't follow the
    viewer's theme, and dark is the default.
- **Page titles:** "{Page} | Tidebound", for example "Embarcadero departures | Tidebound". The
  home page is just "Tidebound". A live sync tab mirrors its status (§10.8).
- **Card layout:**
  - `--bg` background, 64px padding, the mark (app-icon tile, 72px) at top left.
  - A `title` headline (rendered at 64px), one `body` line in `--text-2`, and a route-motif
    drawing on the right half.
  - No screenshots, no gradients.

| Link                                   | Title / description                                                                                         | Image                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Home and any page without its own card | "Tidebound" / "Ride smarter with Tidebound."                                                                | The six lines as parallel strokes, the way the tote draws them                        |
| `/sync/[code]`                         | "Join my Tidebound sync" / "Code K7P 4M2. Pick your station and Tidebound puts you both on the same train." | Two strokes merging into one (the merge-diagram motif), with the code in `numeric-xl` |
| `/stations/[id]`                       | "{Station} departures" / "Live trains, platforms, and timetable."                                           | The station name, with line bars for the lines serving it                             |
| `/plan?from&to`                        | "{Origin} to {Destination}" / "Trip times and fares on BART."                                               | The two station names joined by a stroke                                              |

**Privacy:** chat apps fetch previews on their own servers and cache them. So a sync preview
shows **only the code**, which is already in the link. It never shows riders' names, stations,
or destination, even though the session holds them. An expired or unknown code gets the same
generic sync card.

## 11. Pages

Every page uses the shell (§10.1). The wireframes are desktop layouts unless marked.

### 11.1 Home `/` (Quick-look dashboard)

No marketing hero, no blue glow, no giant pitch copy. `/` opens straight into the live BART
dashboard on a flat `--bg` canvas with crisp `1px` `--border` containers, while keeping the
four-promises feature carousel underneath for exploration.

```
┌ advisory bar (home `/` only, desktop & mobile, when active) ─────────────────┐
│ ▬ Red  Delays up to 15 min between Daly City and Balboa Park.     Details │
└───────────────────────────────────────────────────────────────────────────┘
 [mark] tidebound   Sync  Plan  Departures  Map  Alerts              ( ● Live )
 ─────────────────────────────────────────────────────────────────────────────
  ▬ Yellow       ▬ Orange       ▬ Red          ▬ Green       ▬ Blue      ▬ Grey
  ● 0 advisories ● 0 advisories ▲ 1 advisory  ● 0 advisories …
 ─────────────────────────────────────────────────────────────────────────────
 ┌─ Quick trip & sync bar ──────────────────────────────────────────────────┐
 │ [ From station ▾ ]  ⇄  [ To station ▾ ]  ( Plan trip )   │ ( Train Sync )│
 └──────────────────────────────────────────────────────────────────────────┘
 (Active Train Sync strip appears here when a sync is in progress)

 ┌─ Live departures (7 cols) ───────────┐ ┌─ Live network (5 cols) ─────────┐
 │ Your stations           Manage / All │ │  ──────●───────●────╮           │
 │ ┌──────────────────────────────────┐ │ │        ╲            │           │
 │ │ ‹  Embarcadero          Pin   ›  │ │ │         ●────●──────●──         │
 │ │ ▬ Yellow  Antioch     4 min  P2  │ │ │    ●═══●            │           │
 │ │ ▬ Red     Richmond    7 min  P2  │ │ │         ╲            ●          │
 │ │ ▬ Blue    Dublin      9 min  P2  │ │ │                                 │
 │ └──────────────────────────────────┘ │ │ 28 trains live     Open live map│
 │          ●  ○  ○  (swipe / arrows)   │ └─────────────────────────────────┘
 └──────────────────────────────────────┘

 What Tidebound does                                                   [ Hide ]
 [ Arrivals ]  Tracking   Alarms   Sync                            ← active tab inverted
 ╭───────────────────────────────────────────────────────────────────────────╮
 │ Live arrival math                     ┌────────────────────────────────┐  │
 │ ○ Countdowns from BART's live         │ live departure board           │  │
 │   predictions, every 10 seconds       │                                │  │
 │ ○ Matched to the exact train          └────────────────────────────────┘  │
 │ ○ Platform and car count included                                         │
 │ See departures                                                            │
 ╰───────────────────────────────────────────────────────────────────────────╯
 footer ("tidebound  Ride smarter with Tidebound.")
```

**Top-to-bottom dashboard blocks**

1. **Advisory bar (§10.1):** Localized to `/` only, rendered above the header on both desktop and
   mobile whenever an undismissed `gtfs-rt` advisory is active.
2. **Line-status strip (§10.12):** Immediately below the header (no hero above it), showing all
   six rail lines and live advisory counts.
3. **Quick trip & sync bar (`surface-1`, 12px radius, 1px `--border`):**
   - Compact `From` → `To` station pickers + swap icon + primary `Plan trip` button (routes to
     `/plan?from=…&to=…`).
   - Beside it (or second row on mobile): secondary `Start a sync` action linking to `/sync`
     — or, when an active Train Sync is persisted in `localStorage`, a live status link
     (`Continue sync` + monospace `K7P 4M2` + 1-line live progress summary such as
     `"Waiting for another rider"`, `"Board in 6 min, Platform 2"`, or updated/broken status)
     straight to `/sync/[code]`.
4. **Primary dashboard grid (12 columns on desktop: 7 left / 5 right; single column on mobile where live departures render above the quick trip & sync bar):**
   - **Live departures carousel (7 cols):**
     - **When `savedStations` is non-empty:** renders one compact `DepartureBoard` card (`surface-1`,
       1px `--border`, `12px` radius) at a time in a **swipeable carousel** so the dashboard stays
       compact and scannable instead of stacking multiple boards:
       - **Desktop & mobile buttons:** left/right chevron controls (`chevron-left` / `chevron-right`,
         44px touch targets) on the sides or card header cycle cleanly through saved stations.
       - **Pagination dots:** centered row of circular dots beneath the card (`6px`–`8px` circles,
         active dot in `--text-1`, inactive dots in `--border-strong` / `--text-3`, clickable with
         `aria-label="Show {station}"`). Hidden when only 1 station is present.
       - **Mobile touch swipe:** horizontal swipe/drag (`touch-action: pan-y`) snaps one station
         card at a time; `prefers-reduced-motion` switches immediately without slide travel.
       - Header includes `"Manage stations"` / `"All departures"` link.
     - **When no stations are saved yet (`localStorage` empty):** picks a **random station from
       `bart-data` `stations` on client mount / page load** (chosen post-mount to avoid SSR
       hydration mismatch) and displays its live `DepartureBoard` with an inline `"Change station"`
       picker and `"Pin station"` action so first-time riders get live countdowns right away. (Dots
       and prev/next arrows stay hidden until 2+ stations are saved.)
   - **Live network card (5 cols, `surface-1`, 1px `--border`, `12px` radius):**
     - Flat `--bg` inset frame containing `NetworkGraphic` with live GTFS train arrows and
       disruption overlays (no `--hero-glow`).
     - Footer row inside the card: live active train count in tabular mono (`"28 trains live"`)
       and `"Open live map"` secondary button / link to `/map`.
     - If an active stop alarm is running in `localStorage`, show a compact alarm status row
       directly beneath the network card with quick jump to `/map`.
5. **Feature showcase (`What Tidebound does`) — collapsible four-promises carousel:**
   - Kept below the dashboard grid with an explicit section header row (`"What Tidebound does"`
     in `subheading` + a quiet `"Hide"` / `"Show"` toggle button on the right) so it reads clearly
     as an optional feature tour rather than part of the live board.
   - **Default:** shown (`true`), persisted in `localStorage` (`tidebound.showHomeFeatures`). When
     hidden, collapses down to just the slim header strip (`"What Tidebound does"` + `"Show"`)
     separated by a `--border` hairline.
   - When expanded, renders the `SegmentedControl` (`Arrivals`, `Tracking`, `Alarms`, `Sync`) and
     `20px`-radius panel pairing bullets on the left with the live or example component on the
     right:

     | Tab      | Component                                                                                                  | Link             |
     | -------- | ---------------------------------------------------------------------------------------------------------- | ---------------- |
     | Arrivals | A live board for the first saved station, or else the station served by the most lines (derived from data) | "See departures" |
     | Tracking | The network SVG with live trains, one of them highlighted with its train card                              | "Open the map"   |
     | Alarms   | The stop-alarm card (§10.13) with example data, labeled "Example"                                          | "Open the map"   |
     | Sync     | The merge diagram with example data, labeled "Example"                                                     | "Start a sync"   |

**OG / link-preview tagline:** `"Ride smarter with Tidebound."` (shared with the footer slogan).

### 11.2 Sync `/sync` and `/sync/[code]`

**Shared mobile spec (`< 768px`, also the Phase 3 Expo app layout):** below `768px`, sub-pages hide
redundant page `<h1>` + subtitle headers (the 48px bar already names the route), strip outer card
boxes/borders (`--bg` edge-to-edge sections separated by 1px `--border` hairlines and `16px` page
gutters), and surface controls in native `BottomSheet` drawers instead of stacked filter rows.
Every `BottomSheet` supports top-zone drag & flick gestures (drag from the grip or header to expand
to `92dvh`, snap back to default height, or swipe down to dismiss).

**Flow**

1. **`/sync`** has two panels side by side on desktop (`>= 768px`). Below `768px`, a full-width
   `Start | Join` `SegmentedControl` switches between modular `surface-1` (`12px` radius, `1px`
   `--border`) form cards so the primary CTA stays above the fold.
   - **Start a sync:**
     - Your station (picker).
     - Your name (optional, "Shown to your friend").
     - Where are you going? (optional station).
     - "More options" disclosure, containing:
       - Meeting station (optional, sent as `nexusHint`).
       - Buffer at the meeting station: paired Min/Max numeric counter steppers (`−` / numeric
         input / `+`, default from `DEFAULT_SYNC_PADDING`, `5–8 min`, clamped `0 <= min <= max <= 60`).
     - Primary button: "Start a sync".
   - **Join with a code:** a six-character code input. Once the code is valid, it shows
     Your station and Your name, then "Join".
2. Opening a shared link `/sync/K7P4M2` as a non-rider shows the join panel with the code
   already filled in (defaulting the mobile tab to `Join`).
3. After creating, the page is `/sync/K7P4M2` in the `WAITING` state: the banner, a prominent
   share card, and the rider list.
4. **When the friend joins, the joiner's client calls `POST /v1/sync/:code/plan` right away**,
   so nobody presses a "Plan" button (confirmed by the maintainer 2026-12-02). Both riders
   receive `PLANNED` over the socket.
5. The active state shows modular `surface-1` (`12px` radius, `1px` `--border`) cards for the
   banner (with the compact `Code K7P 4M2` + copy button in its top-right), countdown, merge
   diagram, and session meta across mobile and desktop (keeping desktop's unified left column
   spacing).
6. "Leave sync" (quiet button) unsubscribes and forgets the local rider ID. Train Sync v2 (`docs/sync-rework.md`) supports up to 4 riders with Host lock/kick/destination-approval controls, `Now / +5m / +10m / Custom` readiness chips, server-authoritative boarding/missed-stop/arrival prompts, 1-tap car picker, `PAUSED` idle auto-pause with `Resume sync`, and `Return Sync` on completion; tiered room TTLs run 35m solo, 4h once 2+ riders join, and 25m post-completion.

Store `{ code: riderId }` in `localStorage` so a refresh keeps the rider's identity. Both values
are random; no personal data is stored.

```
 ╭ ▲ Plan updated ──────────────────────────────────────╮  Share this code
 │ Board at 5:48 pm instead of 5:42 pm.                 │  K7P 4M2
 ╰──────────────────────────────────────────────────────╯  ( Copy link ) ( Share )
 Board in 6 min                                            Expires at 9:40 pm
 Fremont, Platform 2
                                                           ● You       Fremont
  You        Maya                                          ● Maya      Hayward
  ●          │        5:48  Fremont        Platform 2
  │          │                                             Going to    Embarcadero
  │          ●        6:01  Hayward        Platform 1      Buffer      5–8 min
  ╰────╮╭────╯
       ○              6:04  Bay Fair (together)
       │
       ●              6:37  Embarcadero
 1. Board the 5:48 pm Green line train toward Daly City at Platform 2.
 2. …
```

The left 7 columns hold the banner, countdown, diagram, and instructions. The right 5 hold the
share card, riders, and trip details. On mobile everything stacks in that order, with the share
card after the instructions.

### 11.3 Plan `/plan`

- **Desktop (`>= 1024px`):** a sticky form in the left 4 columns and results in the right 8.
- **Mobile (`< 1024px`):** a prominent stacked From/To route card with a vertical origin-to-destination
  connector rail, inline swap button, and a shaded timing/fare footer (`Leave now · Clipper` +
  `Edit`) that opens a native `BottomSheet` ("Trip search") holding the full form and sticky primary
  "Done" footer button. Below `768px`, each itinerary sits in its own `surface-1` card (`12px`
  gap, `--border-strong` when expanded) with left-aligned `Other fares` and a pill `Set stop
alarm` trigger so trips remain clearly separated without an outer wrapper box.
- **Form:**
  - From, the swap icon button, To.
  - A segmented control: Leave now, Depart at, Arrive by. Date and time inputs appear for the
    last two.
  - Fare type: Clipper, Youth, Senior & disabled, START (`clipper | youth | senior | start`).
    Remember the choice in `localStorage`.
  - The search runs whenever the form changes and both stations are set, so there's no submit
    button.
- **The URL holds the state** (`/plan?from=FRMT&to=WOAK&mode=arrive&t=…`) so trips can be
  shared.
- **Results:** up to three itinerary cards/rows, then a quiet "Later trains" button. Inline alert
  badges filter out untargeted system-wide BART notices (`affectedLineIds.length === 0 &&
affectedStationIds.length === 0`) via `filterRelevantItineraryWarnings()`, keeping those general
  notices on `/alerts` instead of repeating them on every trip.
- **Empty:** "No trains found in the next 4 hours. Try a different time."

### 11.4 Departures `/departures`, all stations `/stations`, and station `/stations/[id]`

**`/departures`**

- **Desktop (`>= 1024px`):** the saved stations in the left 4 columns, each row showing the station
  name and its next train ("Richmond 4 min"). The selected row gets the `surface-2` fill. The board
  for the selected station fills the right 8 columns inside a bordered card (`768px–1023px` uses
  the clean station switcher header above the bordered card).
- **Mobile (`< 1024px`):** no sideways-scrolling chip strip and no outer board card. An anchored
  `surface-1` station card (`--border-strong` border, station name + serving rail `LineTag`s) with
  a shaded `surface-2` footer (`Timetable & details` link + `Switch ▾` trigger) opens a
  `BottomSheet` ("Saved stations") to switch, reorder/remove (`Edit`), add a station, or jump to
  "Browse all stations"; below `768px`, each platform group renders inside its own `surface-1` card
  (`12px` gap) directly on `--bg`.
- **No saved stations:** starts empty by default on a fresh device (`[]`), showing the picker in a
  `surface-1` card, "Saved stations stay on this device.", and a quiet "Browse all stations" link
  to `/stations`.
- **Saved stations** are an ordered list of station IDs in `localStorage`
  (`tidebound.savedStations`), capped at 10. That order drives this page, the home page's "Your
  stations", and the picker's saved group.
- **Editing saved stations:**
  - A quiet "Edit" button sits above the saved list on desktop and at the end of the chip row
    on mobile. On mobile it opens a sheet holding the same list.
  - In edit mode, each row gets a drag handle (lucide `grip-vertical`) on the left and a remove
    icon button (`x`, `aria-label="Remove Embarcadero"`) on the right. "Done" (quiet) ends edit
    mode.
  - **Reorder** by dragging, or from the keyboard: focus the handle, use ↑/↓ to move, Enter or
    Space to drop. The new order is announced ("Embarcadero moved to position 2 of 4").
  - **Remove** takes effect at once, with no confirmation dialog. A toast reads "Removed
    Embarcadero" with an "Undo" button that restores the station to its old position for 5s.
    That's the one toast with an action (§10.11).
  - Motion: a removed row collapses and reorders slide (§8C).
  - Unsaving from a station page (the "Saved" toggle) updates the same list.

**`/stations`**

The list of every station, for browsing rather than searching. It's linked from the footer,
the empty Departures page, and the station picker's no-results state ("Browse all stations").

- **Title** "Stations", then an inline search field that filters the list as you type, using
  the same matching as the picker (§10.5).
- **A segmented control** switches between "A–Z" (the default) and "By line".
- **A–Z:** one row per station with the name (`body` 500), bar-form line tags for the lines
  serving it, and "Saved" in `small` `--text-3` if it's saved. Rows link to `/stations/[id]`.
  Letter headings (`subheading`) separate the groups. No A–Z jump bar; search covers that.
- **By line:** line chips pick one line, then the stations show **in order along that line**
  as a vertical route stroke with station dots and names (§7). Transfer stations get the 12px
  ring and line tags for their other lines.
  - Derive the order from a representative trip's stop sequence for the line's route in
    `bart-data`; never hard-code it.
  - The line has two directions, so show the order of `directionId` 0, with a quiet "Reverse"
    button.
- **Data** is all static from `bart-data`, so the page renders at build time and needs no
  backend.

**`/stations/[id]`**

- Header:
  - **Desktop (`>= 768px`):** station name in `title`, rail line tags, and a "Save station" secondary
    button that toggles to "Saved".
  - **Mobile (`< 768px`):** anchored `surface-1` header card (`--border-strong` border) with a
    shaded `surface-2` footer holding a `Plan from here` shortcut link and a compact `Save station`
    / `Saved` pill button.
- Sections, each with a `subheading` (wrapped in `surface-1` `sectionCard` panels on desktop, and on
  mobile separated `surface-1` platform/section cards on `--bg`):
  1. Departures (the board).
  2. Elevators and escalators: current outages, or "No outages reported".
  3. Timetable: static data from `bart-data`. A segmented control picks the day type from the
     service calendars, and a select picks the destination. Times sit in a grid with tabular
     figures, scrolled to the current hour.
  4. Platforms: each platform code and the lines that use it.

### 11.5 Map `/map`

- **Canvas:** a full-bleed MapLibre map below the header, with no footer on this page.
  - **Basemap: our own street map, self-hosted** (decided 2026-12-02).
    - The data is a Bay Area extract of OpenStreetMap in a single PMTiles file (the
      Protomaps format), served from our own host. MapLibre reads it through the `pmtiles`
      protocol, so visitors' browsers never call a third-party map service.
    - Keep only what riders need: land, water, roads, and street and place labels. Leave out
      buildings, parks, and points of interest. Max zoom 15; MapLibre scales up past that.
    - Labels use Manrope through the style's `font-faces` property: MapLibre 6 draws them
      from the TTFs in `apps/web/public/map/fonts` (SIL OFL), so there are no glyph files to
      generate and no sprite sheet. Basemap labels drop Protomaps' all-caps and letter-spacing.
    - The attribution "© OpenStreetMap contributors" is required by the data license (ODbL).
      It sits at the bottom right in `micro` `--text-3`, linked to openstreetmap.org/copyright.
    - If the tile file can't load, the map still draws lines, stations, and trains on `--bg`,
      the way the tote looks.
    - **Built 2026-12-02** from the Protomaps `20261202` daily build, then trimmed the same day
      to the maintainer's edges: the box `-123.03,37.10,-121.25,38.32` (Point Reyes to Stockton, Morgan Hill to
      Napa), zooms 0–15, 195 MB. The map can't pan or zoom out past it. Most of the size is
      city streets at zoom 15; capping at zoom 14 would make it 77 MB.
  - **Basemap colors.** These are starting values; tune them on the Playwright screenshots.
    Streets must stay quieter than the 2px route strokes, so the BART lines remain the
    loudest thing on the map.

    | Layer                   | Dark                | Light               |
    | ----------------------- | ------------------- | ------------------- |
    | Land                    | `#000000` (`--bg`)  | `#FFFFFF` (`--bg`)  |
    | Water                   | `#0B1016`           | `#E9EDF1`           |
    | Minor roads             | `#15181D`           | `#EEEFF1`           |
    | Major roads             | `#22262D`           | `#DFE1E5`           |
    | Highways                | `#2E333B`           | `#CDD0D5`           |
    | Street and place labels | `--text-3`, `micro` | `--text-3`, `micro` |

  - Layers: route strokes (2px below zoom 11, 3px above, with shared-track offsets), stations
    (rings, with 13px Manrope SemiBold `--text-1` labels on a 2px `--bg` halo from zoom 11 and
    transfer stations always labeled; the maintainer asked for station names to stand out,
    2026-12-02; town names shrink to 11–14px so they stay quieter),
    and trains (§7: arrows pointing the way each train is heading; on the map, the light
    theme's ring is `--line-casing` alone, so arrows stay crisp on the light basemap). The
    canvas draws each arrow image on demand through MapLibre's missing-image resolver, one per
    line color and theme.
  - Shared-track offsets (`2026-12-03`): `apps/web/scripts/generate-network.mjs`
    (`shared-track.mjs`) derives shared rail corridors from GTFS shapes, stitches junctions,
    orders lines to minimize crossings, and assigns symmetric centered `offset` values rendered
    via MapLibre `line-offset` with 1px gaps (`3px` pitch below zoom 11, `4px` above).
  - **Crowded trains** (built 2026-12-03, tuned on a weekday 8:15 am snapshot of 51 trains derived
    offline from the timetable, and verified live at weekday morning peak on 2026-12-03 across
    56–58 live trains alongside shared-track offsets with no retuning needed). The style and the
    tap test share one set of numbers in `apps/web/src/lib/map-style.ts`, so a tap hits exactly
    what's drawn:
    - **Lanes:** each arrow sits 7px to the right of the way it's heading, so trains going
      opposite ways on one track ride on either side of the stroke instead of on top of each
      other.
    - **Size:** arrows are 65% size across the whole network (zoom 9) and grow to full size at
      street level (zoom 13). The lane offset scales with them.
    - **On top:** the selected and followed trains draw above every other train. The 13px
      selection ring is part of the selected train's arrow image, so it stays on the arrow in
      its lane.
    - **Never hidden:** no train is dropped to make room. A missing train is worse than a
      crowded map.
  - **Disruptions and badges (`T-29`, [`docs/DISRUPTIONS.md`](DISRUPTIONS.md)):**
    - `bart-disruption-glow` draws a soft `--signal-attention` glow under delayed stretches.
    - `bart-disruption-ghost` cuts closed stretches out of `bart-lines` (`splitLinesForClosures`)
      and renders them as a 35% opacity dashed line.
    - `bart-disruption-chips` places one stretchable `--surface-2` label chip beside each marked
      stretch (`--border-strong` outline), hidden when crowded by station labels.
    - `bart-train-delays` shows a `+N` `--signal-attention` pill beside live-tracked trains 3+ min
      late.
    - `bart-elevator-badges` places a 14 px elevator-out circle + slash badge on the top-right
      corner of affected station circles (`always` visible).
- **Panel** (desktop `>= 768px`: collapsible and horizontally resizable side panel defaulting to
  `340px` [`280px` min, `480px` max] via right-edge drag handle or `←`/`→`, collapsing to a
  floating `<N> trains` pill at top-left so narrow desktop viewports stay clear; mobile `< 768px`: a
  bottom sheet inside the map area that snaps to `peek` 76px [the
  default, keeping ~85% of the map clear], `half` 42% of the map, or `full` so even fully open it
  stops at the header's bottom edge. The `peek` bar shows `<N> trains` plus quiet `Filter`, `Strip`, and `List` actions; tapping a train, `Filter`, `Strip`, or `List` raises to `half`, and deselecting drops back
  to `peek`. Drag anywhere near the handle or top header row (or flick up/down) and the full sheet
  content crossfades in dynamically as you drag, then locks to the target height on release; a tap
  on the handle or the keyboard steps through them. On phones the camera centers the network above
  the 76px `peek` bar).
  - Line filter chips and "47 trains running" (`count`).
  - A key under the count, `micro` `--text-2`: a `--text-1` train arrow pointing right ("Train and
    its direction"), a station ring ("Station"), plus swatches for "Delayed", "No service", and
    "Elevator out".
  - **"Show as list" (`List`) and "Line strip" (`Strip`, `T-42`) toggles:** list shows active trains in text; line strip draws a horizontally scrollable evenly-spaced linear schematic per rail line (derived from `MAP_LINE_STATION_ORDERS` in `map-geo.ts`, with both directions, headway gap tags, delay/held badges, and `T-29` disruption spans, with clickable trains and stations returning to map focus).
  - **Offline map summary (`T-23`, [`docs/OFFLINE.md`](OFFLINE.md) §4.6):** the panel footer shows compact saved-map status linking to `/settings#settings-offline-heading`, where the Save/Cancel/Remove control and iOS home-screen retention note live. Map tiles try the online archive first and fall back per tile to the saved zoom 0–14 extract without loading the file into RAM.
  - Privacy and Terms links at the bottom.
- **Train card** (when a train is selected):
  - The line tag and "Toward {headsign}".
  - "At {station}" or "Between {previous} and {next}".
  - "Next: {station} in 2 min, Platform 1".
  - The delay, if any.
  - When `realtime` is false (the OAK connector, the Antioch extension, or a train with no live
    update), "Scheduled time. BART has no live data for this train." in `small` `--text-2`.
  - An "Approximate position" note with the explanation: "BART doesn't publish train
    locations. Tidebound estimates them from schedules and live predictions."
  - "Follow train" (primary): the camera follows the train and the client subscribes with
    `train:subscribe`. The button changes to "Following", with a quiet "Stop following".
  - "Set stop alarm" (secondary): opens the stop-alarm card (§10.13).
- **Station card** (when a station circle or label is clicked):
  - Station name (`subheading`), rail line tags, compact `Save` / `Saved` toggle, and a close `×`
    button.
  - Quick links: `Timetable & details` (`/stations/[id]`) and `Plan from here` (`/plan?from=[id]`).
  - Live `DepartureBoard` (`embedded`), where clicking a departing train row switches directly to
    that train's card on the map.
- **Disruption card** (when a disruption chip or marked stretch is clicked):
  - Line tag, `disruptionLabel` heading, `"Since <time>"`, and a close `×` button.
  - Matched `AlertCard`s (when `alertIds` match), plus a `"See all alerts"` link to `/alerts`.
- **Selecting:** click or tap a train, station, or disruption mark to select it (on mobile `peek`,
  tapping any of them pops the bottom sheet up to `half`; on desktop, it expands the collapsed
  sidebar pill). Clicking the selected item again, or any empty part of the map, lets go of the
  selection (and stops following). Dragging the map never changes the selection.
  - Tap resolution priority: direct train arrow hit, then station text label hit, then disruption
    chip hit, then finger-reach (`16px`) train hit, then station circle / elevator badge hit, then
    marked disruption stretch hit. Trains hidden by the line filter can't be tapped.
  - When a tap lands on two or more trains, a small list opens just above the tap (below it
    near the top edge), clear of the desktop panel. It's `surface-1` with a hairline border,
    radius 12px, and 248px wide. It starts with "2 trains here" in `small` `--text-2`. Each
    row shows the line bar, "Toward {headsign}", and "Next {station}". Picking a row selects
    that train. A click on empty map, Escape, or moving the map closes the list without
    changing the selection. With nothing selected, the panel says "Select a train or station to see
    live info." in `small` `--text-2`.
- **URL state & SPA memory:** initial deep-link query params (`/map?train=<tripId>&station=<id>&line=yellow`, `/alerts?line=...`, `/plan?...`) hydrate on entry and strip cleanly via `window.history.replaceState` into in-memory SPA state (`page-state.ts`, persisting across in-app route swaps and resetting on hard reload). Keep `/map?sync=<code>` for shareable Sync map overlays.
- **Controls:** zoom +/− icon buttons pinned to the bottom-right corner of the map (the top
  right on phones, where the sheet covers the bottom). The map page is exactly one screen tall, advisory bar or not, so
  the map and its controls never run below the fold. Keep the OpenStreetMap attribution in
  `micro` `--text-3`: under the zoom buttons on desktop; on phones it rides 8px above the sheet's
  top-right edge and moves with it, and it hides while the sheet is fully open (the map is
  covered then, so there's nothing to credit).
- **Zoom range:** the furthest out a rider can zoom is the whole network beside the panel,
  recomputed on resize. The street extract is just big enough for that view on phones and 16:9
  screens; on wider screens the map zooms in slightly rather than show past the data. A
  visitor's browser fetches only the tiles on screen (about 330 KB for the first view), so the
  extract's size costs hosting storage, not visitors.

### 11.6 Alerts `/alerts`

- Title "Alerts" (shown inline in the `48px` mobile top bar below `768px`).
- **Line health strip (`T-39`):** compact tabular telemetry strip above the filters (from `deriveLineHealth` on `GET /v1/alerts`, or computed lazily offline via `offline-engine.ts`), listing each rail line's active train count, status (`On schedule`, `Scheduled`, `No trains running`, or discrepancy/delay summary such as `22m max gap (sched 10m), 3 delayed`), and toggling the line filter on click.
- **Desktop (`>= 768px`):** segmented control (All, Service, Elevators) mapped to `source`, inline
  line filter chips, and an optional station picker inside bordered `AlertCard` containers.
- **Mobile (`< 768px`):** a single compact top row with the `All | Service | Elevators` segmented
  control and a `Filter` button (showing the active count badge) that opens a `BottomSheet`
  ("Filter alerts") for lines and stations, followed by hairline-separated flat alert rows. Filters hydrate from query params into SPA memory (`page-state.ts`).
- Cards are sorted with service alerts first, then by most recent.
- "Checked at 5:41 pm" in `small` `--text-3`, taken from `snapshot`.
- Empty state: "No alerts right now."
- Below the active cards, separated by a top hairline divider, a lower-emphasis "Planned work"
  section lists upcoming work from BART's planned-advisory feeds (`planned` in `GET /v1/alerts`).
  Each item renders inside a recessed `--bg` card (quieter than active `surface-1` alerts) with any
  leading category prefix before a colon (e.g. **Single Tracking Alert:**, **Reduced service
  alert:**) auto-bolded (`splitAdvisoryTitle`), followed by `small` `--text-3` metadata
  ("Escalators, posted Nov 12") and an external-link icon opening bart.gov. It follows the All /
  Service / Elevators control (Elevators covers escalators too) but not the line or station
  filters, because BART's feeds don't say which lines or stations. It's hidden when empty.

### 11.7 System and legal pages

- `/settings` (theme Dark/Light/System, stop-alarm default lead time, saved stations reorder/undo, and offline street map download/cancel/remove) and `/notifications` (active & historical stop alarms, lead-time editor, mute/cancel controls, and push preferences).
- `/privacy` and `/terms`: drafted 2026-12-02 and checked against the live-wired code on
  2026-12-03 (what the browser stores, what each request and socket subscription sends, what
  a sync holds); the maintainer approves them before launch. Both are required before launch
  (PLAN §3). Title in
  `title`, "Last updated" date in `small` `--text-3`, body at 68ch. Keep them in step with
  the code: a new `localStorage` key, server field, or third-party request means a Privacy
  edit.
- 404: `404` in `numeric-xl`, `"This page doesn't exist."`, a primary `"Go home"` button, and links to Departures, Plan a trip, and Live map.
- Expired or unknown sync code: "That code doesn't exist or has expired. Codes last 4 hours.",
  then the join panel.

## 12. Accessibility

- All text pairs meet WCAG AA in **both themes**, using the contrast numbers in §4.
  `--text-3` never sits on `surface-3`. Line graphics reach 3:1 in the light theme through
  `--line-casing`.
- Signals use shape and words as well as color (§4).
- Live regions announce sync status and freshness transitions. Board ticks are **not**
  announced, because that would be noise.
- Countdowns have full labels, for example `aria-label="Richmond train in 4 minutes, platform
2"`.
- The map has a text list alternative (§11.5). Every train and station is reachable by
  keyboard.
- Focus rings stay visible on every focusable element. Touch targets are at least 44px.
- Pages zoom to 200% without horizontal scroll (the map excepted). Reduced motion follows §8D.

## 13. Build notes

- **`packages/bart-ui`** holds only platform-neutral pieces, so the Expo app can reuse them:
  - `tokens.css` and `tokens.ts` (§4–8).
  - `copy.ts`: the disclaimer constant, the sync reason strings, and the glossary.
  - `assets/`: the logo SVGs (§3).

  React DOM components live in `apps/web`.

- **Fonts:** Manrope (`--font-sans`) and JetBrains Mono (`--font-mono`) load through
  `next/font/google` in the root layout.
- **Themes:** the inline `<head>` script from §4 "Themes" runs before hydration. Put
  `suppressHydrationWarning` on `<html>` because the attribute is set before React loads.
- **Styling:** CSS Modules or Tailwind v4, mapped to the CSS variables; the builder's choice.
  Don't use any component kit's default theme. Radix or React Aria primitives (Dialog,
  Popover, Combobox) are fine once restyled.
- **Icons:** `lucide-react` at 20px with a 1.5 stroke, only where this spec names one.
- **Motion:** `motion` (motion.dev), plus CSS transitions.
- **Home network SVG:** a build-time script in `apps/web` simplifies `bart-data` shapes
  (Douglas–Peucker, roughly 1–2 KB per line) and writes the SVG paths. Never ship
  `shapes.json` to the home page. Use the same projection for the live train arrows.
- **Map:** `maplibre-gl` 6 plus `pmtiles`, with the style built in code
  (`apps/web/src/lib/map-style.ts`) and no external style URL.
  - **Style:** the `@protomaps/basemaps` layers, filtered to land, water, roads, and labels
    and recolored with the tokens in §11.5, with BART lines, stations, and trains on top. The
    canvas rebuilds the whole style on every change and lets MapLibre diff it.
  - **Tiles:** cut the Bay Area extract from a Protomaps daily build with the `pmtiles
extract` CLI (the command is in `apps/web/README.md`) into
    `apps/web/public/map/bay-area.pmtiles`. The file is gitignored (195 MB), so it's uploaded
    to the host separately.
  - **Worker:** MapLibre 6 loads its worker from a URL next to its own module, which bundling
    breaks. `apps/web/scripts/copy-map-worker.mjs` copies it into `public/map` on dev and
    build.
  - **Refresh:** a few times a year is plenty, since streets change slowly.
- **Realtime:** one `socket.io` connection per tab, subscribed on `/sync/[code]` and while
  following a train. Boards and alerts poll REST every 10s and 60s.
- **Countdowns:** one shared one-second ticker, not a timer per row.
- **Visual review instead of Figma:** Playwright captures home, plan, departures (including
  edit mode), stations, map, alerts, the four link-preview images, and sync in each state (`WAITING`, `SYNC_OK`, `ADJUSTED`, `BROKEN`, from fixtures) at 390px
  and 1440px, in both themes. The maintainer reviews those screenshots.

## 14. Banned (quick reference)

- BART's logo, roundel-like shapes, the official map graphic, or anything else that implies the
  app is official.
- Gradients and glows (except map disruption highlights), drop shadows, blur or
  glassmorphism, and decorative translucency.
- Icon-card grids and grids of identical cards.
- All-caps labels, tracked-out eyebrows, decorative monospace prose.
- "A · B · C" meta strings, "→" in buttons or links, emoji, exclamation marks.
- Pulsing or looping animation, skeleton shimmer, parallax, bounce.
- Line colors used for anything except their line, and text on line-color fills.
- Brand blue and yellow outside the logo.
- A marketing hero on `/`.
- The colored logo directly on a light ground (use the app-icon tile or the mono mark).

## 15. Changes from the first component proposal

The first proposal covered pages for sync, plan, departures, stations, map, and alerts, plus
eight components. Most of it stands. The changes:

| Proposed                                                       | Changed to                                                                                           | Why                                                                                                |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Figma file and plugin                                          | Design in code, review via Playwright screenshots                                                    | Maintainer decision, 2026-12-02                                                                    |
| Line badge                                                     | Line tag: a color bar plus the name in `--text-1`, never text on a color fill                        | BART's `textColor` pairs fail contrast; also keeps the motif                                       |
| (no home page)                                                 | `/` with a live-network hero, line-status strip, and feature tabs                                    | The Vercel and Tailscale layout the maintainer asked for, and the landing spot for r/bart visitors |
| Freshness pill always shows "Updated 4s ago"                   | "Live" when fresh, the age after 15s, "Data 1 min old" when stale; the dot brightens once per update | Less noise, and no pulsing                                                                         |
| Sync create form shows origin, destination or hub, and padding | Hub and buffer move under "More options" with defaults                                               | Most people only need their own station                                                            |
| Planning trigger unspecified                                   | The joiner's client plans automatically (confirmed 2026-12-02)                                       | Saves a tap and a "who presses Plan?" question                                                     |
| Share code `K7P4M2`                                            | Shown as "K7P 4M2"; input accepts any form or the link                                               | Easier to read aloud                                                                               |
| Sync status banner                                             | Banner, merge diagram, changed-value underline, and silent small adjustments                         | PLAN §8: "without alarming or spamming riders"                                                     |
| Departures board                                               | Grouped by platform                                                                                  | Matches where the rider stands                                                                     |
| (not covered)                                                  | Bus-bridge treatment, legal pages, 404 and expired-code pages, loading, empty, and stale states      | Data quirks and launch exit criteria                                                               |
| (not covered)                                                  | Link previews, saved-station editing, and a `/stations` list (added 2026-12-02)                      | Sync links spread by text; riders need to unsave and browse                                        |

## 16. Open questions for the maintainer

Every design question was answered on 2026-12-02:

- the home headline (§11.1)
- the light theme (§4)
- the logo SVGs (§3)
- the four promises (§1)
- auto-plan on join (§11.2)
- the web stop alarm (§10.13)
- a self-hosted street map (§11.5)

**Still open, outside design:** where to host the map tile file. Decide it together with the
web and backend hosts (PLAN §8 "Deploy").
