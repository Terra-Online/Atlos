# noclip integration

`source.json` pins the source archive from `502y/endfield-noclip` on
`feat/traffic-optimization`. Atlos maintains its viewer host, photography, OEM package
contracts and export commands in the patches alongside that archive.

```sh
cd talos
pnpm noclip:prepare
pnpm install --frozen-lockfile
```

Preparation verifies the archive and applies the patches into ignored `.cache/noclip`.
Node 26 runs the shared formats, install and CLI packages under `packages/`, plus the
format, packer and viewer under `apps/noclip/`. World bundles the viewer through its
host export and uses the TypeGPU Vite plugin. The generated `packages/extractor` link
keeps existing local worker and benchmark paths pointing at the same packer source.
Preparation checks generated source for edits and retains local install and package
data across pin updates. Keep durable releases outside the generated tree.

Use the existing `pnpm dev:world`, `pnpm type-check --app world`, `pnpm test --app world` and
`pnpm build --app world` commands after preparation. World builds record the upstream commit and a
digest of the manifest and patches, so deployment checks the exact renderer inputs.

For the standalone viewer, run `pnpm --filter @endfield/noclip-viewer dev` with `NOCLIP_PACKAGES` and
`NOCLIP_RELEASES` pointing to the retained local data. `WORLD_ROUTING_DIRECTORY` and `WORLD_GAME_CONFIG`
configure route data and the private game configuration. Neither keys nor game content belong here.

The `web-preview.patch` layer adds a [native preview transport](../../docs/world-development.md#build-a-preview-from-a-verified-native-release).
`oem-views --preview` preserves scene generations and the original meshes and
texels. Each preview catalog pins the decoded core and boot archive digests.
First-view hints share normal archive ranges and GPU residency. Serve Brotli with
`Vary: Accept-Encoding` for whole startup and JSON files. Ranges always address
the unencoded shard representation.

An explicit [colour layer](../../docs/world-development.md#optional-avif-base-colour)
can replace selected sRGB maps at delivery time. The optional compact profile
also covers cutouts, decals and sky colour. Lean uses lower initial quality
and strips unused alpha on plain opaque base-only materials. All profiles
preserve geometry, normal maps and active alpha channels when used alone.
The separate experimental [material and reflection layers](../../docs/world-development.md#optional-avif-material-and-reflection-layers)
can deliver selected linear material maps, terrain normals and complete
HDR cubemap sets while leaving base colours native. These switches are opt-in.
The [shared web packager](../../docs/world-development.md#optional-shared-web-archives)
can pool identical stored assets across scenes. It commits the chosen codecs
to a separate HTTP release, so deployments that require native fallback
should serve the regular preview.
The native release remains independently usable. Never use the older experimental
whole-package optimizer to prepare this layer.

## updating

The current pin uses noclip major package format v2. Pre-v2 archives require a repack.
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
an unconfirmed view, not proof that the target is visible.

1. Fetch the chosen revision from the repository in `source.json`, including the traffic optimizations.
2. Regenerate `upstream.tar.gz` with `git archive --format=tar.gz <commit>`, record its commit
   and SHA-256 in `source.json`, and port each patch to that baseline. Review the package-format version
   before replacing the active viewer; a breaking format requires repacking the retained maps.
3. Run preparation, installation, World tests/type checking/build and the generated extractor tests.
   Check a real map, target framing, navigation and photography before accepting the migration.
4. Keep one current upstream archive. Ganglia is the editable `packages/ganglia` workspace
   package, shared by World and the extractor. Remove replaced upstream artifacts after
   validation; do not add old-format readers or keep backup source trees.

The patches migrate the previously committed implementation recorded by `migratedFrom` in
`source.json`. Future OEM-specific changes belong here or in `apps/world`. Renderer changes suitable
for upstream should be developed on a focused PR branch, then incorporated into these inputs until
accepted upstream. There is no integration branch or permanent repack checkout.
