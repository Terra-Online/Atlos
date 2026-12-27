# Internal Canvas renderer

This is Atlos's internal Canvas renderer. `canvasMarkerStyle.ts` maps the official CSS class names. These modules are implementation details, not a public rendering or styling API.

- `markerModel`: explicit artwork (`SceneIcon`) and visual state, shared by both render backends.
- `markerViewport`: node-free Leaflet membership, positions, icon anchors and overlay ownership.
- `canvasMarkerSurface`: scene lifecycle, hit testing, visibility, display density and drawing coordination.
- `canvasMarkerPaint`: official artwork, typography and cached raster sprites. Settled opaque pulses reuse frame/foreground artwork and a shared ring clock; fades and geometry changes retain the original composite path. Sprite density is independent of viewport density; small sprites use at least 2× sampling, while the viewport uses `max(2, devicePixelRatio)`. Hit testing remains in CSS pixels.
- `canvasSpriteBatch` displays a preserved WebGL2 drawing buffer directly when the whole viewport fits. A scissor clips local work without changing the projection or subpixel sampling. Clamped buffers and local Canvas2D hover replays use a clipped `copy` from the same buffer in pixel-aligned chunks at the original density. A destination change requires a complete paint. Damage never resizes the drawing buffer. A 1024² staging canvas pins pending uploads until the GPU copies finish. Rendering uses no CPU pixel readback.
- `canvasMarkerMotion`: shared animation channels without shared mutable marker state.
- `clusterGroup`, `spatialClusters`, `canvasMarkerCluster`: spatial grouping and expansion to authored positions. Each type group retains up to four ordered geometry snapshots (8192 points total), with four scale/radius layouts per snapshot. These caches contain numeric coordinates and member indexes, never retired markers or maps. A zoom ending in the same layout preserves parent links and animation timelines; membership, CRS, scale, radius and icon-factory changes still reconcile.

Display changes invalidate cached poses without replacing marker identities or restarting animation channels.

## Retained GPU geometry

The planar surface can retain an ordered mesh when at least 24 representatives
are visible in the padded viewport. It waits for cluster motion and outgoing
ghosts to settle. The ordinary sprite batch handles smaller scenes, moving
clusters and the first few decoded icons. Retention can begin when 64 visible
icons or half the visible scene are ready, whichever comes first. Shared-depth
Layers rendering keeps its own context and does not create a planar mesh.

`canvasMarkerMesh` projects map coordinates in the vertex shader. A compact
coordinate table supplies viewport crossings. Hit tests, popovers and completion
badges project their candidates on demand using the same rendered camera. A
change to membership, artwork, position or order retires the mesh. Selection
edits update material references and group damage by shared animation clock.
Dense sweeps can split a large bounding rectangle into two smaller areas.

`canvasMarkerImages` packs each main image once per size into 1024² RGBA pages,
with a transparent sampling gutter. The image array is bounded by 256 pages
and device limits. A filter can reuse compatible pages or shrink the array
when repacking saves at least half. Region retirement releases it. Programs
survive reordering and are replaced on sprite density changes. Atlas statistics
cover the two sprite arrays and exclude the drawing buffer, masks, style data,
hover samples, decoded images and driver overhead.

`canvasMarkerMaterials` and `canvasMarkerMasks` share the painter's frame,
arrow, companion and label layers across images. The shader composes them
before applying group opacity. `canvasHoverBlend` evaluates the effect of
promoting each live target using the marker and the stack above it. Interrupted
promotions retain their weights. Larger histories use the local order replay.
Both paths preserve keyboard focus below the pointer target.

For scenes of at least 8192 entries, `canvasCoverage` computes conservative
drawing bounds over quarter-zoom intervals. A worker can prepare neighboring
intervals. Only the opaque interiors of later framed points can remove earlier
pixels. Pending decodes, fading occluders and unavailable intervals bypass the
cuts. A fixed camera with fully opaque framed points can retain the depth
prepass across selection edits. Camera, coverage, exclusion or buffer changes
invalidate it. These bounds never participate in hit testing.

## Interaction and lifetime

Visual updates are compared against the current artwork, motion, opacity and stack
before invalidating pixels. No-op state writes must not turn retained pans into repaint loops.
Region retirement releases Leaflet render objects while the data loader retains raw data.
During a region transaction, old pixels retire before the camera changes and drawing
resumes when the complete new membership and stored layer are committed. Ordinary
camera moves still paint synchronously. Discrete zooms paint after all cluster
groups reconcile in the same event turn, using the previous rendered camera for
transition origins; continuous wheel/pinch updates retain their synchronous paint. An art-URL index scopes decoded-image
invalidation to its users; removal and icon replacement release those references.
Outgoing cluster poses are indexed by marker so rapid aggregate replacement does
not repeatedly scan every outgoing point.
After region transitions settle, unused decoded assets are dropped and live atlas slots
are repacked only when at least half the texture allocation can be released.

Points and aggregate representatives create no icon elements, including detached elements.
`ViewportMarker.getElement()` returns `undefined`; membership and visibility callers use
the map and cluster groups instead. `SceneIcon` retains Leaflet's icon anchor contract
without calling `createIcon()`. Ordinary markers, no-frame artwork, sub-icons, tier
labels and cluster counts all enter the painter directly. State lives with logical
markers while filtering or aggregation removes their visible representation. There is
no point DOM parser or MutationObserver synchronization channel.

The surface hit index dispatches the original input through Leaflet's Canvas event
adapter. Preserve its preclick, FeatureGroup propagation, coordinates and
`bubblingMouseEvents` behavior, and explicitly check Leaflet's drag suppression before
dispatching a click. Native map controls and separate DOM labels/locator markers retain
their own event paths.

A single clipped button under the map container provides a bounded keyboard proxy,
independent of point count. Arrow keys change its logical target, offscreen navigation
pans to that point, and native button activation uses the same marker event path. Its
focus survives camera moves; removing a target releases that reference. It is an initial
navigation representation, not a complete screen-reader catalogue. Pointer hit testing
and ordinary interaction do not create or focus proxies per point. Further accessibility
work must keep this bounded scene architecture.

Damage bounds include shadows and decorations. All intersecting points are drawn in their existing order, including static points behind/above a pulse. Direct layer splitting is restricted to group opacity 1 because independently fading overlapping parts would change their appearance. Other reusable parts are first composed into one atlas sprite, so group opacity is applied once. Composition uses a separate scratch texture to avoid reading the atlas while it is attached for drawing. Slot reuse clears the sampling gutter on the GPU instead of uploading zero-filled pixel arrays. Per-part atlas bindings must be released on representation changes, visibility changes and removal.


The ordinary sprite path uses shared immutable artwork. A bounded
weak index reuses sprites still owned by entries after they leave the 512-item strong
cache; it does not share mutable animation state. The index is capped at 2048 keys and
cleared when display density changes or the map is destroyed. Region trimming preserves still-used sprites and removes those referencing retired assets. A separate 256-part LRU bounds shared atlas material. Cluster bodies and count badges reuse their native raster parts. Vector and unknown image formats retain whole-sprite rasterization on this path. Canvas2D materializes composed pixels lazily.

With a fixed camera, moving points and retiring cluster representatives damage
both their old and new extents. Sparse changes can use up to four disjoint GPU
regions. A pan on the ordinary path checks only the bands swept by the viewport
edges, including the additional width of companion icons.

The pan cache requests 128 CSS pixels of padding, capped at 150% of viewport backing
pixels. While the camera stays inside that coverage, Leaflet moves the retained image;
exhausted coverage triggers a synchronous repaint. Zooms retain that bounded backing
allocation to avoid driver stalls from shrinking and regrowing the drawing buffer.
Hit tests, viewport exit events and cluster transitions use the corresponding viewport
coordinates. There are no URL renderer switches or alternate experiment implementations.
The Canvas2D compatibility fallback remains available for unavailable/lost WebGL contexts.

## Verification

`scripts/check-canvas-browser.mjs` checks subpixel sampling, overlap order,
interrupted hover, click ownership, dense partial redraws, region replacement
and graphics context loss. `scripts/bench-webp-decode.mjs` tracks the rendered
entries for both direct and copied output. The first GPU submission alone
does not establish that artwork has decoded or completed its entrance fade.
`scripts/bench-runtime.mjs` compares frozen production
builds and optionally records a long-session replay, GC snapshots and DOM/listener counts.
Its results and heap snapshots are local ignored files; runtime code has no dependency
on them. Renderer stats do not poll `getError()`.

## Lasso selection

Map lasso input coalesces pointer movement, overlay layout, membership queries and
scene updates in the owner window's animation frame. Versioned coordinate columns
preserve dictionary order. A grid skips unchanged interior and exterior cells.
Visibility is refreshed on filter, hidden-completion and subregion changes.
Only rectangle crossings change preview state. Pointer-up uses its exact final
bounds and appends the result without a variadic call, even for selections
larger than the JavaScript engine's argument limit. The same map can reuse that
preview only when the previous, current and temporary selection snapshots
match. Manual and temporary selections keep their independent ownership.
Cancellation, unload and window migration release pending previews.
