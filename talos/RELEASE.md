# Release runbook

Run commands from `talos/`. Configure both ignored files under `config/`
using their templates. Local publishing needs existing OSS/R2 credentials,
Cloudflare authentication, and the `atlos-cn` SSH alias for the server.

## Selective releases

For a request such as “ship this fix to CN”, start with the latest agreed
`main` and add only the task's intended changes. Keep parallel work separate.
The Git base and the set of deployed apps are separate decisions.

1. Refresh `origin/main` when using the upstream base. Check `git status -sb`,
   `git worktree list`, `git rev-list --left-right --count main...origin/main`
   and `git log --oneline --cherry-pick --right-only main...HEAD`. Inspect the
   actual diff, including staged, unstaged and new files. Resolve any local
   and upstream divergence in the candidate without moving anyone's branch.
2. From the original checkout, read the requested site's
   `.release-work/<target>-<channel>/published/.atlos-snapshot.json`.
   It records the last local release ID, source and any per-app revisions.
   For older receipts read the corresponding `.atlos-build.json` in the
   copied snapshot or default build. Check for live changes outside `main`,
   including per-app fixes. If A is already live and B is being prepared,
   carry A forward until it lands or is deliberately replaced. A separate
   unfinished C stays out. Compare CN and ORG independently.
3. Reuse the current source when it matches that selection. Otherwise prepare
   a build-only worktree from the chosen main commit and cherry-pick the
   selected commits in dependency order. For a mixed commit or dirty file,
   apply just the reviewed hunks to that worktree and commit the candidate
   locally. Review `git diff --stat main HEAD` and the diff from the previous
   release. Keep the candidate commit reachable for the next release.
   Use the matching [private inputs](README.md#talos) and run focused checks
   there. A separate output path alone does not isolate the source.
4. Build once. Publish from the original asset-complete checkout, using the
   absolute path to the reviewed artifact. Check any code shipped from outside
   that directory, such as Pages Functions, against the same selection.
   Serialize publications to the same
   site from the first upload through `ready`. If the previous release changed
   while building, account for its changes before publishing. No branch merge
   or push is needed.

| Difference from the target release | Smallest applicable operation |
| --- | --- |
| Only Intel or user hub, shared inputs unchanged | Build and publish with matching `--app intel` or `--app user-hub` |
| Main map, Layers, shared data, or several apps | Build the complete selected site and publish its changed resources |
| Only Worker implementation or World | Check and deploy just that service from matching source in the original checkout. Relink's social-preview and region helpers also feed site builds, so check their importers. |
| Existing validated build or interrupted upload | Use `run publish --dist-dir` or repeat the original command with `--resume` |

For a Relink-only change, use `pnpm worker relink check` and
`pnpm run test --app relink` before `pnpm worker relink deploy`. Do not use
an all-site deploy for a Worker fix.

For a CN code fix with unchanged OG inputs, build in the candidate's
`talos/`. Use a fresh path if reusing a commit with different build inputs.

```sh
candidate="$PWD/dist/releases/$(git rev-parse --short HEAD)/oss"
pnpm build --target cn --split-tiles --dist-dir "$candidate"
```

Use that absolute path in the original Atlos checkout's `talos/` to compare
with the local release and publish. If map coverage changed, run preflight
in the build checkout with its matching coverage files instead.

```sh
pnpm preflight --target cn --dist-dir "$candidate"
pnpm run publish --target cn --split-tiles --dist-dir "$candidate" --skip-og --verify-live
```

Use `--skip-og` only when the selected changes leave OG inputs intact.
Otherwise generate the matching images with `pnpm og --target cn` in the
build checkout and set `SEO_OG_OUTPUT_DIR` to its complete absolute
`seo-og/oss` directory for publication. ORG uses `org` and `seo-og/r2`.
Standalone apps take the parent of `intel/` or `me/` as `--dist-dir` and use
their own verification. Reserve `--only` for transport recovery since it
leaves the release partial. Report the candidate SHA, included and excluded
changes, each site's result and any live diagnostics separately.

### Separate tiles for release candidates

Use `--split-tiles` for full-site builds or deploys on CN and ORG. Keep it
on the publish command so the original checkout must support split builds.
Use ordinary builds for self-contained archives, previews, or publishing
with older tooling. Standalone app releases inherit the live site's tiles.

The application directory contains the satellite HTML entry, both map
bundles and a receipt binding them to the paths and SHA-256 hashes of the
tile images. Preflight checks that binding against the installed assets.
The first publish of a tile set freezes and verifies a copy in the original
checkout's `.release-work/tiles/<digest>/`. Its private assets must match
the candidate at that point. Subsequent publishes can reuse that copy
across sites and channels even after the build worktree is gone.

Keep the referenced sets for retries and rollback. They are independent of
the build cache and are not automatically deleted. A changed tile set needs
space for a new copy. The frozen copy has an independent digest cache.
Publication checks its paths and file identities against the build digest,
reading changed files again. The publishers still compare individual files and
generate indexes under the site directory. CN merges both trees in its
rsync or ZIP transfer. Never upload the application directory on its own.

## Normal release

Build, deploy, publish, package and OG commands default to ORG/R2. Select CN
or all targets explicitly; `deploy:all` always deploys both sites.

```sh
pnpm check
pnpm deploy:org                  # ORG / R2
pnpm deploy:all
pnpm deploy:all --resume           # continue a failed full deployment
pnpm deploy:all --verify-live      # request additional HTTP diagnostics
pnpm deploy:all --reconcile        # audit storage against local outputs
pnpm deploy:all --skip-og
pnpm deploy:all --keep-remote-objects
pnpm deploy:cn
pnpm deploy:org --channel beta
pnpm deploy:all --dry-run
```

`deploy:all` prepares data and fonts once, generates OG by default,
then builds/publishes both complete sites in parallel. Full deploys compile
the apps alongside each other and stage the public tree during compilation.
They retain the previous local build if compilation fails. CN publishes OSS and
stages a complete server directory with rsync before swapping `dist/`.
ORG publishes R2 and packages/deploys Pages.
Only after both sites succeed does it deploy relink. Single-site deployment
does not deploy shared Workers; search Worker publishing remains explicit.

### Recovery and storage checks

After an upload, entrypoint switch, finalization or relink failure, repeat the
same full-site command with `--resume`. Keep the original channel, targets,
artifact directory and publication flags. For example, an interrupted
`pnpm run publish --target org` resumes with
`pnpm run publish --target org --resume`. Starting without `--resume` starts
a new publication. Build or preparation failures before a site has a
checkpoint require a fresh run. A failed build leaves the previous retry
record intact until the next publication starts. Resume still needs the
matching artifact and remote release ID.

The local journal in `.release-work/` records the next step per site.
A failed upload can retry its storage stage. A completed upload skips directly
to the CN server swap or Pages deployment. After a successful switch, a
retry only finalizes the release. Already completed sites are checked against
the remote release ID and digest. If both sites completed and relink failed,
only the Worker deploy runs. A changed pending artifact, changed Worker inputs
or a superseding remote publication invalidates recovery. Standalone apps and
`--only` transports retain their separate verification rules.

Ordinary releases compare local file hashes against the previous successful
release. The first publication without a matching inventory performs a full
scan. Subsequent ones transfer changed files and check removed tile trees.
On incremental CN publishes, OSS copies the freshly uploaded point HTML to
its token alias within the bucket. A full scan compares aliases individually.
Changing either storage publisher invalidates the previous upload policy
for the first run on each site.
Use `--reconcile` after out-of-band storage changes, missing remote objects or
cache policy repairs. It forces listing and comparison, including OG unless
`--skip-og` was requested. Local file changes, including same-size replacements,
need no manual manifest edits.

`--keep-remote-objects` on deploy or publish defers R2/OSS tile, OG and
release-asset deletions for this run. Uploads (including overwrites), local
checks and release state still run normally. This does not
change the CN server directory swap, Pages or Worker deployment. Use it on
each retry; an ordinary later release can delete deferred objects.

`--skip-og` (alias `--skip-seo-og`) disables both generation and upload,
including old OG output. `--skip-subset` and `--skip-subset-fonts` are legacy
no-ops. Builds verify the fonts they emit. `--skip-intel` omits Intel,
its Pages routes and its links in the sitemap and `llms.txt`. The main site and
user hub remain required. Beta pages are marked noindex and omit the sitemap and
the generic social preview image.

Release preparation reuses the generated search index and relink previews
when their inputs and output files match. Use `pnpm data search-index` or
`pnpm data relink-preview` to regenerate either output directly.

Full local builds and deploys reuse the latest verified local build per site
and channel in the same checkout. Keep the previous output until the next
build finishes. A new `--dist-dir` under `dist/` can reuse it. Use a regular
pnpm install in the candidate checkout. External dependency symlinks disable
reuse. Remove `.cache/local-builds/<target>-<channel>.json` for a cold build.

The main map and Layers share a renderer. Changes under `src/pages/` or
`apps/layers/` rebuild both, including the point HTML bound to the new map
entry. Intel and user hub can rebuild separately. Shared inputs such as
app translations, fonts, dependencies and config invalidate all bundles.
Each staged site gets its own receipt and shared images from the selected
bundles. A complete cache hit still verifies the artifact. This selection
only saves compilation work. A full publish still covers the complete site.

Deployment checks data and complete artifacts. Types, lint and tests run
through `pnpm check` and CI. Each parallel site reports its result; a successful
external upload remains published if its peer fails. Server replacement retains
rollback on a failed directory swap. Dry-run prints commands/environment
overrides without generating, validating, packaging or uploading files; it does
not prove current artifacts are valid.

## Offline preflight

Install the matching [private build inputs](README.md#talos). In a UAT
checkout use a separate output directory to preserve any production build.

```sh
pnpm build --target org --channel beta --dist-dir dist/uat
pnpm preflight --target org --channel beta --dist-dir dist/uat
```

Preflight reads an existing full site and runs the local publish checks
for the receipt, resource destination and bundle references. It also compares
the packaged tiles with this checkout's coverage snapshots. Use the matching
source revision. No files are written and no remote state is read or changed.
Preflight prints the candidate source, the last local release when available
and a change summary when it has an inventory. Counts omit the build receipt
and generated tile indexes. These local counts describe artifact differences.
The publisher separately checks remote state before reusing the inventory.
This does not verify credentials, live services or the authentication backend.
For existing production builds use `pnpm preflight --target org` or
`pnpm preflight --target cn`.

## Independent publishing and recovery

```sh
pnpm build --target all
pnpm run publish                                # ORG: R2 + Pages
pnpm run publish --target cn                    # OSS + server
pnpm run publish --target cn --only oss
pnpm run publish --target cn --only server
pnpm run publish --target org                   # R2 + Pages
pnpm run publish --target org --only r2
pnpm run publish --target org --only pages
pnpm run publish --target org --only resources
```

Use **`pnpm run publish`**: `pnpm publish` is pnpm's registry command.
Publishing never rebuilds. `--dist-dir PATH` selects an extracted/offline
artifact instead of the default target directory.

Complete builds write `.atlos-build.json` with target, channel, source commit
and included apps. Publishing checks that receipt, app entrypoints/assets, SEO
point pages, robots and the production sitemap. Whole-site publishing rejects wrong-channel,
incomplete, main-only and source-only CI artifacts. Builds without a receipt need a fresh
complete build. The source commit records provenance and need not match the
current checkout, allowing recovery from an older built artifact.
Resource upload also checks the recorded CDN, bucket/endpoint and prefix against
the current configuration. Restore the matching configuration or rebuild if
they differ. Beta prefixes must differ from both configured and overridden
production prefixes.

```sh
pnpm build --target org --channel beta
pnpm run publish --target org --channel beta
pnpm run publish --target org --channel beta --only resources --skip-og
```

The CN server serves production only. CN beta offline/resource builds remain
available with `build --target cn --channel beta` and
`run publish --target cn --channel beta --only oss`; they cannot replace
the production server directory.

Pages always packages the complete ORG site, including Intel, user hub, point
aliases and route/cache configuration. Do not upload a standalone app directory
to the whole-site Pages project.

## Publishing one app

Intel and the user hub can be released without rebuilding the main site or
changing hosting. First establish a baseline with one successful full release
using these scripts (`pnpm deploy:org` or `pnpm deploy:cn`). Older releases do
not have the required snapshot and remote state. A full `pnpm run publish`
also establishes a baseline from an already-built complete artifact.

```sh
pnpm deploy:org --app intel
pnpm deploy:org --app user-hub
pnpm deploy:cn --app intel
pnpm deploy:org --app intel --channel beta

# Or build, inspect/test, and publish the same app artifact later:
pnpm build --target org --app user-hub
pnpm run publish --target org --app user-hub
```

Standalone builds go to `dist/apps/<target>-<channel>/intel` or `me`, and write
an app receipt with file hashes. They leave `dist/r2` and `dist/oss` intact.
`--dist-dir` selects the parent containing `intel/` or `me/` when building or
publishing an app. `--app main` remains a local partial build; publishing main
alone is unsupported. App publishing rejects `--only` and `--skip-intel`;
both resources and entrypoints must be published together. It skips OG work
and shared Worker deployment, including when targeting both sites.

Normal full releases save a hash inventory in
`.release-work/<target>-<channel>/published/.atlos-snapshot.json` and reuse
the existing `dist/r2` or `dist/oss` files for app composition. Keep that
build intact for standalone app releases. Replacing it with a different build
(including another channel) invalidates this baseline. Composed app releases
and custom artifact directories still get an independent copy. A complete
`--dist-dir` publication also saves its file inventory, so the next full
publish can transfer a delta even when the build directory changes. Remote state
records the ID and content digest under `<resource-prefix>/_release/<target>-<channel>/state.json`.
The snapshot is local to the publishing checkout: a different host/checkout,
missing snapshot, changed file, changed destination, source-only build, or
failed/transport-only last publication requires a full publish before releasing
an app. Keep `.release-work` when retaining the ability to publish apps.

App publishing verifies the snapshot against remote state and live HTML/entry
assets, then overlays the selected app into an isolated complete artifact under
`dist/releases/`. Other applications, main-site resources, SEO and root files
are preserved. Previous hashed app chunks are retained for open browser sessions;
colliding immutable filenames with different bytes are rejected. Per-app source
versions are recorded in the composed build receipt. Vite-bundled raster art
and fonts use the regional CDN's `assets/shared/<sha256-prefix>.<ext>` paths.
App receipts record their full digests. Both storage publishers finish uploading
these dependencies before the bundles and HTML that reference them. Entrypoint-only
recovery verifies the shared bytes at the artifact's CDN first. The original
app-local filenames remain available to historical pages. Runtime shared images and
archive text must match the published baseline; changing those requires a full
release. Pages receives the complete composed package. CN uploads the selected
app's OSS resources first, then swaps the composed complete server directory.
App uploads do not reconcile or prune main-site assets or tiles.

Release commands no longer create or consult local `.cache/release.lock` or
remote `_release/<target>-<channel>/lock.json` objects. Legacy lock files are
ignored; interrupted and failed releases can be retried without manual unlocks.
Run builds and releases from one checkout serially, and coordinate publications
to the same target/channel across hosts. `deploy:all` still manages its two
independent site pipelines in parallel.

Ctrl+C and SIGTERM cancel the command, terminate its child command trees and
prevent subsequent build/upload/Worker stages from starting. On POSIX systems,
unresponsive command groups are killed after five seconds; network calls cannot
keep a cancelled CLI running beyond the six-second shutdown deadline.

Remote state becomes `publishing` before uploads begin. After the site
transport succeeds and the local receipt is saved, the state becomes
`ready`. Before activating entrypoints, the publisher rechecks the release
ID after the storage upload. If another release has taken over, inspect the
new baseline and refresh the candidate. Same-site writers still need to
coordinate. The CLI reports these milestones separately. Post-deploy HTTP
checks run only with `--verify-live`. Failures emit a warning and leave
the successful publication intact. Live checks compare the HTML first and
then verify unique bundle URLs in batches of eight. Standalone composition still requires
the live baseline to match before changing any remote files. An incomplete
publication cannot serve as an app baseline. An already submitted Pages deployment or remote SSH
operation may still complete after the local command is cancelled; cancellation
does not roll back externally accepted work. A transport-only `--only`
publication records `partial` and requires a full publish to reestablish a
baseline.

Use the unified commands for **all** releases. Direct transport scripts, manual
Wrangler deployments and raw file uploads bypass release checks. Existing
out-of-band HTML changes are detected; simultaneous publications are not
serialized. Dry-run does not check the remote baseline. No command in this
workflow changes hosting configuration.

## OG images and Workers

```sh
pnpm og                                      # Generate ORG (default)
pnpm og --target all                         # Generate both targets
pnpm og --target org --channel beta
pnpm og --target cn --action publish
pnpm og --target org --action refresh         # Refresh state of existing images
pnpm worker search check
pnpm worker search deploy
pnpm worker relink check
pnpm worker relink deploy
```

OG output remains `../seo-og/oss` and `../seo-og/r2`. Incremental queues,
empty-directory deletion protection and full verification options remain in
the transport scripts. Worker commands never publish a site; builds never
publish a Worker.

Place finished bilingual 1200×630 JPEGs under `../seo-og/regions/{main,layer,satellite}/`.
Use four region covers and eighteen area covers per mode. Dijiang and Etchspace reuse their region covers for their single areas. Examples include
`region-VL.jpg` and `sub-OD.jpg`. Both targets copy the same artwork unchanged.
The build checks the mode-specific file, a legacy shared file directly under
`regions/`, and then the parent region's cover in the same mode for an area.
Missing artwork gets a localized map crop. Satellite links without satellite
coverage use the main map card. Day and night share one satellite cover.
Run `pnpm og --target all` to rebuild images. Rebuild both sites and relink
after changing covers to propagate the image digest in the preview URLs.
The generated `oss/` and `r2/` directories use flat filenames with a
`layer-` or `satellite-` prefix for alternate views.

## Offline packages

```sh
pnpm package                                  # ORG / prod archive (default)
pnpm package --target cn --channel prod
pnpm package --target org --channel beta
pnpm package --target org --channel prod --skip-build
pnpm package --target org --format pages --skip-build
```

Archive packages contain the complete artifact and receipt inside `dist/`,
plus SHA-256 and metadata files under `release-artifacts/`. Packaging still
prunes `clips/Jinlong`, loose files in `clips/`, and scripts under clips from
the copy, leaving the source build intact. `--output-dir PATH` overrides the
destination. Pages output defaults to `.pages-dist/org-prod` or
`.pages-dist/org-beta`.
Build and Pages destinations inside the checkout are limited to dedicated
subdirectories of `dist/` and `.pages-dist/`. External destinations must be
empty or contain a previous artifact marker; source directories and symlink
escapes are rejected before a directory can be emptied.

Transfer and extract an archive on a publishing host, then use:

```sh
pnpm run publish --target org --channel beta --dist-dir /path/to/extracted/dist
```

When Node is unavailable, the low-level server-only transport remains:
`bash scripts/deploy-cn-server.sh --skip-build --server-only --dist-dir PATH`.
It validates ZIP/root entrypoint structure but bypasses the unified receipt
check; prefer the unified command.

## Configuration and logs

| Target | Production | Beta |
| --- | --- | --- |
| CN | OSS + atlos-cn server | OSS resource/offline build only |
| ORG Pages | oem-root, main, opendfieldmap.org | oem-root-uatenv, beta, beta.opendfieldmap.org |

Pages values live in `scripts/pages-config.mjs`. Storage prefixes reuse
`web.build.deployChannels.{prod,beta}.{ossPrefix,r2Prefix}`. Existing
`DEPLOY_PREFIX`, `DEPLOY_PROD_PREFIX` and `DEPLOY_BETA_PREFIX` overrides
remain; command channels override `DEPLOY_CHANNEL`.
Set `PUBLISH_VERBOSE_SKIPS=1` for per-file skip logs. Clip reconciliation,
`SEO_UPLOAD_POINT_ALIASES` and OG verification run in the upload scripts.

Main Vite URLs use content hashes. The release state tracks versioned files
under `assets/` (including font shards), `intel/assets/`, `me/assets/`,
`layer/assets/`, `layer/regions/` and `layer/dial/`. A verified full release
starts a 14-day retention window for replaced files. Failed or partial releases
protect all assets they could have exposed until the next verified full
release. A rollback through the unified full publish command reuploads the
artifact and resets retirement for the assets it reactivates. Perform rollbacks
with the current publishing scripts and the archived build artifact.

Cleanup runs on full scans or when recorded retirements expire. It considers managed objects
last modified more than 14 days ago. Recorded retirements must also be at
least 14 days old. Objects with unknown retirement dates can qualify on
modification time alone. Active assets, `assets/shared/` and meshes referenced
by legacy region catalogs are protected. The legacy `ASSET_PRUNE_RETENTION_DAYS`
override has been removed.

Tiles and OG images are reconciled separately before the site entrypoints
are published. They do not have the 14-day grace period. Both map entries
use an 11-character base64url `v` query on the existing tile paths. A full
build shares tile revisions across both targets. Local source digests in
`.cache/tile-digests/` are reusable when device, inode, size, modification
and change timestamps match. Removing the cache forces a fresh read. Every
build still enumerates the tiles, and publishing verifies the packaged
bytes or the separate tile set. The revision calculation hashes
sorted paths and content per source and region, and per 8×8 block within
each zoom, floor and lighting mode.

`scripts/tile-baseline.json` is a fixed build input containing matching
regional and block digests. Keep it out of client bundles and never refresh
it as a release step. Unchanged blocks reuse the original regional URL.
Replacements and additions override just their blocks. Removed coordinates
leave coverage. A new region or more than 64 changed blocks in one source
and region uses its current whole-region digest instead. Crossing this
threshold in either direction can invalidate the entire region. Normal
builds require no previous deployment state or manual edits.

Keep `v` in both CDN cache keys. A resources-only upload cannot switch a
client to a new revision or coverage. Old sessions can still fetch a newer
image under an older query. Query versions do not preserve historical
objects or guarantee a clean rollback to a previously used URL.

The published `clips/_index/` and `satellite/_index/` JSON files describe
tile paths and coverage only. Generation time stays in the local build result
so R2 and OSS can skip unchanged indexes across releases. Finder's
`.DS_Store` metadata stays local and is omitted from tile indexes, resource
uploads, Pages packages and release ZIP archives. When repackaging an older
rollback, its ZIP copies of tile manifests are cleaned without changing the
source artifact.

Server overrides remain `ATLOS_CN_SSH_HOST` and `ATLOS_CN_REMOTE_DIR`.
The default remote path is `workspace/atlos-assets/_WORK_DIR/Atlos/talos`.
Keep SSH keys in local SSH configuration. CN uses rsync over SSH to compare
file contents and hard-link identical files from the active tree. After a
successful sync the old site remains as `dist.previous` until the next sync,
which moves it into a private staging directory and updates it there. This
reuses the previous links. Only the staged tree is reconciled, including
removals. The server needs room for changed bytes in both versions. Never
edit either tree in place, as unchanged files can share an inode.

Before the swap the server checks that the active build receipt still matches
the start of the sync. A failed final rename restores the prior site. An
interrupted swap that left only `dist.previous` is repaired on the next run.
The backup covers the server files alone. Use the archived artifact to roll
back OSS and the release state as well. The legacy Layers
JSON and permission rules still apply. The CLI times transfer and switch
separately.
Use `--reconcile` for a full storage scan and ZIP transfer. The low-level
script also defaults to ZIP, and old tile manifests requiring cleanup use ZIP
automatically, as do clients without rsync. ZIP releases discard the previous
tree after switching, so the next rsync starts cold. The remote account needs write
access, Bash, rsync and unzip.
If using an interface-specific SSH route, use the same route for rsync
and the final SSH swap. The OSS upload has its own network connection.
Existing Pages custom domains, redirects and Access settings
are managed in Cloudflare.

After publishing, inspect the main site, Intel, user hub, one point-share page,
referenced assets and cache headers on the intended production/beta domain.

## Shared build inputs

`pnpm data prepare` validates the manual point log and builds the sidebar
counts, additions and lazy ID lookup from the same effective rows. Counts
and progress share position representatives. Additions compare IDs against
the committed version baseline before deduplication. The sidebar sums the
subregion counts for larger scopes. Moving a point keeps its original
lookup shard. `pnpm data check` verifies both generated files.

Use `pnpm data markers` for a focused rebuild. It replaces the separate
`marker-stats` and `marker-lookup` commands. Only an explicit
`pnpm data marker-diff` additionally exports the review report to
`src/data/marker/diff.generated.json` and the current ID/type snapshot
to `scripts/logs/marker-version-new/`. For a game version transition,
review the snapshot before committing the next baseline and updating the
version in `scripts/build-marker-version-new.mjs`. Local logs are never
used as implicit build inputs.

Development and builds check coverage without rewriting tracked snapshots.
Only run `pnpm data tile-coverage` to adopt an intentional tile update, then
review both snapshots and refresh Atlos-assets. Main and Layers embed the same
search revisions, tile revisions and validated region index. Full sites
emit font catalogs once at the root. Standalone app artifacts keep their
own dependency manifests for comparison against the published baseline.

## Command migration

| Previous commands | Replacement |
| --- | --- |
| build:r2 / build:r2:beta / build:all | build --target org [--channel beta] / build --target all |
| build:intel[:r2] / build:user-hub[:r2] | build --app intel\|user-hub --target cn\|org |
| publish:web[:r2] / deploy:cn:server | run publish --target cn\|org [--only …] / deploy:cn |
| publish:web:r2:resources:beta | run publish --target org --channel beta --only resources |
| package:pages:org:* / publish:pages:org:* | package --target org --format pages / run publish --target org --only pages |
| release:package:* | package --target cn\|org --channel prod\|beta |
| build:seo:og:* / publish:seo:og:* | og --target … [--action build\|publish\|refresh] |
| build:prepare / individual generators and validators | data prepare / data <task> |
| type-check:* / test:user-hub | type-check --app … / test --app user-hub |
| Worker aliases / build --deploy | worker search\|relink check\|deploy |

The five old build/deploy orchestrators are removed. Individual generators and
transport implementations remain directly callable for focused maintenance.

## Region share links

The short-link Worker sends browsers directly to the final directory URL for
ORG points, app entries, Intel imports and published regions. CN accepts bare
point tokens directly. Keep the original query string except for a standalone
production region selector such as `/?r=WL`, which lands at `/r/WL/`.

Production publishes four regions and twenty areas at stable paths such as
`/r/WL/` and `/r/WL/OD/`. Each page has a self-canonical link and appears
once in the sitemap. Parameterized views such as `/layer/?r=WL&s=OD`
carry their own preview and canonicalize to the corresponding map page.
The standard sitemap has 26 URLs including the homepage and Intel.

The ORG Pages package reads the region catalog shipped with the site artifact.
Legacy artifacts without that catalog keep their original navigation.
Beta region previews carry text and `noindex` without image metadata.

CN production builds include prerendered share HTML under `seo/region-shares/`.
To enable it on the origin, install `config/nginx/atlos-region-seo.conf` in
`/etc/nginx/conf.d/`, and the other two files from that directory in
`/etc/nginx/snippets/`. Include `snippets/atlos-region-locations.conf` in the
HTTPS map and satellite server blocks. When the satellite host already redirects
`/` to `/satellite/`, keep that redirect and omit the conflicting exact root
location from its snippet. Update both snippets for the new subregion paths.
The exact entry locations work alongside
the existing asset and SEO point locations. Run `nginx -t` before reloading.
Verify through the CN CDN that the query parameters reach the origin and that
distinct region and subregion URLs receive their corresponding HTML. Legacy
artifacts fall back to their original static entries when a share file is absent.

## Layers

Full regional builds include the Layers application at `/layer/`. Install
`public/regions`, `public/dial/assets` and `.dial-runtime` under `apps/layers`
together from Atlos-assets. [Regeneration](apps/layers/README.md) requires
the original inputs and is separate from a site build.
The source-only CI build compiles Layers without the private assets. The CN
server archive includes the Layers shell, bundles, and region data.

The current Diorama loader supports a shared fallback catalog and one
self-contained catalog for each native region. Full builds combine the
raw JSON during packaging and hash only the published files. Production
requires the packed loader. Native Wuling builds omit the unused panel
mesh. Development reads the original exports.

On ORG, Pages serves the shell and bundles. Both entry bundles pin the region manifest
directory `layer/regions/<content-hash>/`. Both sites load those manifests,
hashed meshes under `layer/regions/`, and versioned Diorama data under
`layer/dial/` from the release channel’s resource CDN. Publish the resources
before switching the entrypoints. The CN server carries the original unversioned
JSON across directory swaps for older sessions. ORG redirects the old URLs to
the retained R2 objects. Vite builds the Diorama runtime as part of the app. Use the full publish flow to upload the CDN assets with the
web app. ORG Pages omits these assets because some meshes exceed the
[Pages file size limit](https://developers.cloudflare.com/pages/platform/limits/#file-size).

On CN, the apex Nginx site must serve the deployed `layer/index.html` and
`layer/` static files. If its existing directory handling does not send
`/layer` to `/layer/` with the query intact, add
`location = /layer { return 302 /layer/$is_args$args; }` to the apex server
block. Ensure `/layer/regions/` requests reach the static files and return 404
for missing assets. CN Layers builds use the release channel's OSS CDN prefix
for bundles and their CSS dependencies. The production apex redirects historical
same-origin requests for Layers bundles, hashed terrain and Diorama resources
to the production OSS CDN. Keep the redirect destination aligned with the
release resource prefix. ORG Pages gets its slash redirect from the package.

For the short domain, add a proxied DNS record for `layer.oem.re` in the
`oem.re` zone using the existing short-domain origin, and bind the explicit
`layer.oem.re/*` route to `oem-relink`. The Worker sends CN visitors to
`https://opendfieldmap.cn/layer/` and other visitors to
`https://opendfieldmap.org/layer/`, preserving query parameters. Verify both
regional releases before enabling the short-domain route.
