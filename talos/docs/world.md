# World

World is the OEM 3D point viewer at `apps/world`, titled **World - Open Endfield Map**.
It builds independently of the main site. The client accepts both a dedicated origin
and a `/world/` mount. Main-site builds do not package World or enable its detail action
automatically. The Pages project name in the local configuration does not provision it.

## Ownership

Atlos owns the entry, short routes, opener bridge, point conditions, target marker, minimap and region
controls. The minimap and shared `UIOverlayLayer`/`RegionMenu` run directly in the World document;
there are no auxiliary iframes. Main-site region selection is never changed by the World camera.
The same map resource helpers, coordinate transforms, floor handling, background texture and font
preparation are reused. The minimap defaults to visible on fine pointers. The setting below the
graphics preset persists separately from the camera. Each accepted point jump temporarily
reveals the map, including in a reused tab. Selecting an area restores the saved preference.
On touch devices, a press in the left movement area anchors the analog stick. Its direction
indicator follows movement beyond the dead zone. The three shapes use the proportions of the
common JoystickPanel sprites and ship as CSS and SVG without a remote image dependency.
The beta mark draws last in the tonemap pass, so it shares the output attachment without a
second full-frame load. Keep its SVG free of embedded shadows so the entire silhouette casts
one shadow with transparent space around it. Multi-pass overlays still run afterwards.
Route inspection, the route worker, workload hooks and the solver server are development tools.

The renderer and extractor are generated from the pinned upstream archive and local patches in
`integrations/noclip`. `pnpm noclip:prepare` materializes `.cache/noclip`; that ignored directory is a
build input, not another Git checkout. Edit the integration patches, never the generated source.
All six generated packages join the pnpm workspace. Game keys and exported game content stay
outside the Atlos build and repository. See [the integration workflow](../integrations/noclip/README.md).
World consumes the viewer's host interface. React is deduplicated in the World bundle; type checking
resolves the same Atlos React types. World uses TypeScript 7 to match the renderer's platform types.
The hosted viewer prefers WebGPU and can load a WebGL2 backend during startup.
Both use the same scene packages, camera, controls and frame graph. See the
[GPU recovery guide](../apps/world/docs/gpu-recovery.md) for capability checks,
fallback conditions and diagnostic fields.

## Links and communication

- `/{token}` opens a point, using OEM's existing seven-character point codec.
- `/r{token}` opens an overview and clears the target. The code is derived from a stable
  area key. The default overview uses the bare host. Old `/?region=DJ_1` links work and
  normalize in place. Unknown, ambiguous and unpublished areas open the default region
  or a scoped release's own overview. A point path takes precedence over query parameters.
- `/` opens the sole partition of a scoped release or the Valley overview of a full release.
  Dijiang starts inside the hall without a point marker. Its stored pose is a camera transform.
  The first frame uses the live 3D renderer.

On the shared site, prefix these paths with `/world`. Redirect `/world` to `/world/`
and serve World HTML for token links before the map's catch-all rewrite. Its relative
scripts and styles resolve under the same prefix. Preserve the shared font and map asset URLs.

The source catalog is fixed by `VITE_WORLD_CATALOG_URL`; release and package generations remain
validated internally. Share links intentionally resolve against the currently deployed catalog.
Invalid tokens and missing points produce an error. URLs carry no release, catalog, source origin or
session identifiers. Main-site detail links use `VITE_WORLD_URL` and the same short point codec.

Each main-site or `layer.opendfieldmap.org` tab opens a named World window from the user's click and reuses it
for further point previews. The application cannot claim an unrelated shared-link tab.
Development route inspection uses a separate window.
World sends a fresh challenge to its actual
opener, then accepts a session only from an explicitly allowed OEM origin and that exact opener.
Commands and acknowledgements check origin, source, protocol version, session and challenge. The handshake also carries the main site’s language and satellite preference; these are
applied only after sender validation. Pending
point clicks coalesce to the latest selection. Refresh establishes a fresh handshake; a shared link
or a closed opener works independently. The initial hello contains only the protocol and nonce.

### Point guides

When a point has a guide, World draws it at its world coordinates. Moving
Aurylene follows its sampled path. Either a butterfly or its reward chest
selects the same flight and scatter paths and marks the opposite endpoint.
A locked chest shows simultaneous links to its three keys. The view dims
occluded segments and keeps the lines out of the scene depth buffer.

The visibility button hides the guides with the target. Reduced motion shows
the full path immediately. Switching points clears the previous overlay, even
when the next point has no guide.

## Local work

Follow the [local development guide](world-development.md) to prepare game inputs,
start the main site and World, inspect routes and run integration checks.

The independent build writes `dist/world` and a private receipt at `dist/.world-build.json`
with the renderer pin, catalog and file hashes. Its build checks the source pin and uses an immutable
catalog; local HTTP-catalog artifacts are reviewable but cannot be deployed by the release command.
To update the renderer, update the archive and patches together against the latest upstream commit,
prepare the source and validate the complete World and extractor pipeline. Keep only the current
source archive, patches and Ganglia artifact. Repack incompatible maps instead of retaining old-format
compatibility code. The upstream noclip checkout remains unmodified.

## Deployment

`pnpm world:deploy` explicitly uploads the verified World artifact to its own Pages project. It
checks the artifact hashes and renderer pin first. It never publishes the main site, game data,
DNS records or custom-domain bindings. Do not run it without release authorization.
For production from a detached commit in the original checkout, use
`pnpm world:deploy --branch main` to target the World Pages production branch explicitly.
Omitting the flag keeps Wrangler's Git branch detection.

Production serves `world.opendfieldmap.org` and `world.oem.re` directly from the same
Pages project. Keep both origins in the CDN's CORS rules while both links are in use.
For a dedicated host, associate the chosen domain with the World Pages project before setting DNS. See
[Pages custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/).
The project config is `apps/world/wrangler.toml`; see
[Pages Wrangler configuration](https://developers.cloudflare.com/pages/functions/wrangler-configuration/).
The static SPA fallback serves point-token paths. Configure the map with the final viewer
origin, including the correct mount path. A redirect to another origin breaks the opener's
origin check. Keep the opener relationship intact on both documents and allow the World
origin to fetch the main app's map tiles and icons from the shared CDN.
Follow the [regional asset paths](world-development.md#regional-asset-paths)
for the shared prefix, tile revisions and named scene editions.
World ships its own content-hashed font manifests and the shards covering the
UI and map labels. They resolve relative to the World entry, even when map
imagery uses a separate CDN. Shared map manifests remain unchanged.
World reserves `/assets/` for content-hashed build output, including font shards.
Pages can reuse these files across visits for a year. Keep mutable entry files outside that prefix.

Scene archives and metadata belong in immutable object storage, separate from the Pages artifact.
The catalog and its object URLs must share the same delivery root. Allow the actual viewer
and map origins to read the catalog. Apply the [shard and CORS requirements](world-development.md#immutable-cdn-shards)
and verify the complete release before changing either app's catalog. Retain every object
referenced by active or rollback catalogs, including archives shared by multiple generations.
Building and local testing do not deploy.

## Automatic roaming

World samples the free camera every 150 ms. OEM's existing subregion polygons resolve horizontal
ownership; `navigation.json` supplies explicit scene/level mappings, source seamless flags and
three-dimensional floor volumes from the same game build. Crossings must remain stable for 600 ms.
Initial positioning and point/overview flights suppress automatic switching; roaming arms after
one metre of user movement. Gaps retain the current context, and genuinely ambiguous overlapping
packages do not pick a scene by nearest marker.

Same-package transitions change visibility and stream around the camera without an overview flight.
Cross-package transitions reuse the existing shared-map transforms for position and heading, keeping
the authored Unity height, pitch projection, FOV and movement settings. A package is replaced on demand;
this is not simultaneous rendering of both packages, so cold package loads can show a loading gap.
The current point target and its URL remain selected, including its minimap edge icon; the condition
panel is read-only while its source level is not active. Explicit region selection still clears it.

Use `oem-navigation` in the renderer's extractor to add the optional, generation-bound navigation
sidecar to an existing baked release. It hard-links model archives and retains all baked views.
Authored tier volumes decide floors and independent-scene entry. For an independent scene without
a tier volume, only its verified gameplay-point footprint (expanded by 10 m) is used as conservative
entry evidence; other space remains unresolved. The sidecar is supplied as a processed artifact
for the matching baked release. Older releases without
this sidecar continue supporting manual navigation.

## Camera and inspection panels

Use the leftmost eye button or Ctrl+H (⌘H on macOS) to hide the controls,
minimap, and target. The compact eye button or Escape restores the interface.
Touch movement remains active while the stick is hidden. The beta mark stays
in the scene.

The toolbar uses the main site's language picker and a graphics panel in the right
dock. The graphics button stays highlighted while the panel is open. Select it again
to slide the panel away. The panel retains its scroll position and applies changes
immediately. The three preset segments use the current display language. A custom
mix clears the selected segment without changing the other options.
Height and volumetric fog share a pass. Atmospheric haze and drifting fog
have separate switches. Disabling volume fog suspends drift without erasing
its setting. Terrain detail, foliage density, sky, weather, water, animation,
local environments and tone mapping are available alongside the lighting controls.
Exposure compensation runs from −4.00 to +4.00 EV in 0.01 EV increments.
Quality presets preserve exposure, depth of field, aperture and focus distance.
Flight stays available outside the panel. The language dialog suspends flight input,
including the touch stick, until closed.
The public viewer keeps completed progression and open traversal on point and region
changes. Graphics preferences never override a quest or a facility.

Standard shadows keep sun shadows. High also shadows the local lights. Sun shadows use
four hardware comparison samples per layer, weighted by the receiver's position within
a texel. The two nearest splits end at 8 and 24 metres. Adjacent layers blend across
their overlap without screen-space dithering or a rotating sample pattern. The shadow maps
retain their resolution and the animated far layer updates independently of the camera.
Sunlight cutouts and LOD fades follow the snapped light-space texel grid.
Shadow passes ignore the camera's temporal jitter and material mip bias.
Exposure adjustments leave the cached depth and shadow maps valid.

Standard temporal antialiasing uses one bilinear history sample. High uses five-tap
Catmull-Rom. Standard screen-space reflections use ten steps on glossy surfaces.
High uses twenty at rest.
High texture quality permits the finest available mip for the sampled footprint.
It cannot restore levels omitted by a compact material edition. Texture limits
apply to new requests and leave resident detail available until eviction.

Camera movement keeps the native canvas, temporal reconstruction and sharpening.
Each sustained movement starts with per-pixel lighting. On large canvases
with antialiasing, missed frame budgets can switch lighting to alternate rows and then
to one sample per 2 × 2 cell. Depth guides the interpolation at silhouettes. A stationary
view with animated shadows can use the same grid outdoors or with local lights
enabled indoors. It activates after loading, at native scale with depth of field
off. The scene keeps its selected resolution. Reflections and ambient occlusion have separate sampling
budgets. Leave `VITE_WORLD_FILTERS_URL` empty to disable the optional filter catalog.

In Valley IV, sustained slow frames with temporal AA can reduce the scene raster
during movement. The selected render scale is an upper bound. Automatic scaling
normally stops at 75% of the output dimensions. Valley Pass shares the Hub's
initial budget because the approach can show both areas. If the Hub still misses
the frame budget, it can use a second step down to 67.5%. Both steps shorten
reflection rays and increase contrast-adaptive sharpening. Changing only the scene
raster preserves the native-size temporal history. Photography with depth of field
bypasses automatic scaling.

All six Valley areas keep the selected foliage density, detail range and screen-space
LOD thresholds during flight. Grass blocks in the levels' cells use each plant's
transform and the renderer size stored in the cluster, so plants can change LOD
independently. The initial shading budgets are 3.35 million pixels for the Hub and
Pass, 3.55 million for the plateau and research park, 3.9 million for the mines and
4.5 million for the quarry. The mines can step down to 3.55 million if slow frames
persist. The lowest budget reached holds until movement settles. When the GPU has
not yet sampled an opaque surface, only prefetch its coarsest packed texture levels.
Requests from visible surfaces sharing the same texture take precedence.
Lit decals report the projected UV gradients of surviving fragments to the
same feedback buffer. Small surfaces can refine without pulling the finest
texture level of the entire projection box.

During a switch between a coarse tile and its detailed instances, World draws
the incoming set first. If an in-view surface is still waiting for its geometry
or cutout mask, the previous tile stays opaque. A complete resident LOD can
cover an individual mesh while the requested LOD loads. The dissolve resumes
when the replacement can draw. Cold starts without a resident mesh do not
introduce a placeholder box.

Fast flybys start newly visible materials at coarse levels, promote nearby surfaces
sooner and allow the full requested detail during continued movement. Outdoors,
each finer mip needs sustained demand at its own resolution. A brief close-up of
a distant material cannot reuse time spent requesting its coarse levels. A short
pause restores the chosen resolution and requests the remaining detail. Include
post-flight traffic and cancelled response bytes when comparing builds.

The selector tests the frustum swept along the sun direction before
requesting off-screen casters. It keeps local-light coverage and uses the
existing depth feedback to identify possible receivers. Only simple opaque
materials without vertex displacement take the shorter vertex shader.
Transparent rain and snow fragments can skip lighting work after coverage
has fallen to zero. Motion does not change the selected grass density.

Per-pass GPU timing and readback are tied to the inspection panels. Keep them off
for public throughput measurements. Frame counts come from the swap chain, and
an unavailable per-pass time must never be reported as a zero-cost frame.

`src/panel.tsx` owns World panel presentation. The renderer's `PanelProvider` supplies the same
shell to Preview, scene conditions, display settings and statistics through separate title,
action and body slots. Collapsing a panel hides its body without unmounting controls; Reset
remains a separate action. The styling follows OEM-SDK's `examples/basic/style.scss`: translucent
light panels, section headings, compact fields, orange accents and diamond toggles/slider thumbs.
World defines the reading and heading font roles once, using existing Atlos assets and font-shard
loading. Dynamic game labels register glyph demand with the shared font loader; controls inherit
the reading font. No new font files or external font requests are introduced.

The minimap composites imagery, the original target icon and the camera cursor through one 14 px
edge feather. Offscreen targets pin their artwork center to the rectangle boundary with no inset.
The pin is computed for the next map view before Leaflet moves, using the same camera sample as
the tiles. A small, static canvas reuses the main map artwork painter; camera movement only
translates it, without creating the main map WebGL marker surface or a perpetual target pulse.
Camera/map updates are coalesced per display frame, with no idle polling. Terrain height is
sampled at most every 100 ms (or immediately on scene/floor changes). Hidden tabs pause this
work and apply the latest pending sample on return. Local development proxies both
standard and satellite imagery through the main site's resource server.

Minimap zoom uses half-level bands (about 1.41× scale per step), bounded to 0–5. A 0.15-level
hysteresis beyond the usual rounding boundary prevents height/terrain/pitch jitter from switching
back and forth. Band changes ease over 240 ms, retargeting from the displayed scale without
jumping. Large changes select their destination band directly rather than visiting intermediate
bands. Scene/floor changes reset the band, while same-map point flights retain it. Position and
heading follow each display frame independently of the lower-frequency terrain sampling.

World persists one latest view in `localStorage["world-view"]`, with an internal `version: 1`.
It contains the public route, release/scene/level/floor, camera position/orientation/FOV, movement
speed and portable display options. The optional `graphics` flag distinguishes records
saved with the graphics picker from older experiments with reduced resolution or capped
textures. It is separate from shared map preferences and the renderer's
`noclip-point-view-v7:*` algorithm cache. Neither is migrated or overwritten. Scene environment
IDs and story overrides are intentionally excluded. Matching routes/releases resume the saved
camera after loading (including a scene reached by roaming); other links use their own target
framing while keeping lens, speed and display preferences. Release changes invalidate only the
saved position. Explicit incoming point/region requests take priority over restoration.
Writes are coalesced at 500 ms, deduplicated, and flushed on page hide; transient scene loads and
automatic flights do not overwrite the last stable view. Invalid/blocked storage is optional and
never blocks opening World. This is one last view per origin, not a per-point history.

The Dijiang interior starts at 10 m/s. Ctrl+wheel adjusts the ship speed independently of
the outdoor setting. Existing views retain their positions, lenses and outdoor speed.

Outdoor movement shares the minimap's cached ground sample (100 ms), falling back to the
selected floor elevation where terrain is unavailable. With the default speed trim, cruise eases
from 10 m/s within 5 m of ground to 50 m/s at 100 m clearance. Ctrl+wheel still adjusts the stored
speed trim. Ordinary cruise stays capped at 50 m/s. Use Space to ascend and Shift to descend.
Hold Tab for one-fifth speed or right mouse for fivefold boost. Slow takes priority when both are held.
Tab still navigates the UI outside flight. Automatic point/overview flight timings are unchanged.

Movement follows physical key positions. The camera bar uses the current keyboard layout for
the printed letters, independently of the interface language. Where the browser cannot supply a
layout it starts with WASD and learns each label from an unmodified press. Camera labels live
in the shared UI catalog and ship in the base font tier. Only changing digits roll, with reduced
motion following the system setting. Readouts use the renderer's existing 250 ms statistics
updates. Below 48 smoothed FPS they show fresh numbers directly and resume rolling above
53 FPS. This affects only the readout. Arabic, Devanagari, Hangul and Thai use local Noto subsets
loaded when the corresponding interface language is active.

## Photography

The renderer's Photography panel uses the same World panel shell and inherited fonts. Aperture
(f/1.4–f/32), focus distance and the depth-of-field toggle are saved in the existing `world-view`
record alongside FOV; older records retain the defaults for these optional settings. Preview's
“Focus on target” action sets the focus plane through the selected point and enables depth of
field. A target behind the camera produces a message instead of changing focus. The scene must
be active before this action is available.

The renderer includes physical foreground/background defocus and water depth, without adding
scene-package downloads. Moving-object motion and after-DoF transparent classification still
differ from the game; see the renderer's photography notes before claiming image parity.


## Game photo filters

World accepts `VITE_WORLD_FILTERS_URL` for the optional library exported by the renderer's
`filters` command. It passes the URL directly to the shared photo picker, so point URLs stay short.
Serve the exported JSON as game content alongside scene assets, rather than bundling it into Pages.
The picker uses the same World panel shell as scene and photography controls; exposure, tonemapping,
bloom and vignette switches remain in Display settings. The renderer's `feat/filters` branch is
retained separately for upstream work.

Panel expansion follows the OEM-SDK demo's 240 ms height animation and easing. The body remains
mounted, becomes non-interactive during collapse, and hides only after the animation. Retargeting
starts at the displayed height; cancelled animations cannot hide a reopened panel. Reduced-motion
preferences skip the height animation. The shared camera readout retains its original dark backing.
The right scrollport includes extra horizontal space for panel shadows without changing panel widths or screen positions.

For completed-profile point launches, a generation-bound obstruction preview can show the original
state for 800 ms after the camera flight arrives, then its authored result. The same panel offers original/result and replay.
Only controls proven to block the selected point view are changed. Leaving the point, changing the
preset or unmounting cancels playback; manual control edits take precedence. This displays settled
states, not simulated destruction particles or gameplay. Missing packed destruction states remain
explicitly unconfirmed context views.

## Ground journeys

World consumes the editable Ganglia workspace package. For solver behavior,
configuration and benchmark policy, start at the
[Ganglia package](../packages/ganglia/README.md).
