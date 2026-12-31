# Endfield tools and viewer

Use Node 26 and run `pnpm install --frozen-lockfile` in Talos. Edit the files under
`source/` directly. They are part of the Talos workspace. The [original BSD Zero Clause
license](source/LICENSE) applies to the imported code from
[502y/endfield-noclip at f5208ada](https://github.com/502y/endfield-noclip/tree/f5208ada45ce3fa715283db2ce3847185145181d).
The [ordered Atlos changes and archive checksum](https://github.com/Terra-Online/Atlos/tree/e47d220a84ca36892889161f44bbe54c52b7bfb8/talos/integrations/noclip)
identify the common source and the PC 1.6.4 research variant.

- `packages/formats` decodes game files. `packages/install` owns the install session and selects the dynamic model layout.
  PC 1.6.4 is identified by build GUID and content hash. For another verified build, set
  `dynamicModel` in the private client config to an object containing its `contentHash` and
  `bytes` (96 or 104). Do not infer the layout from a successful read.
- `packages/cli` provides `pnpm ef`. `packages/game-data` shares offline scene inputs.
  Player physics and traversal normalization live in `packages/ganglia-data/src/extractor` under Talos.
- `apps/noclip/packer` provides `pnpm noclip`. External tools can use
  `node apps/noclip/packer/src/cli.ts` from this source tree. Use the package exports
  for direct access, including `@endfield/noclip-packer/pipeline/read-package` and
  `@endfield/noclip-packer/game/physical-input`. Explicit older external extractors keep
  their own `packages/extractor/src` entry points.
- `apps/noclip/format` defines the shared scene protocol. The viewer exposes its browser host
  and CPU-only offline imports separately. The World build receipt binds the actual rendering
  code, shaders, assets and locked dependencies to the delivery and output hashes.

Use `pnpm type-check --app extractor`, `pnpm type-check --app world` and `pnpm test --app world`.
Test package generation with a matching install and verify real rendering before changing
the scene format. Keep private config and exports outside the workspace sources. The default
package directory is `talos/.cache/endfield/packages`. Use `--config`, `--cache` and `-o` to select
existing local inputs, caches and outputs.

For the standalone viewer, run `pnpm --filter @endfield/noclip-viewer dev` with `NOCLIP_PACKAGES` and
`NOCLIP_RELEASES` pointing to the retained local data. `WORLD_ROUTING_DIRECTORY` and `WORLD_GAME_CONFIG`
configure route data and the private game configuration. Neither keys nor game content belong here.

## Native previews

`oem-views --preview` preserves scene generations and the original meshes and
texels. Each preview catalog pins the decoded core and boot archive digests.
First-view hints share normal archive ranges and GPU residency. Serve Brotli with
`Vary: Accept-Encoding` for whole startup and JSON files. Ranges always address
the unencoded shard representation.

An explicit colour layer
can replace selected sRGB maps at delivery time. The optional compact profile
also covers cutouts, decals and sky colour. Lean uses lower initial quality
and strips unused alpha on plain opaque base-only materials. All profiles
preserve geometry, normal maps and active alpha channels when used alone.
The separate experimental material and reflection layers
can deliver selected linear material maps, terrain normals and complete
HDR cubemap sets while leaving base colours native. These switches are opt-in.
The shared web packager
can pool identical stored assets across scenes. It commits the chosen codecs
to a separate HTTP release, so deployments that require native fallback
should serve the regular preview.
The native release remains independently usable. Never use the older experimental
whole-package optimizer to prepare this layer.

## Compatibility

The viewer reads noclip major package format v2. Pre-v2 archives require a repack.
Update all scenes in a catalog together; an OEM export validates each
package's format and source binding. Keep the deployed viewer and its immutable catalog paired until
the replacement release is validated.
Export companion and navigation metadata against the new states before rebaking point views with
`oem-views --rebuild`. The exporter and `oem-check` use the indexed `openTraversalPicks` profile,
matching World's default completed progression with doors open and activations enabled. Using only
completed progression produces different visibility keys and makes the frontend discard baked poses.
Offline decoding retains moving-row buffers and frames their initial path pose
without mutating shared decoded rows. It also builds the instance-group bounds used by the current
viewer. HTTP multi-range reads and single-range fallback both use the injected Atlos transport,
including their semantic resource-byte metadata. Publish the resulting immutable catalog only after `oem-check`
confirms complete pose coverage and generation/visibility bindings. A context-only fallback remains
an unconfirmed view.
