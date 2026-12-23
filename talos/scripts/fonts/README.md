# Stable font shards

All three apps use shared CJK font shards at immutable resource URLs:
`<assetsHost>/assets/fonts/shards/v1/<content-hashed file>`. App builds contain
a copy of these resources; the task runner also composes them into the
artifact's shared root. App-only publication requires a full published baseline
containing the same shards. Publishers preserve historical shard URLs.

## Generate and validate

From `talos`:

```sh
pnpm data fonts
node scripts/fonts/catalog.mjs
```

Generation requires `fonttools`, `brotli`, and the private originals under
`src/assets/fonts_original`. The catalog command synchronizes and verifies
`.cache/font-shards/v1/` during `pnpm data fonts` and build preparation. It skips
shard generation when the tiers, generator inputs, and generated index match
the last verified snapshot.
With existing artifacts and no originals, it still verifies the file hashes
and UI coverage. Source-only CI builds omit private fonts and use fallbacks.

The current catalogs determine the four tiers in each region.

1. `base` is one shard per face containing printable ASCII and the ICU literal
   UI characters from the main, Intel, and User Hub catalogs. All in-cmap UI
   glyphs must be in this shard. ICU argument names and selectors are excluded.
2. `labels` contains the remaining NFC-normalized game and region names from
   the main and Intel catalogs.
3. `reading` contains the remaining archive text glyphs, ordered by document
   frequency and co-occurrence. Partial checkouts without an archive locale
   directory use the corresponding checked-in reading seed. Harmony supplies
   this tier in CN/HK, and UD supplies it in JP.
4. `full*` covers the remaining cmap, including reading glyphs in CN/HK UD
   faces. Bucket boundaries come from the original UD weight union or Harmony
   cmap, before removing semantic glyphs. Packing targets 1,024 glyphs with a
   512-glyph minimum and 1,536-glyph ceiling before subtraction. Empty buckets
   disappear and small residual buckets keep their IDs.

`layout-v1.json` pins the font source SHA-256 digests, version, packing
parameters, and archive fallback seed. A source font change requires a
deliberate layout/version update. Generation never writes the tracked layout.
For diagnostics, use `python3 scripts/fonts/generate.py --output <directory>`
with optional `--face` and `--limit`. The generator computes current tiers by
default or accepts them as JSON via `--tiers`. It schedules missing shards in
small batches, using up to 12 workers based on the available CPUs. Use `-j 1`
for serial generation or `-j N` to set a different worker limit.

Each shard cache entry includes the source digest, encoder digest and
subsetting configuration, fontTools and Brotli versions, and sorted codepoints.
Cached WOFF2 bytes are verified and unchanged shards keep their URLs. Adding a
UI character from fixed `full*` buckets changes only `base` and its donor
`full*` bucket for each affected face. Promotions from `labels` or `reading`
can also repack those semantic shards. Older hashed files remain available for
historical releases. The build emits only the current manifest and referenced
shards.
Manifest parts share one interned coverage map for both selection and
`unicode-range`. Older manifests with a redundant `range` field remain readable.

## Private seed

`pnpm data fonts` and `pnpm build` automatically look for a seed under
`originData/font-shard-seeds/v1/<fontTools>_<Brotli>/` when generating shards.
The generator checks the local cache first, then validates each seed shard
against the current original font, glyphs, encoder, and content hash. Missing,
damaged, or outdated shards fall back to encoding. Seed recovery requires the
original fonts and the Python toolchain.

To prepare a seed from a machine with private assets, run from `talos` with
the same `python3` the build uses.

```sh
toolchain=$(python3 -c 'import fontTools, brotli; print(fontTools.__version__, brotli.__version__, sep="_")')
python3 scripts/fonts/generate.py --seed .cache/font-shards/v1 \
  --output "originData/font-shard-seeds/v1/$toolchain"
```

Distribute `originData/font-shard-seeds/` with the private assets and copy it
to the same location on the new checkout. Include the hidden `.<region>-<face>.json`
files and their WOFF2 files. Git ignores the seed directory. Build output is
assembled from the current verified manifests in `.cache/font-shards/v1/`.

## Runtime contract

The shared Vite plugin translates the existing CJK `font-family` entries into
region variables while preserving preceding Latin faces and the family order. It
leaves `@font-face` definitions intact. Main boot and each app's existing locale
initialization reuse an early HTML module that starts the build-time shell
requests independently of application startup. Its metadata is a generated
module dependency in dev and production, so it does not depend on Vite's client
installing globals first. Initial locale setup waits for the shell before
rendering the app.
`requirements.mjs` derives each app's base shard requirements from its full UI
catalog and its shared copy. Shell faces are explicit per app.
The main map preloads its target region's selector/binder
names and both zoom label sets through `preloadMapFonts(regionKey)`.

`prepareFonts(selection, alias)` loads every selected face without registering
it. An explicit owner registers the complete set and enables its aliases in one
task. Each document shares one reference-counted native face per locale, face
and immutable shard, including pending loads. Overlapping owner selections do
not decode the same WOFF2 twice, and a small owner does not wait for unrelated
parts of a larger selection. Up to 24 idle shards stay warm for repeat visits.
Text updates keep the previous complete aliases until the new selection is
ready. Interactive language changes commit as soon as the catalogs are ready,
while target fonts load in parallel. The document language observer joins an
existing transition to the same region. The critical owners switch aliases
together after their new shards load, then background owners and localized
content reconcile against the new region. Superseded requests cannot install
their aliases. Font failures retain the previous aliases or system fallback
and leave the selected catalog active, retrying the pending target on later
owner updates, mounts, or explicit language re-selection.
Fonts load directly from immutable URLs through the browser's
font pipeline and resource cache, without retaining source buffers in JavaScript.

`useFontRegion(runs)` attaches to an existing component element. Supply actual
formatted data and the ordered CJK faces declared by that component, including
pseudo-element text. Ref detachment releases ownership. Static UI for its faces
is included automatically. Modals, archive bodies, ID cards and translation
annotations declare their data; tooltips register on opening. Fonts preserve
existing Latin precedence and unsupported glyphs retain the original fallback.
Body font declarations also bind at explicit owners to isolate inherited text.
`preloadFontRuns` uses the same native shard cache for intent-driven warmup;
`registerFontRegion(...).ready` allows non-React owners such as map labels to
finish preparation before they insert new text. Map label panes own both site
and subregion text, so normal pan/zoom does not discover additional glyphs.
Mark catalog-derived runs with `localized: 'ui'` or `'game'`: target-language
requirements come from build metadata, rather than downloading fonts for old
translations that will be replaced. User text remains part of each target demand.
The fixed `Lang Origin` face remains outside the regional aliases and is warmed
when the language component mounts, including while its dialog is closed.
Standalone language dialogs commit their app catalog with the shared catalog.
The locale stores remain independent.

There is no DOM text traversal, computed-style/geometry inspection or scroll,
image-load or animation listener in the font loader. A single attribute observer
tracks document language, including picture-in-picture. Virtualized components
request fonts when mounted. `fontregionchange` announces atomic activation for
existing overflow measurements.

## Regression checks

```sh
pnpm exec vitest run src/locale/fontShards.spec.ts
node --test scripts/fonts/fonts.spec.mjs scripts/tasks.spec.mjs
python3 -m unittest discover -s scripts/fonts -p '*_test.py'
node scripts/fonts/browser.mjs
node scripts/fonts/ui-browser.mjs
```

The browser harness requires Playwright with Chromium, Firefox and WebKit
installed and resolvable (an existing tool runtime can be supplied via
`NODE_PATH`). It starts its own loopback server, uses actual generated fonts,
and records results to `.cache/font-browser/results.json`. It checks delayed
responses, failure/retry, language races, explicit mount demand without scroll scanning and cleanup.
The UI check uses the actual app and Chromium's platform-font inspection to
verify SC/HK/JP sidebar faces, Medium labels, and unchanged `Lang Origin` glyphs.
It records first-frame catalog and native font upgrade timings at 10 Mbps and
70 ms latency with delayed HK/JP font responses. It checks superseded requests,
page reloads, and frames containing pending font aliases. Both harnesses isolate their Vite
dependency caches from the development server; outputs remain under `.cache`.

World serves content-hashed fonts from its own origin. With the originals
present, its build uses a separate `.cache/world-fonts/v1/` index and a single
base shard per face. It includes the viewer controls, language picker, shared
UI and the localized region names and abbreviations. Without originals, a
verified shared cache can supply the broader UI and label shards. The same
locking, invalidation and file verification apply to both caches.
