# Local World development

Use this guide to provision game inputs, run local previews and validate World
integration. For changes
to World's solver package, follow the [v1/v2 checks](../packages/ganglia/AGENTS.md).

## Prepare the workspace

Use Node 26, the package manager pinned by `talos/package.json`, and a WebGPU-capable
browser for World. Install dependencies once from `talos`.

```sh
export TALOS=/absolute/path/Atlos/talos
export NOCLIP="$TALOS/integrations/noclip/source"
export LOCAL="$TALOS/../.local"
export DATA="$LOCAL/data"
export CLIENT="$DATA/client"
export GAME_CONFIG="$LOCAL/config/endfield.local.json"
mkdir -p "$DATA/packages" "$DATA/releases" "$DATA/routing" "$LOCAL/config"
cd "$TALOS"
test -e config/config.json || cp config/config.template.json config/config.json
test -e config/config.r2.json || cp config/config.r2.template.json config/config.r2.json
pnpm install --frozen-lockfile
pnpm data prepare
```

Provision the [local frontend assets](local-assets.md) for the Talos workspace.
Keep private configuration, game assets and evidence under ignored `.local/`,
or select verified external paths. Preserve dataset provenance and hard links
when relocating inputs.

For adapter or renderer edits, read the
[noclip integration workflow](../integrations/noclip/README.md).

## Select a local World build

World and Ganglia use the same `3d-data-builder` workspace. The command directories forward to its World and Ganglia entry points. Both use
`GANGLIA_HOME` or the checkout's `.local/ganglia` directory. Register a given
PC installation once. Use the exact build ID if a version is ambiguous.

```sh
cd "$TALOS"
pnpm --dir packages/ganglia-data client add "$GAME" --config "$GAME_CONFIG"
cd packages/world-data
pnpm status
pnpm plan --game "$GAME" --target texture --asset "$TEXTURE_ID" --max-texture-size 256
pnpm build --game "$GAME" --target pack --scene map01
pnpm build --game "$GAME" --target preview --scene map01 --map "$MAP"
pnpm serve --game "$GAME" --scene map01
```

Set `GAME` to the client version, `TEXTURE_ID` to an address the packer's
texture command can resolve, and `MAP` to an absolute path to a local JSON
descriptor. The descriptor records the **matching** client and map revision.
For example, for a source tree under `map-snapshot/talos` next to the descriptor:

```json
{
  "source": { "buildGuid": "<build GUID>", "contentHash": "<manifest hash>" },
  "root": "./map-snapshot/talos",
  "revision": "<map commit>",
  "coverage": "development",
  "positions": {
    "123": { "scene": "map01", "level": "map01_lv001", "position": [12, 34, 56] }
  }
}
```

The map tree must contain the region table, every listed marker partition,
marker types and manual overrides under `src/data`. Use `"coverage": "complete"`
only for a complete export of the exact build. Only that input can produce
`--scene all`. Use `aliases` to map old marker IDs to canonical IDs. For a
historical map provide the converted `positions` for corrections and manual
bosses, including the owning levels. Omit the example ID. When the checked-out
coordinate profiles are known to apply, `"locator": "workspace"` selects them.
The current Talos root uses its own aliases and coordinate profiles by default.
Data snapshots cannot supply executable code.

Use `plan` with the same arguments as `build` to inspect prerequisites and
extra space before writing. The budget allows for input copies. Linked stages
share immutable files, so their logical sizes cannot be added to measure disk use.
A texture request does not discover visible assets. A pack with `--level`,
`--bounds=xmin,xmax,zmin,zmax` or `--no-assets` is for inspection only.

- Select one or more comma-separated scenes. Use `--packages DIR` to import
  existing complete native scene directories. The `catalog`, `navigation` and
  `preview` targets can also start at `--from DIR`, a pinned native release
  directory at or before the requested stage. To use a self-contained v7
  preview, import it with `--target preview --from DIR`.
- Use `--points IDS` or `--subregions IDS` with a preview build to refresh
  camera checkpoints. Assembly covers the entire selection. A route file
  passed to `--arrivals` must match the navigation release. Preview defaults
  retain native textures. Supply prepared `--colours`, `--surfaces` and
  `--probes` roots, or use `--colour-profile`, `--surface-profile` and
  `--convert-probes` with the Python environment described below.
- Use `--target delivery --input-key KEY` with the preview key, or `--from DIR`
  with a verified preview. For a named edition add `--scene NAME --mount REGION/vN`.
  Use `--flatten-layers` for editions intended for repacking. Combine them with
  `--target delivery --edition DIR --edition DIR --mount Shared/vN`. Use the
  printed `WORLD_DELIVERY_DIRECTORY` with the frontend build. Development
  selections cannot stand in for a complete remote inventory.
- Use `open --key KEY --deep` to hash a result. `serve` holds its selection
  until stopped. Supply the printed `VITE_WORLD_CATALOG_URL` to both apps.
  The default port is 5199. Explicit paths and external hosts remain usable.
  `clean` previews removal of unused World outputs. Pass `--apply` to perform it.
  Add `--json` to any command for structured output and use `pnpm -s` in pipes.

Guide paths and overview focus hints are independent, prepared frontend
inputs. Refresh guides from the matching Layers behavior tables and unpacked
levels, and overview hints from the matching releases and browser samples
using the procedures below. Ordinary preparation never starts a browser or
rewrites these checked-in files.

## Prepare client inputs

Use one complete PC client build, including `GameAssembly.dll`,
`Endfield_Data/il2cpp_data/Metadata/global-metadata.dat` and VFS catalogs/chunks
under `StreamingAssets/VFS` (plus matching `Persistent/VFS` updates when present).
Retain the archive directory layout. Missing chunks are missing input.

For selective downloads from matching launcher metadata, follow the
[download instructions](../scripts/noclip-download.md). The exporter reads
VFS directly; a separate bundle dump is unnecessary.

Initialize the private config using compatible local key sources:

```sh
cd "$NOCLIP"
node packages/cli/src/cli.ts init --game "$CLIENT" \
  --keys-from /absolute/path/Endfield-map-extractor \
  --keys-from /absolute/path/AnimeStudio \
  --config "$GAME_CONFIG"
```

Resolve key, file and build errors before exporting. Use `pnpm ef init --help` from Talos for accepted inputs.

## Export and verify a release

Use the workspace CLI. A full OEM catalog requires all seven complete scenes;
`--level`, `--bounds` and `--no-assets` produce incomplete inputs for this workflow.

```sh
cd "$NOCLIP"
for scene in map01 map02 indie_dg005 indie_dg007 indie_dg016 base01_lv001 dung01_wrdg001; do
  node apps/noclip/packer/src/cli.ts pack "$scene" --config "$GAME_CONFIG" \
    -o "$DATA/packages/$scene" || break
done
node apps/noclip/packer/src/cli.ts oem --config "$GAME_CONFIG" --atlos "$TALOS" \
  --packages "$DATA/packages" -o "$DATA/releases"
```

Stop on a failed pack and fetch missing inputs before attempting `oem`. It emits
an immutable content-derived release directory. Set `RELEASE_ID` to that exact
directory name, then verify it:

```sh
export RELEASE_ID=REPLACE_WITH_EXPORTED_RELEASE_ID
node apps/noclip/packer/src/cli.ts oem-check "$DATA/releases/$RELEASE_ID"
```

## Build a preview from a verified native release

Keep the native archives immutable, especially when they share storage with
OEM-Baker. The preview path hard-links the originals, including every BC texture
level and the full geometry. It adds a smaller startup archive, progressive
simulation groups, and completed-profile point views. Run it on the same
filesystem as the originals. It needs no game install or route inputs.

```sh
cd "$NOCLIP"
export NATIVE="$DATA/releases/$RELEASE_ID"
export POSES="$LOCAL/poses/$RELEASE_ID"
node apps/noclip/packer/src/cli.ts oem-views "$NATIVE" --preview \
  --cache "$POSES" -o "$DATA/releases"
```

An interrupted bake resumes from its verified camera checkpoints. With
`--scenes`, `--subregions` or `--points`, only the matching checkpoints are
written. Parallel workers must own disjoint scene/subregion pairs. Run the
unfiltered command once to assemble the release. Set `RELEASE_ID` to its new
ID and run `oem-check` on that directory. Confirm the number of indexed points
and views matches the source. A fallback camera can still have an obstruction.
When the standard bearings are blocked, the offline preview pass tries finer
headings at 10, 12 and 15 metres before using an environment view. To refresh
old fallback checkpoints, use `--preview --rebuild --points <ids>` before
assembling the release. Existing clear views need no extra search.
Configure World and its opener to use the same release.

### Optional AVIF base colour

Keep the verified native input and its pose checkpoints. Use Python 3.12
and a fresh directory on the release filesystem. After an interruption
resume with the remaining scenes.

```sh
cd "$NOCLIP"
export PROFILE=compact
export COLOURS="$LOCAL/colour-layers/$RELEASE_ID/$PROFILE"
python3.12 -m venv "$LOCAL/colour-env"
"$LOCAL/colour-env/bin/python3" -m pip install numpy==2.5.5 Pillow==11.3.0 pillow-avif-plugin==1.6.0
for scene in map01 map02 base01_lv001 indie_dg005 indie_dg007 indie_dg016 dung01_wrdg001; do
  PATH="$LOCAL/colour-env/bin:$PATH" node "$TALOS"/packages/3d-data-builder/src/packer/prepare-colours.ts \
    "$NATIVE/packages/$scene" "$COLOURS/$scene" "$PROFILE" || break
done
node apps/noclip/packer/src/cli.ts oem-views "$NATIVE" --preview --colours "$COLOURS" \
  --cache "$POSES" -o "$DATA/releases"
```

Run `oem-check` on the new ID. The extra archive uses the same range service
as native shards. Keep the original assets for fallback. The original core
digest binds each layer and the boot digest covers the added index and archive
identity. Conversion never changes the native core, geometry or the pose keys.

Choose the profile before encoding. Keep each profile in a separate directory.

| Profile | Eligible sRGB colour | AVIF quality | Minimum saving per texture |
| --- | --- | --- | --- |
| `balanced` (default) | Opaque base colour | 78 | 20% |
| `compact` | Also cutout and lit decal base colour, cloud and planet colour | 48, retry at 62 and 78 | 35% |
| `lean` | Same candidate set as compact, with unused alpha removed on plain opaque base-only materials | 32, retry at 48, 62 and 78 | 35% |

All profiles preserve dimensions and authored mip levels. RGB uses 4:4:4 and
alpha uses a lossless Zstd plane. Lean fills unused alpha with 255 only when
every material use agrees and the texture is not a sky map. The affected
texture ids are listed in `errors.json`. Alpha used for cutouts or metallic
response stays intact. A high-error piece can retry independently. If any
level of at least 4096 pixels still exceeds the RGB mean squared error limit
(25 balanced, 64 compact, 100 lean), the whole
texture stays native. Material maps must be BC7 sRGB with multiple pieces and
a longest side up to 2048. Sky panoramas can use one piece up to 4096 × 2048.
Shared pieces and conflicting material slots are excluded.

Each `errors.json` records selected piece qualities and the absolute RGB channel
error histogram across all accepted levels, including small levels. Compare
the final shaded frames too. Converted textures use RGBA8 on the GPU. Check
residency, evictions and frame times on different flight paths before choosing
a release. An archive-size reduction alone cannot predict bytes transferred.

### Optional AVIF material and reflection layers

These experimental switches are independent. Omit `--colours` to keep native
base colour, sky and cutout alpha. To compare against Compact, add
`--colours "$COLOURS"` using the existing compact directory from the same
native release. Lean is retained only for reproducing the colour experiment.
Use the Python environment above and new output directories for each build.

```sh
cd "$NOCLIP"
export PROFILE=planes
export SURFACES="$LOCAL/surfaces/$RELEASE_ID/$PROFILE"
export PROBES="$LOCAL/probes/$RELEASE_ID"
for scene in map01 map02 base01_lv001 indie_dg005 indie_dg007 indie_dg016 dung01_wrdg001; do
  PATH="$LOCAL/colour-env/bin:$PATH" node "$TALOS"/packages/3d-data-builder/src/packer/prepare-colours.ts \
    "$NATIVE/packages/$scene" "$SURFACES/$scene" "$PROFILE" || break
  PATH="$LOCAL/colour-env/bin:$PATH" node "$TALOS"/packages/3d-data-builder/src/packer/prepare-probes.ts \
    "$NATIVE/packages/$scene" "$PROBES/$scene" || break
done
node apps/noclip/packer/src/cli.ts oem-views "$NATIVE" --preview \
  --surfaces "$SURFACES" --probes "$PROBES" --cache "$POSES" -o "$DATA/releases"
```

Run `oem-check` on the resulting release. Both material profiles retain
dimensions, authored levels and constant channels. They only process
linear BC7 normals and masks on eligible opaque or cutout Lit materials.
Each accepted texture saves at least 35% of its original stored bytes.
Terrain normals qualify as a single array independently of terrain colour
and height. Water maps and normals used for alpha testing stay native.

- `planes` checks each mip separately, including 1×1. All references must
  agree before reducing a coverage mask to R8. A three-channel mask uses
  separate RGB planes and a constant fourth component. Other eligible
  maps keep all four channels. The per-plane mean squared error limit
  is 16 for red-only masks and 36 for the other maps. Check local colour
  differences in lit surfaces as well as the whole-frame score.
- `surfaces` keeps all four channels and checks the error limit of 36
  for levels of 4096 pixels or more. Its histogram also includes the
  smaller levels.

The probe layer stores all six faces and every original prefiltered mip of
each BC6H cube in a scene. It uses Q86 log RGB, with raw log bytes for the
smallest levels. Inspect saturated highlights and glossy surfaces. Neither
the 8-bit log transform nor RGB9E5 preserves every HDR colour. Converted
material and probe texels take four bytes each on the GPU except for R8
coverage, which takes one. Omit `--probes` to keep the original BC6H
reflections. Measure peak
residency and frame times during free flight. Unsupported AVIF decoding
falls back to the original tables at startup. Retain all native archives
and account for the additional disk space of each transport layer.

### Optional shared web archives

Use a separate output root on the same filesystem. The input must be a
complete verified `oem-views --preview` release. This packaging step pools
identical stored asset bytes by SHA-256 across scenes. Each shared shard
is at most 256 MiB. It rebuilds the tables and binds the existing poses
to the new generation without modifying the original checkpoints.

```sh
node apps/noclip/packer/src/cli.ts oem-web "$DATA/releases/$PREVIEW_ID" -o "$LOCAL/web-releases"
node apps/noclip/packer/src/cli.ts oem-check "$LOCAL/web-releases/$WEB_ID"
```

Set `WEB_ID` from the first command's output. Serve the complete directory,
including `packages/shared/`, with the matching World build. A flattened
release containing AVIF requires AVIF decoding, even on a full-core read.
Keep the ordinary preview when native fallback is needed. Test byte ranges,
cache eligibility, cross-scene reuse and first-open request counts on the
actual serving path before choosing this option.

### Immutable CDN shards

Use the verified preview or shared web release as input. From `talos/`, generate a
private plan in a fresh directory without duplicating the large archives:

```sh
node scripts/world-cdn.mjs "$DATA/releases/$PREVIEW_ID" --out "$LOCAL/world-range"
node --test scripts/world-cdn.test.mjs integrations/noclip/source/apps/noclip/viewer/src/package/package-source.test.ts
node scripts/verify-world-edge.mjs
```

The default Range profile caps each shard at 192 MiB (201,326,592 bytes)
for direct R2 uploads. To stage just Dijiang, run
`node scripts/world-cdn.mjs "$DATA/releases/$PREVIEW_ID" --scene base01_lv001 --out "$LOCAL/world-dijiang" --materialize`.
This still checks the complete source release. The new catalog, point partitions
and navigation share a separate release ID. Only the selected packages and the
objects they reference go into the delivery. Omit `--scene` for the full release.

For scenes whose target browsers can decode the existing AVIF layers,
add `--flatten-layers` to the command with `--scene` and `--materialize`.
The packer projects the catalog before pooling assets across selected scenes.
It keeps the existing layer payloads and
omits the native fallback for textures covered by them. It also tries denser
Zstd frames on already compressed textures, accepting only smaller frames
that decompress to the same bytes. The receipt lists scenes requiring AVIF
in `avifRequired`. Omit the flag to keep the original fallback. The source
preview is unchanged in either case.

For an optional smaller Valley IV edition, use `--scene map01 --flatten-layers
--compact-materials --mount Valley_4/v2 --materialize` with a fresh output directory.
This limits ordinary opaque material maps to their authored 1024-pixel mip where
available. The removed levels are absent even at the highest texture setting. No
retained colour data is transcoded. A texture also used for a cutout, an emissive
surface, a decal or weather keeps its full resolution. To retain the full material
resolution, omit `--compact-materials` and select a different edition.

For Wuling, `--flatten-layers` also trims unused 2D textures in `map02`,
`indie_dg005`, `indie_dg007` and `indie_dg016`. The packer protects every
integer reference in the material table and the texture indices used by
the environment, water and cloth. It skips packages with binary animation
streams. Only unshared high mips above an existing 256-pixel level are
eligible. Retained levels keep their encoding and blob IDs. The viewer
can still request every mip of a referenced material. Recheck the reference
sources before enabling this optimization on a new package format.

For an existing materialized, flattened Range edition, the packer can instead
read the private receipt and its complete public tree. Choose a fresh destination
and a new edition of the same region. For example, given the original Valley IV
v3 staging directory, run this from `talos/` with the workspace packer installed.

```sh
node scripts/world-cdn.mjs "$LOCAL/valley-v3" --repack --mount Valley_4/v4 --out "$LOCAL/valley-v4"
```

The repack validates the source, reconstructs the web release in scratch
storage and emits materialized 192 MiB shards. It groups small mip levels and
geometry by their use at baked points and nearby views. Those samples determine
ordering only. Packages keep the same point coverage and can still load views
outside the samples. The viewer decodes the new BC7 and probe layouts back to
the original bytes. The packer accepts a smaller member only after verifying
its reconstruction, including trials read from an optional private
`--block-cache DIR` keyed by the SHA-256 of the encoded input. Legacy map01
and base01_lv001 packages can lose unreferenced detail above 128 pixels.
The earlier reference checks also protect texture pieces in baked focus lists.
Repacking cannot recover levels already absent in the input.

To pool several materialized regional editions, pass their staging roots
in navigation order and choose a fresh `Shared/vN` mount. All inputs must
come from the same game build with v7 completed views, disjoint scene IDs,
point IDs and subregions. The packer preserves each route's actual region.

```sh
node scripts/world-cdn.mjs "$LOCAL/valley-v4" "$LOCAL/dijiang-v3" "$LOCAL/wuling-v2" \
  --repack --mount Shared/v2 --out "$LOCAL/shared-v2" --block-cache "$LOCAL/blocks"
```

The common geometry and texture archives contain one copy of each stored
member. Grouping these members by likely use avoids splitting a cold view
across every combination of owners. A scene may reference only some members
of a shared archive. Boot layout v2 lists such archives in `sparse` and
keeps their original byte offsets. Other records retain the v1 dense rank
encoding. Build and ship the matching viewer with these archives. Check
both boot and full-core offsets and compare the decoded payloads before
switching. A smaller total archive size does not predict cold transfer.

For a single shared mount, set `VITE_WORLD_CATALOG_URL` to its HTTPS
`index.json`, `WORLD_DELIVERY_DIRECTORY` to the staging root and
`WORLD_ADDITIONAL_DELIVERIES` to `[]` for both build and deploy. The
verified point table is embedded in the build. Keep previous mounts through
verification. Before retiring them, compare the live viewer and point-entry
URLs with the new catalog. The ORG point controls still read `index.json`
from Dijiang/v2, Valley_4/v3 and Wuling/v1. Preserve those small catalogs
while they are referenced. Check their point IDs and areas against the
shared catalog. Dry-run an explicit removal list checked against the release
receipts, then verify the retained objects and open real points after removal.
Older tabs may need to reload. Restoring a retired viewer requires restoring
its assets first.

Only the materialized objects survive this step. The intermediate web release
is temporary. Use the original preview to change source texture policy.
Compare the resulting receipt's total bytes separately from cold transfer,
GPU texture residency and frame timing on the same route.

For a smaller proxy upload budget, use
`--target-kib 97280` for 95 MiB shards. The
[Free proxy upload and cache limits](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
are independent. A [small range](https://developers.cloudflare.com/cache/reference/range-requests/)
still needs a cacheable complete object. Use `--mode parts` only to compare
whole-object GETs on hosts without Range support. Small objects can multiply
requests and delay startup.

For staging, use a new output directory with `--materialize` and allow space
for the payload reported by the plan. Wait for the completed receipt. Only
`public/` contains public objects. Keep the plan and receipt private.
The original release stays intact. For multi-region builds, the verified
catalogs are bundled into World with delta-coded point IDs, grouped by
partition and scene. This removes a launch round trip. An edition without a
complete numeric point-to-scene mapping uses its original catalog URL.
Keep publishing each catalog for other consumers and rollback.
Serve metadata with its recorded content
type and Brotli encoding, binary shards with identity encoding, and both with
their exact lengths. Apply the plan's immutable cache policy only to successful
responses. Allow GET, HEAD and Range preflight from the intended origins.
Expose Content-Range, Content-Length, Content-Encoding, ETag and CF-Cache-Status.
Adjacent reads can include short alignment gaps. More distant reads within
one shard share a multipart request without transferring the intervening bytes.
Compare requested ranges and transferred bytes as well as HTTP request counts.
Verify single and multipart 206 responses or bounded single-range fallback,
then check actual edge hits and origin bytes separately from the local fixture.

For a sharded build, set `WORLD_DELIVERY_DIRECTORY` to the plan directory and
`VITE_WORLD_CATALOG_URL` to the URL ending in the receipt's catalog path.
Use that same URL for the main site. Only local HTTP review can use a virtual
plan. The serving fixture must map each virtual object to the exact slice of
its source file. HTTPS builds require materialization. Ordinary `index.json`
catalogs keep their native addresses.

### Regional asset paths

World uses the main channel's existing asset root. For the ORG production
channel this is `https://cdn.opendfieldmap.org/_dev/endfield/atlos/`.
Use the same short tile revisions as the main build (`ATLOS_MAP_REVISIONS`).
The production checkout can generate these with `mapRevisions` in
`scripts/lib/map-assets.mjs`. A local mirror may supply
`VITE_WORLD_MAP_ASSETS_URL` pointing at the equivalent Atlos prefix.
The Pages output contains the app and its compact font set. Never mirror
the map tiles or icon tree into that output.

| Relative to the shared asset root | Purpose |
| --- | --- |
| `clips/Dijiang/{z}/{x}_{y}.webp?v={revision}` | Map tiles from the main app |
| `satellite/Dijiang/{z}/{x}_{y}.webp?v={revision}` | Satellite tiles from the main app |
| `assets/images/item/{key}.webp` | Main app point icons |
| `world/Dijiang/v1/index.json` | Catalog for the map and the viewer |
| `world/Dijiang/v1/points/DJ_1.json` | Point records and camera poses |
| `world/Dijiang/v1/navigation.json` | Region and level mappings |
| `world/Dijiang/v1/boot.bin`, `core.bin`, `layout.json` | Bootstrap, package metadata and archive offsets |
| `world/Dijiang/v1/assets/{pool}/{part}.bin` | Packed geometry, materials and textures |
| `world/Dijiang/v1/cells/{x}_{y}_{z}/{part}.bin` | Spatial groups |
| `world/Dijiang/v1/light/{x}_{z}/{part}.bin` | Irradiance data |

Build a named Range edition locally from a verified scene:

```sh
node scripts/world-cdn.mjs "$DATA/releases/$PREVIEW_ID" \
  --scene base01_lv001 --mount Dijiang/v1 --flatten-layers --materialize \
  --out "$LOCAL/dijiang-v1"
```

Wuling includes three independent scenes. Two share point partitions with
the outdoor package. Refresh a verified v7 preview against the current map
before staging. Run from `talos` on the same volume as the preview. The
script hard-links complete scene archives, applies local position overrides
and refreshes the cameras of moved, missing or obstructed points. Set
`WULING_PREVIEW` to the directory printed after the release check.

The seven manual Wuling bosses use IDs 68000000001 through 68000000007.
They identify locations. The preview does not assert that an encounter is
running. The original Ruan Yi map link resolves to 68000000001. Its former
ID 23300000261 is a bamboo raft in the client and contributes no boss state.

Stage the four packages together to keep one routing entry per subregion
and let identical archive members share storage.

```sh
node scripts/world-wuling.mjs "$DATA/releases/$PREVIEW_ID" "$LOCAL/wuling-previews"
node scripts/world-cdn.mjs "$WULING_PREVIEW" \
  --scene map02,indie_dg005,indie_dg007,indie_dg016 \
  --mount Wuling/v1 --flatten-layers --materialize --out "$LOCAL/wuling-v1"
```

In a multi-scene mount, `packages/{scene}/` holds that scene's `boot.bin`,
`core.bin` and `layout.json`. The viewer fetches only the selected table.
Cell and light folder names start with the scene ID and an underscore to
disambiguate equal coordinates. The point and navigation files stay at
the regional paths. Single-scene mounts retain their existing layout.

Map only its `public/` contents under the shared `world/` prefix. Each
edition is immutable. Reuse it across app updates. Choose a new edition
number for changed data or shard boundaries and keep active and rollback
editions. Part numbers start at zero, with byte lengths in the layout.
The catalog, layout, points, navigation, boot and core are Brotli encoded
as recorded by the plan. Shards use identity encoding. Hashes stay in the
delivery records for verification. Without `--mount`, previous
`releases/` and `objects/` deliveries are still supported.
Preserve the other origins when extending CORS and scope uploads and
retention to World alone.

World starts on the browser's available WebGPU adapter. Browser versions,
vendor strings (including empty values on Firefox) and software fallback
flags do not request confirmation or override the selected graphics options.
After device removal, an explicit lower-load retry enables the queue watchdog
and reduces canvas and residency limits. See the [GPU recovery guide](../apps/world/docs/gpu-recovery.md)
for adapter discovery, platform requirements and device failures.
The drawing buffer respects the adapter's texture limit. The normal
two-frame queue and shared shader compilation queue pace GPU submissions.
Actual device loss or allocation failure still stops the current viewer and
offers an explicit retry.

The opaque, cutout and water color passes compare against the prepass
with exact depth equality. Keep `@invariant` on the position outputs of
both vertex stages, including compact lighting and LOD fades. Leave it off
fragment inputs. To check a shader change, compare the two light-colored
floor plates and the doorway at Dijiang point `0Xn5Ku1` in Firefox and
Chromium. A mismatch can leave black tiles even when all assets load
and the page reports no validation errors.

Production builds run the TypeGPU transform for fixed programs in
`apps/world/shader-programs.ts`. The Vite plugin stores shared WGSL
declarations once and restores the original source and line numbers on
demand. Keep device-dependent layouts in the runtime path. WebGPU still
compiles pipelines for the active adapter. To check a program change,
build the same revision with and without the `world-shader-programs`
plugin and compare the WGSL passed to `createShaderModule` by label,
including repeated modules.

Keep the layout declarations for water, deferred lighting and volumetric
fog independent of their shader generators. The World build sorts the
shared WGSL declarations for compression and restores each program in
its original order. The page preloads the fixed programs and the shared
Zstandard decoder alongside the renderer. Check that the page and decode
worker import the same hashed decoder URL. Each worker still owns its
decoder instance and memory. Compare startup scripts with and without
the minimap, which now loads Leaflet on demand.

The depth-writing mesh ranges sort by the original numeric key. Equal
keys keep their input order. Effect passes may skip a copy only when
the current draw list or its own GPU counters exclude every view draw.
For high-quality temporal AA, an unchanged camera and projection let
zero-velocity pixels read their exact history texel. Changing the lens,
moving the camera or animating a surface keeps the cubic history filter.
Check a camera cut and an animated scene with the camera still.

Named editions allow 96 simultaneous range response bodies on desktop and
48 with a coarse primary pointer. Legacy editions retain eight and four,
respectively. The opening scheduler uses the named edition's limit until
the first idle frame or fast camera movement. Normal streaming allows 32
logical reads. Fast travel targets 64 on desktop and 16 with a coarse pointer.
With a foreground batch of at least 1 MiB, the opening scheduler can
combine up to 64 ranges from one archive. Touch openings and ordinary
streaming combine up to 32. A logical read can span multiple CDN shards.
Increasing the range count leaves the response and byte limits unchanged.
The first four real multipart requests can overlap on a named host. Other
batches wait for confirmation from one of them. A legacy host or a guarded
eight-slot budget probes once. A refused probe still falls back to single
ranges within the same body limit.
Available HTTP streams, visible assets and the decode backlog can all keep
measured concurrency below these ceilings.

For a verified shared delivery, `world:build` derives one optional
`assets/opening-<hash>.json` table per scene with baked focus data. It
reads the checked core and point partitions on the build host. These files
ship with Pages and contain byte offsets, not copies of map data. A direct
point open can read the selected table alongside its boot and companion.
Only members from that point's focus list can start early (128 members,
768 KiB in total). Texture reads still wait for device format support.
Each read uses the pinned range layout and checks the existing cache.
The streaming queue claims matching bytes once and owns decoding, cache
writes and retries. Restoring a saved camera bypasses the hints. A late,
missing or invalid table leaves ordinary on-demand loading in control.

The baked focus leads for up to 60 ms on desktop and 100 ms on touch. Terrain
heights and instance lists can overlap this phase. When that lead ends, open
the queue to other requests and let the point's in-flight meshes and masks
finish. Their instance lists may still be in transit. Fast movement or a turn
ends this grace period. The data still uses the normal decode and upload
budgets. While a stationary view is still loading, keep an incomplete
foreground already shown within 32 metres across the end of the initial
window. A delayed neighbouring list can otherwise replace the whole block
with a proxy. Travel, a camera jump, saturation or a failed read ends this
extension. Completed tiles retain their normal fallback on later eviction.

The camera and baked tile bounds are enough to request visible descendant
heights before the parent arrives. Drawing still waits for a complete
refinement path. A first GPU hit can start the surface page. During
foreground loading, wait for two consecutive hits before starting a splat
page that pins its layer textures. Use normal coverage once admitted. The
read itself keeps the queue busy, so reapplying the two-hit test can make
a sparsely sampled tile start and cancel the same read indefinitely.
Check touch point `0rRTSIq` at 75 ms and 165 ms latency for repeated
cancellations of the same byte range, including requests without a body.

When a named delivery opens in the lit viewer, the renderer uses the
provisional bounds for occlusion and texture feedback offscreen. It
discards that depth before presenting real surfaces. Camera input bypasses
the wait, which otherwise ends after 90–460 ms. The initial reveal respects
reduced motion. Normal flight never presents the diagnostic bounds.
Alpha-tested cards wait for their first supported mask. Unsupported and
untextured shapes retain the solid fallback. At the end of a stationary
opening, review visible texture footprints once before requesting fine
mips. Keep terrain feedback and the normal resolution limits.

The first wave targets 12 MiB on desktop and 8 MiB on touch, in batches of
1 MiB and 512 KiB respectively. Throughput measurement starts at the first
network response. After a sample, foreground reads target 650 ms of delivery
within 6–12 MiB on desktop or 4–8 MiB on touch. Slower links can then
admit new visible surfaces sooner as the initial reads complete.
With enough throughput and idle decode and upload capacity,
valid depth feedback can release full detail at 680 ms. Small views with
an empty demand queue and little pending work can advance at 400 ms.
The ordinary timeouts are 1050 ms on desktop and 1200 ms on touch.
Unverified or stale depth uses a separate fallback.

At a stationary outdoor opening, a gap behind missing geometry can
look like sky. When at most 1% of depth cells are open, allow up to
650 ms beyond the foreground window for that gap to close. This applies
only to a first sky request. The viewer can present and refine the scene
throughout. A larger opening, a moving camera or an empty queue allows
the usual sky check immediately. Compare the occluded Hub view
`0Y5XNfi` with the nearby outdoor view `0sbwizy`.

Opening refinement uses observed throughput within 20–48 MiB on desktop
and 12–20 MiB on touch. A measured rate below 18 MiB/s lowers the opening
minimum to 8 MiB. Cache hits do not raise that estimate. At most 768 or
384 compressed blobs respectively are targeted during opening. After
opening, ordinary refinement targets 20 MiB or 12 MiB respectively. Flight
starts at 4 MiB on desktop or 2 MiB on touch, can double on a sustained
fast link, and briefly halves after a substantial cancellation.

With at least 20 queued items, four active reads and recent delivery, wait
for room to batch a refill. The threshold is one eighth of the window or
1 MiB, whichever is smaller. Stop waiting when a queue drains, the number
of active reads falls below four or no delivery sample arrives for 250 ms.

During fast outdoor motion the viewer checks for meshes leaving the frustum
and confirms large mip requests against sustained demand. When the queue
has room, verified prefixes and partial transfers can free up to one third
of the byte window, capped at 4 MiB. The HTTP permit stays occupied through
the body. Decode and upload limits remain separate. A bounded key snapshot
avoids queuing known misses behind IndexedDB writes during the first 15 s.
Positive hits still go through the usual storage and integrity checks.
These are scheduling budgets. A single large range or urgent foreground mesh
can cross a budget. Measure the time to a recognizable scene in addition to
the time to settle. A larger window can delay the last missing surfaces
on a slower link even if all bytes arrive sooner.

In Valley IV a fast turn restarts the wait for finer mip levels. Textures
already loaded stay available and stopping immediately admits the sampled
levels after the travel hold. The motion raster returns to the selected
scale as the controls coast to rest. After two slow eight-frame windows,
the Hub and Origin Lodespring can use a second motion budget of 2.7 and
3.1 megapixels respectively, subject to the minimum render scale.
The canvas and temporal history stay at output resolution.

Wuling uses the same slow-frame detector. In a loaded outdoor view, at
least four active frame intervals averaging 32 ms or more (each capped
at 60 ms) can skip the intermediate allocation. This avoids creating
two complete sets of targets within the first second of a slow flight.
Guarded rendering keeps the ordinary timing. After sustained overruns the
motion budgets are 1.72 megapixels in Qingbo Stockade, 2.12 in levels
1, 2, 4 and 11, 2.5 in levels 7 and 10, 2.9 in levels
5 and 8, 3.3 in levels 6 and 9 and 3.1 in the three independent scenes.
These are targets subject to the render-scale floor. Keep the configured
texture caps and full plant density. Only interior thresholds of adjacent
mesh LODs move. Grass clusters retain their cutoffs.

For moving objects, use the swept bounds and the draw's LOD limits to
determine which sun cascades need a refresh. Also invalidate the previous
pose on exit. With 16-bit depth the third cascade can retain static depth
after four stable updates and render the moving casters over it. A changed
fit, a CPU transform or a caster selection change ends reuse. Check a
stationary view of the Hub power station with animation enabled. The rotor
should update its shadow even without camera input.

Under pressure in Wuling the renderer lazily binds a 1280-pixel sun shadow
map. Normal views retain 2048 pixels. During sustained, budget-limited
travel outdoors, the nearest cascade can reuse its depth for one frame,
the middle two for up to five frames or seven in Qingbo Stockade.
Reuse requires a stable world-space fit and sun direction. A rotating
caster still updates the separate animated depth on top of the cached far
layer. Wuling upscales of at least 1.5× under pressure use the nearest
four jittered samples and a slightly expanded variance bound to preserve
thin edges. The selected history filter still applies. High quality uses
Catmull-Rom and standard uses bilinear filtering. The village limits the off-screen sun
caster sweep to three metres during sustained motion, while visible geometry
keeps its full shadow volume. A target switch invalidates all layers. Dense
outdoor cells use reflection probes in place of screen-space reflections
during reduced-resolution travel. After 750 ms without active camera input
the normal quality settings apply again. Brief gaps in stationary mip
feedback keep a large Wuling texture request alive for up to 30 frames.
This grace period also covers turns inside the independent scenes.
Include post-flight transfers in comparisons.

To serve multiple named editions, point `VITE_WORLD_CATALOG_URL` and
`WORLD_DELIVERY_DIRECTORY` at the primary edition. Set
`WORLD_ADDITIONAL_DELIVERIES` to a JSON array of local delivery directories
for both build and deploy. For example, with Valley IV as the primary edition,
pass `["/absolute/path/to/dijiang-v3", "/absolute/path/to/wuling-v2"]`.
Each catalog lives under the same
World prefix. Builds check the game build and reject overlapping subregions
or point IDs. Launch tables for compatible verified editions are bundled.
Point links select the owning catalog directly. For a region link, the
bundled index can start the only matching scene alongside its companion.
Mixed partitions wait for the companion. Switching catalogs releases the
old core and companions even when the filenames match.

The Dijiang and Valley IV profiles preserve every sampled BC7 wave mip. They drop the
second wave array layer only when all wave configurations use layer zero
and the source pieces have no aliases. The Dijiang viewer uses the existing depth
feedback to limit nearby prefetch in a settled, fully enclosed cabin and
to delay first reads of the planet when its shell misses the visible sky.
Moving, uncertain views fall back conservatively. No new GPU pass or
readback is required. Do not treat place names as opaque room boundaries.

The Dijiang bridge console is a server-created interactive. For offline display,
show it during and after its activation quest, except while the story supplies
its replacement. Keep the other late spawns independent and the limited-time
photo spots off by default. These visibility rules belong to the scene data.
Rebake the point views and build a new immutable edition when changing them.

## Optional route inputs

Route planning additionally needs build-bound inputs in `DATA/routing`.

| File | Producer |
| --- | --- |
| `<scene>-ground-all.json` | `walk-routes --data` using verified scene-state/area selections |
| `travel-points.json` | `travel-points` |
| `movement-settings-current.json` | `movement-settings` |
| `<scene>-interaction-points.json` | `interaction-points` (needed to reproduce authored interaction goals) |

For each scene under investigation, export source inputs, then import the
selected navigation state:

```sh
node apps/noclip/packer/src/cli.ts travel-points --config "$GAME_CONFIG" -o "$DATA/routing/travel-points.json"
node apps/noclip/packer/src/cli.ts movement-settings --config "$GAME_CONFIG" -o "$DATA/routing/movement-settings-current.json"
export SCENE=map02
node apps/noclip/packer/src/cli.ts navmesh "$SCENE" --config "$GAME_CONFIG" -o "$DATA/routing/$SCENE-navigation.json"
node apps/noclip/packer/src/cli.ts air-walls "$SCENE" --config "$GAME_CONFIG" -o "$DATA/routing/$SCENE-walls.json"
node apps/noclip/packer/src/cli.ts interaction-points "$SCENE" --config "$GAME_CONFIG" -o "$DATA/routing/$SCENE-interaction-points.json"
node apps/noclip/packer/src/cli.ts walk-routes --navigation "$DATA/routing/$SCENE-navigation.json" \
  --walls "$DATA/routing/$SCENE-walls.json" \
  --travel-points "$DATA/routing/travel-points.json" \
  --movement-settings "$DATA/routing/movement-settings-current.json" \
  --request "$DATA/routing/$SCENE-request.json" \
  -o "$DATA/routing/$SCENE-routes.json" --data "$DATA/routing/$SCENE-ground-all.json"
```

The request is a required dataset input, not a generated default. Use the matching
request from the maintainer's dataset, or author it following the generated
`docs/navigation.md` section **reproducible route export**. It binds `release`,
`state`, explicit asset names and area whitelist, speed, vertical projection
tolerance, arrivals and targets; profile may come from the movement export.
Completed-world wall evaluation requires explicit `progression: "completed"`.
Do not merge incompatible state variants or invent player area masks. Every
source export must identify the same build. Retaining an already verified local
dataset is preferable to regenerating it with guessed settings.

For Old Dam, export `traversal-devices map02` alongside the navigation data. The
completed traversal snapshot disables authored Old Dam air walls and opens the
controllable gates. Bounce mushrooms use their authored aims and solid cap contact
points. Manual rail platforms use their authored splines and instance speeds.
Rainbow bridges use a smooth deck fitted to the rails of the active effect mesh.
The game generates rainbow bridge collision at runtime, so the fitted deck is a
phase-free route model. Other scene collision and reset volumes still apply.

World creates physical ground and route caches on demand with `WORLD_GAME_CONFIG`.
Run `pnpm noclip player-ground --help` or `pnpm noclip oem-views --help` from Talos for offline options.

## Rebuild point guides

The point lookup and level-specific geometry live in `apps/world/src/guides/data`.
World ships a small ID list and imports the selected level only when it has a
guide. Regenerate these files when the marker behavior tables or level scripts
change. Normal builds use the checked-in output.

Use a Talos checkout with the Layers spatial behavior implementation, its
matching region tables and the corresponding AKEDataMining `data` directory.
The Layers checkout can be the same checkout once both apps are present.

```sh
cd "$TALOS"
node scripts/world-guides.mjs --talos "$LAYERS_TALOS" --data "$AKE_DATA"
pnpm test --app world
```

The generator calls the map and Layers scene builders. Preserve XYZ distances
for vertical tracks and resolve independent interiors by their own level ID.
The compact map table stores only planar coordinates for keys. Resolve each
chest's `BubbleList` slots against its level script to retain the individual
heights. Use `--out` with a fresh directory to compare a regenerated set and
spot retired levels. Check each point ID and level against the release index
and inspect both ends of a butterfly link in a reused World window.

## Regional overview hints

The region menu uses level cameras, which can be far from any point preview.
Capture each area twice in fresh browser contexts at the same viewport using
`/?region=VL_1&benchmark=1` and the corresponding keys for other areas.
In the development viewer, await `window.__worldBenchmark.ready()`, let the
default camera settle and save `window.__worldBenchmark.overview()` as
`VL_1.json` in each capture directory. Keep the camera still.

Run `node scripts/world-overviews.mjs first-directory second-directory` from
Talos. The generator keeps repeated instance and geometry requests within
the point opening budget. The World build checks each package generation
and validates the members against its blob table. Stale hints are omitted.
Check that direct links and manual region changes use the correct level,
and that restoring a saved camera skips the default opening.

## Start and inspect World

In one terminal, serve the matching packages and release on 5199:

```sh
cd "$TALOS"
NOCLIP_PACKAGES="$DATA/packages" NOCLIP_RELEASES="$DATA/releases" \
  pnpm --filter @endfield/noclip-viewer dev --host 127.0.0.1 --port 5199 --strictPort
```

Verify `http://127.0.0.1:5199/oem/RELEASE_ID/index.json` is available. In a second
terminal, set the same path variables and exact exported `RELEASE_ID`, then start
both Atlos apps:

```sh
cd "$TALOS"
VITE_WORLD_CATALOG_URL="http://127.0.0.1:5176/oem/$RELEASE_ID/index.json" \
WORLD_ROUTING_DIRECTORY="$DATA/routing" WORLD_GAME_CONFIG="$GAME_CONFIG" \
WORLD_EXTRACTOR_NODE="$(command -v node)" pnpm dev:world
```

For standalone World development, use `pnpm --filter @atlos/world dev` with the
same environment. Map assets proxy through the main development server on 5173.
The [environment example](../.env.world.example) lists the frontend variables.

World proxies `/oem` to port 5199 so the viewer's immutable same-origin range cache
can serve repeated visits. The point preview opens at `http://127.0.0.1:5176/POINT_TOKEN`.
Normal launches show the camera bar and shortcuts without the inspection panels.

For local route inspection, select a point in the catalog and choose **Route
Navigation**. It opens `http://127.0.0.1:5176/POINT_TOKEN?planRoute=nearest`.
Use the encoded point token from the detail link. The route assumes an unlocked
origin.

If packages return 404, check the release ID and 5199 mounts. Missing detail actions
usually indicate a missing point/catalog binding. For route failures, check routing
filenames, source-build identities and private config. Restart dev processes after
replacing catalogs or route inputs.

### Inspect Ganglia Next routes

For managed development, use the same game build as the selected
[World preview](#select-a-local-world-build). Prepare the open traversal
policy once. The default benchmark uses the completed policy, which can
close barriers that World opens. The two policies share immutable geometry
and have distinct index bindings.

```sh
cd "$TALOS"
pnpm --dir packages/ganglia-data prepare-world --game "$GAME" --scene map01 --progression fully-enabled
pnpm --dir packages/ganglia-next native
pnpm --dir packages/ganglia-next benchmark --game "$GAME" --scene map01 --progression fully-enabled --solver indexed --build
```

For faster inspection of known collectibles, add `--options '{"routes":true}'`
to the build command. This optional pass works on an existing matching
district index. Restart the server after preparation so it can discover the
routes. Uncovered requests still use online search.

Omit `--build` to benchmark an existing index. Start the following commands
in separate terminals from `talos`. Set the catalog URL to the value printed
by the first command in the third terminal.

```sh
pnpm --dir packages/world-data serve --game "$GAME"
pnpm --dir apps/ganglia-server dev --game "$GAME"
VITE_WORLD_CATALOG_URL="$CATALOG_URL" VITE_WORLD_GANGLIA_URL=http://127.0.0.1:5177 pnpm dev:world
```

Select a specific preview with `serve --key KEY` and `dev --game "$GAME" --visual KEY`.
To supply a specific index use `--scene NAME --index DIR`. The default runs
directory belongs to the Next package. The service checks scene controls,
collision states, navigation, barriers, devices and the native index before
accepting requests. Missing or ambiguous evidence disables the affected scene.
The visual preview remains independent. Only the original entity placements
with verified static interaction probes can be routed. The service never
downloads a client, exports scenes or builds indexes on a route request.

For explicit paths omit `--game`. Set `GANGLIA_PACK`, `GANGLIA_EXTRACTOR`,
`GANGLIA_TRAVEL` and the following variables to absolute paths. Clear them
when returning to managed mode. The physical pack, extractor, travel points and native module
must match the offline index. The service checks the World release and scene generation
against the local catalog and loads one scene at a time.

```sh
cd "$TALOS"
export GANGLIA_CATALOG="$DATA/releases/$RELEASE_ID/index.json"
export GANGLIA_INDEX="$LOCAL/research/ganglia-next/indexed"
pnpm --filter @opendfieldmap/ganglia-next native
pnpm --filter @atlos/ganglia-server dev
```

For a new index, run the following from the same workspace before starting the
service, once per scene. Choose an empty output directory.

```sh
pnpm --filter @opendfieldmap/ganglia-next benchmark --solver indexed --scene map01 --build --index "$GANGLIA_INDEX/map01"
```

Start World with the proxy enabled and use **Route Navigation** as above.

```sh
cd "$TALOS"
VITE_WORLD_CATALOG_URL="http://127.0.0.1:5176/oem/$RELEASE_ID/index.json" \
VITE_WORLD_GANGLIA_URL=http://127.0.0.1:5177 pnpm dev:world
```

The **Ganglia Next · Indexed** label identifies a verified route from the
standalone service. This mode supports static collectibles with all teleports
available. It reports failures directly. Omit `VITE_WORLD_GANGLIA_URL` to use
the legacy planner. For a Node caller, import `createClient` from
`@atlos/ganglia-server/client` and supply the service origin as `baseURL`.

## Measure the standalone preview

With ports 5173 and 5199 serving assets, build World against the chosen catalog
and use Vite preview on 5176. Run the probe in a second terminal from `talos`.
It needs the local Chrome installation and WebGPU.

```sh
VITE_WORLD_CATALOG_URL="http://127.0.0.1:5176/oem/$RELEASE_ID/index.json" \
VITE_WORLD_FILTERS_URL="" pnpm build --app world
pnpm --filter @atlos/world exec vite preview --host 127.0.0.1 --port 5176 --strictPort --outDir ../../dist/world
```

```sh
node scripts/bench-world-preview.mjs --url http://127.0.0.1:5176/0uQGf5a \
  --out ../.local/research/world-flight --mbps 50 --rounds 3 --flight out --trim 23.3
```

For a Dijiang release, use the named catalog and delivery directory described
under Immutable CDN shards. The indoor flight alternates lateral movement for
30 seconds at a lower speed to keep the camera inside the ship. Use a point
link to include the target marker, or the root URL for the unmarked hall.

```sh
node scripts/bench-world-preview.mjs --url http://127.0.0.1:5176/0XX9Dcv \
  --size 3024x1964 --dpr 2 --flight indoor --mbps 50 \
  --out ../.local/research/world-indoor
```

`--size` specifies physical pixels. The probe checks the canvas and G-buffer,
then counts unique swap-chain textures acquired during motion. This measures
render throughput in Chrome. It cannot measure physical monitor scanout.
Use `--size 3840x2160 --dpr 2` for a separate 4K run. Default runs use
1440 × 920 at DPR 1 and 30 ms latency. Each round opens an isolated context.
The warm visit retains HTTP and IndexedDB caches and clears the last
camera pose. Use `--flight none` for opening alone, `out` for 60 seconds of
upward then lateral movement, or `return` to reverse after 31 seconds.
Use `--flight city` at the default speed from the Wuling link above for a separate one-minute
flight around the waterfront. It steers at measured world coordinates and
records the turn count. Part of this circuit revisits previously loaded areas.
`--trim` adjusts the normal Ctrl+wheel speed control (default 40). Compare
physical distance, height and end position since ground clearance affects speed.
Use `--flight roam --seed 73 --trim 29` for a repeatable sequence of pans,
reversals, stationary turns and lateral flight. Add `--roam-seconds 180` to
extend the same inputs beyond the default minute. Vary the seed and starting
point to detect tuning that depends on a particular route. The inputs are
timed, so compare distance and final position as well as bytes. Run paired
tests serially after encoding finishes to avoid CPU and GPU contention.

Measure random point opens in isolation from flight with the catalog matching
the running build. Pass the local Brotli-compressed catalog file ending in
`.bin` for sharded releases. Use `--flight indoor` to add a 30-second motion
measurement after each cold open. Its following warm load will have the extra
flight data in cache. Use `--flight none` for comparable cold and warm traffic.
Each cold open uses a fresh browser context and the warm
open reuses it. The same seed ranks the same point ids across releases.

```sh
node scripts/bench-world-preview.mjs --url http://127.0.0.1:5176/ \
  --catalog "$DATA/releases/$RELEASE_ID/index.json" --samples 12 --seed 20261213 \
  --out ../.local/research/world-points --mbps 50 --flight none
```

Exclude `point.coverageOnly` rows from random statistics. They cover scenes
absent from the sample. Report `bytes` in MiB for cold navigation through the
first stable interval with a textured scene, a marker for point links, no
queued work and one second of unchanged transfer. The timestamp is the start
of that interval. `packageBytes` is the archive subset. Keep the five-second
capture, motion traffic, warm loads and total staged object size separate.
The camera bar reports streaming state without opening the development panels.

Free flight can pass through structures or leave the populated region. Inspect
the 2 s and 5 s captures against the settled frame. Marker and draw counters
alone cannot distinguish real scenery from temporary boxes. Compare distance,
swap-chain frame intervals, transfer including cancelled requests and the
post-flight download tail separately. HTTP totals include the Resource Timing
estimate for worker responses missing from the page's CDP trace. Save each run
in a different directory. Vite preview does not apply the Pages `_headers` policy.
Check the deployed host separately for asset caching and byte-range support.

### World release measurements, 2026-12-21

World deployed `d314d2c6` with `Shared/v2` (`6daef39fdbf82356`). The baseline
was `8af6f3ef`. The independent regional packages occupied 17.664 GB.
Repacking by co-visibility, reversible texture and probe transforms and
pruning unreferenced mip levels brought this to 15.836 GB. Cross-region
deduplication brought it to 13.560 GB. Retiring superseded packages removed
47.676 GB from the World prefix, leaving 483 active objects and the three
ORG lookup catalogs. These storage figures use decimal GB.

Chrome 159 on a 16 GB M2 Pro replayed 22 fixed routes across 21 levels at
3024 × 1964, with a local HTTP/2 server limited to 180 Mbps and 75 ms
latency. Each route ran for 24–25 seconds after settling. Means give each
route equal weight. Transfer counts include interrupted reads and the tail
after stopping.

| Measure | Baseline | Release |
| --- | ---: | ---: |
| Mean FPS | 50.65 | 50.93 |
| Lowest route mean FPS | 44.74 | 46.74 |
| Mean of route P99 frame intervals (ms) | 35.15 | 33.17 |
| Frames over 50 ms, all routes | 53 | 24 |
| One-second windows at or below 45 FPS, out of 536 | 93 | 82 |
| Cold scene transfer (MiB) | 114.21 | 105.84 |
| Flight transfer (MiB) | 174.62 | 166.26 |

In a separate 21-point, 1440 × 900 test at 1 Gbps and 80 ms, mean time to
80% visual similarity fell from 2.02 to 1.62 s and mean time to settle
from 3.17 to 2.66 s. Completed range reads plus preflights fell from 564
to 276. For similarity, sample every 220 ms, compare a 108 × 70 center
crop to the settled frame and require two consecutive samples in which
at least 80% of pixels have mean absolute RGB difference at most 16.
Public tests use real CDN responses and must be reported separately.

The initial shared layout scattered a cold view across too many archives.
Grouping by actual use reduced 444 completed requests to 284 in an
intermediate comparison. Pushing sky and water reads later while keeping
more data in flight lost 1.47 FPS across eight routes. Disabling all
proxy boxes added 6.47 MiB on one slow Wuling City load. Retaining only
already visible partial foreground reduced median time to 80% similarity
from 4.40 to 2.85 s across three pairs with selected instance reads delayed
by 2.4 s at point `0kR2Os1`.

The Hub power station is a separate stationary test. At X −457.3, Y 214.7,
Z −473.4, yaw 61°, pitch −43°, the animated depth updated on all 1,284
frames over 30.22 s. This view averaged 42.49 FPS with no new scene reads.
Profile the static work repeated for each animation tick before changing
shadow resolution or cadence. Recheck the extra geometry at `0c2C8ns`
(+9.00 MiB total), fine-edge shimmer over water, and the intermittent
long-flight slowdown on real devices. Desktop touch emulation cannot
establish mobile GPU performance.

### World rendering and loading measurements, 2026-12-22

Compared `16d8e2f8` and `bca06e65` on the same M2 Pro with Chrome
159.0.8154.113, holding `Shared/v2` and all six opening tables fixed.
The following measurements use local HTTP/2 with gzip for the web app.
Desktop similarity uses the threshold above at 190 ms intervals.
Times are means in seconds. Transfer includes the page, completed
responses and received parts of cancelled requests. The request column
counts completed range responses plus preflights.

| Test | First textured draw | 80% | 95% | Queue clear | MiB | Requests |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 21 points, 1 Gbps, 80 ms | 1.02 → 0.85 | 1.41 → 1.22 | 1.50 → 1.28 | 2.37 → 2.18 | 65.62 → 65.66 | 287 → 255 |
| 8 points twice, 100 Mbps, 110 ms | 1.23 → 1.18 | 3.43 → 3.31 | 4.75 → 4.64 | 7.84 → 7.91 | 82.04 → 83.02 | 385 → 333 |
| 8 emulated touch points, 180 Mbps, 75 ms | 1.03 → 0.92 | — | — | 4.30 → 4.06 | 64.62 → 62.91 | 489 → 515 |

The extra terrain dependency table did not consistently improve visible
completion on the slower link. The touch comparison favored keeping
32 ranges per batch. Test sparsely sampled terrain with the camera still
until the queue clears. One intermediate build cancelled a single 25,995
byte read 1,397 times at `0rRTSIq`. In the final touch run no individual
range was cancelled more than once.

In the fixed-program comparison, all 62 modules submitted at each of
`1amfDBg`, `01H3dhx` and `0kR2Os1` matched the same source built without
the precomputation plugin. The main script shrank from 758,777 to 730,503
gzip bytes relative to the previous release.

At 3024 × 1900, eight stationary views averaged 43.85 → 50.50 FPS.
`19SZT0Z` rose from 30.35 to 36.89 FPS and still misses the target.
The Hub rotor updated on 1,192 of 1,192 frames over 25.61 seconds.
Two interleaved captures per build at `0kR2Os1` yielded 70 successive
image pairs per build. The railing shadow's mean absolute luma change
fell from 0.538 to 0.466 on the 8-bit scale. The separate Wuling City
leaf shadow at (−1153.5, 290.1, −421.6), yaw −72°, pitch −48°, 42 mm
and +1.75 EV measured 0.589 → 0.601 over 14 samples. The railing result
does not generalize to every shadow.

The same 22 flight paths as on December 21 were replayed at 180 Mbps
and 75 ms. The comparisons here use the December 22 baseline above.
All route means stayed above 45 FPS. Both builds averaged 3.02 million
internal raster pixels during movement. Keep the slow seconds in the
report even when every route mean clears the target.

| Measure | `16d8e2f8` | `bca06e65` |
| --- | ---: | ---: |
| Mean FPS | 52.40 | 52.22 |
| Lowest route mean FPS | 49.15 | 47.83 |
| Mean of route P99 frame intervals (ms) | 31.74 | 32.65 |
| Frames over 50 ms | 15 | 16 |
| Seconds at or below 45 FPS out of 536 | 53 | 60 |
| Cold scene transfer (MiB) | 108.95 | 109.17 |
| Flight transfer including the tail (MiB) | 166.60 | 165.78 |

## Validate the changed boundary

For World integration:

```sh
cd "$TALOS"
pnpm type-check --app world
pnpm test --app world
pnpm build --app world
```

World builds need the verified `VITE_WORLD_CATALOG_URL`. For extractor edits, run
affected extractor tests and verify a real export. For UI integration,
exercise **5173 detail → 5176 route** with the same release served on 5199. Record
actual checks, input bindings and unresolved failures with the change.
