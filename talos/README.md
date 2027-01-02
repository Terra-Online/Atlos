# talos

Use Node 26 and the pinned pnpm version. From `Atlos/talos`, copy the two config templates
only on first setup. Keep credentials out of Git.

```sh
cp -n config/config.template.json config/config.json
cp -n config/config.r2.template.json config/config.r2.json
pnpm install --frozen-lockfile
```

For a public checkout, run `node scripts/tasks.mjs ci-build --source-only`.
For a full build or UAT, follow the [private Atlos-assets instructions](https://github.com/Terra-Online/Atlos-assets#install-into-atlos)
to install or update the assets before starting Talos.
The installer supplies tiles, icons, archives, fonts, region covers and
prepared Layers files. Only asset authors need game exports or Layers
`sources.json`. Configure the target CDN and prefixes for the environment
you want to compare. See [offline preflight](RELEASE.md#offline-preflight).

```sh
pnpm dev
pnpm dev:intel
pnpm dev:user-hub
```

The main dev server proxies the selected app at `/intel/` or `/me/`.

The workspace includes the World renderer, packer and Endfield tools. Start
with [World](docs/world.md) for ownership and deployment. For
`pnpm world:client` and `pnpm world:data`, see
[building selected scenes](docs/world-development.md#build-and-serve-selected-scenes).
For standalone solver development, see [Ganglia](packages/ganglia/README.md).

## Build and check

```sh
pnpm build                             # ORG full site including Layers
pnpm build --target cn                 # CN full site
pnpm build --target org
pnpm build --target all                # Prepare data/fonts once for both sites
pnpm build --target org --channel beta
pnpm build --app user-hub --target org  # Isolated standalone app build
pnpm check                             # Data, types, lint, all existing tests
pnpm check --build                      # Also build both targets; share preparation
pnpm type-check --app intel
pnpm run test --app user-hub
pnpm lint
pnpm lint:fix                           # Lint fixes only
pnpm format                            # Explicit source formatting
pnpm preview --outDir dist/r2
```

Outputs remain `dist/oss` (CN) and `dist/r2` (ORG); the default build and
preview target is ORG. Deployment, publishing, packaging, and OG generation
also default to ORG/R2. Select CN explicitly; build, deploy and OG also
support `--target all` for both sites. Builds use the [shared font catalog](scripts/fonts/README.md).
Vite reports emitted asset sizes and gzip sizes for each app.
Point-share OG builds use the web map's label styles and marker painter. Run
`pnpm exec playwright install chromium` once before generating new artwork.
Chromium draws each distinct label or icon at 108% around its map anchor.
OGs show the normally colored main icon and its floor badge.

Large OG batches distribute nearby points to CPU workers. Workers reuse the
fingerprinted WebP sources and browser artwork. Native workers share decoded
tiles in recyclable buffers and shade floor layers as they draw them. On macOS and Linux, a C++17 compiler and development headers for
Node, libjpeg-turbo and libwebp enable the local Node-API accelerator. It builds
on demand from `scripts/seo/native/frame.cc` into `.cache/seo/native`. Hosts
without that toolchain use Sharp workers. Set `SEO_OG_NATIVE=0` to exercise that
path. Small batches also reuse resized tiles from `.cache/seo/tiles`.

`pnpm og --target org` prioritizes generation speed. Add `--compact` to try
progressive layouts with the same JPEG quality-80 quantization. Each image
keeps the smallest candidate, including the original sequential encoding.
After a fast build, the persisted SHA-256 digest also lets the native backend
compact the existing JPEG directly. Missing digests, modified files and
unsupported JPEGs fall back to rendering from source.
An ordinary build reuses an up-to-date compact image. To explicitly rewrite
all outputs in fast mode, use `SEO_FORCE_IMAGES=1 pnpm og --target org`.

`SEO_MARKER_RASTER_CACHE=0` bypasses the on-disk marker sprite cache.
`SEO_OG_PIPELINE=legacy` selects the older JPEG compositing path.
`SEO_OG_CONCURRENCY` limits parallel point work; large batches additionally
limit worker threads by available CPU cores and tile memory.
Builds never publish. Main-only builds invalidate the full-site build receipt.
Intel and user-hub builds use isolated `dist/apps/<target>-<channel>/`
directories. After a full successful release establishes the baseline, use
`deploy:org --app intel|user-hub` (or `deploy:cn`) to publish one app safely.
See [RELEASE.md](./RELEASE.md).

Lint follows existing selector naming and CSS compatibility patterns.
Prettier runs separately. Type-aware ESLint covers all apps and both Workers;
Node maintenance scripts use JS correctness rules. Vite does not run lint.
Lint and default main-site tests use tracked and new non-ignored files, keeping
local scratch tests and generated artifacts outside the normal check.

GitHub runs lint, `node scripts/tasks.mjs ci-build --source-only`, root
Vitest, and script/app tests in parallel. The source build checks data and
types and compiles both targets without private icon/font/map assets. These
outputs stay on the runner and cannot be published. Normal local checks and
release builds require Intel's actual icon files.

## Publish

```sh
pnpm deploy:all                  # Both production sites, then relink Worker
pnpm deploy:all --skip-og        # Skip both OG generation and upload
pnpm deploy:cn                   # CN only: OSS and server
pnpm deploy:org                  # ORG only: R2 and Pages
pnpm deploy:org --channel beta
pnpm deploy:all --dry-run        # Print without executing
```

Deployment runs data and artifact checks. Run `pnpm check` separately for
types, lint and tests. See [RELEASE.md](./RELEASE.md) for independent publishing,
offline packages, target configuration and command migration.

## Data tools

Game content is supplied as processed artifacts. The commands below validate
and build frontend data from those artifacts.

```sh
pnpm data prepare
pnpm data check
pnpm data tile-coverage   # Only after intentional tile changes
pnpm data fonts --app intel
pnpm og --target org
pnpm worker search check
pnpm worker search deploy
```

`pnpm data --help` lists individual tasks. Unknown CLI values are rejected;
`--` separators are accepted.

For private map, font and icon prerequisites, follow
[local asset setup](docs/local-assets.md).

Development and builds check existing coverage snapshots. If they differ,
sync the matching Atlos-assets revision before regenerating any map data.

## UGC query rollout

Keep the current defaults until both API regions and their WAF allow the new
Bayes read paths. Set `VITE_UGC_READS=1` when building the web app and running
its browser tests to use `/ugc/v1` for image and comment queries. The recording
tool follows this build setting. Set the separate `UGC_READS` Worker binding to
`1` for short-link previews. Unset the relevant setting and rebuild or redeploy
to roll back. Writes, translations and file URLs stay on `/uploads/v1`.
Point details and hover previews still use the existing list contracts during
the migration so clients can display independently loaded sections.

## Comment screenshots

Signed-in authors can select or paste up to ten images per comment or reply
(15 MiB per file, 24 MiB total including retained images). Select a filename
to remove it, or use its diamond checkbox to hide that image until revealed.
Editing the spoiler setting reuses the uploaded file. Deploy the matching
Bayes attachment migration and Cor review console before publishing this client.
