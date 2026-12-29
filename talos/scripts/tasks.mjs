import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createRunner, finishTasks, runCli } from './task-runner.mjs';
import { createReleaseStore } from './release-store.mjs';
import { openProgress, uploadPolicy, writeChanges } from './release-progress.mjs';
import { buildClipIndex, buildCompressedTileCoverage } from './tile-index.js';
import { localBuildCache } from './lib/local-build-cache.mjs';
import { mapRevisions } from './lib/map-assets.mjs';
import { isManagedAsset, protectReleaseAssets, retireReleaseAssets, expiredReleaseAssets } from './lib/release-retention.mjs';
import {
    appReceipt,
    recordApp,
    composeApp,
    collectAppSharedAssets,
    saveSnapshot,
    digest,
    localSnapshot,
    previousInventory,
    releaseTiles,
    sourceTiles,
    tileDigest,
    hashFiles,
    verifyReferences,
    verifyPublishedSharedAssets,
    verifyLive,
    siteUrl,
} from './release-snapshot.mjs';
import { check, checkDataAndTypes, dataTask, lint, test, typeCheck } from './checks.mjs';
import { pagesConfig } from './pages-config.mjs';
import {
    targets,
    apps,
    receipt,
    verifyArtifact,
    resourceConfig,
    verifyOutput,
} from './release-artifact.mjs';
const help = `Usage: pnpm <command> [options]
  build       [--target cn|org|all] [--app main|intel|user-hub|layers|world]
  preflight   [--target cn|org] [--channel prod|beta] [--dist-dir PATH]
  deploy:all  [--skip-og] [--skip-subset]
  deploy:cn / deploy:org [--channel prod|beta] [--app intel|user-hub]
  run publish [--target cn|org] [--only oss|r2|server|pages|resources] [--app intel|user-hub]
  package     [--target cn|org] [--format archive|pages] [--skip-build]
  og          [--target cn|org|all] [--action build|publish|refresh] [--compact]
  worker      search|relink check|deploy
  check [--build] / lint / lint:fix / type-check / test
  node scripts/tasks.mjs ci-build --source-only  (CI runs lint and tests in separate jobs)
  type-check [--app main|intel|user-hub|layers|world|extractor|ganglia|relink|search]
  run test    [--app main|intel|user-hub|layers|world|ganglia|relink|scripts]
  data        prepare|check|overrides|intel|locale|tile-coverage|markers|marker-diff|search-index|relink-preview|seo
  data fonts  (generate shared immutable shards for all apps)
Common: --channel prod|beta, --dry-run, --help
CI source checks/builds: --source-only (omits private Intel icons; artifact cannot be published)
Build/deploy: --skip-intel; --skip-subset/--skip-subset-fonts are accepted legacy no-ops
Build/deploy: --split-tiles binds a full site to a separate, reusable tile set
Publish/deploy: --skip-og (alias --skip-seo-og), --keep-remote-objects (skip R2/OSS deletions)
Full publish/deploy: --resume (continue this release), --reconcile (full storage scan)
Publish/deploy: --verify-live (optional post-deploy HTTP diagnostics)
Build/publish/package: --dist-dir PATH (single target only)
Package: --output-dir PATH
Defaults: build/deploy/publish=org/prod; og=org/build; package=org/prod/archive.
Build and check never deploy. Dry-run only prints commands; it does not validate existing files.`;

const schemas = {
    preflight: ['target', 'channel', 'dist-dir'],
    build: [
        'split-tiles',
        'target',
        'channel',
        'app',
        'dist-dir',
        'skip-subset',
        'skip-subset-fonts',
        'skip-intel',
        'source-only',
    ],
    deploy: [
        'split-tiles',
        'resume', 'reconcile', 'verify-live',
        'app',
        'target',
        'channel',
        'skip-subset',
        'skip-subset-fonts',
        'skip-og',
        'skip-seo-og',
        'keep-remote-objects',
        'skip-intel',
    ],
    publish: [
        'split-tiles',
        'resume', 'reconcile', 'verify-live',
        'app',
        'target',
        'channel',
        'only',
        'dist-dir',
        'skip-og',
        'skip-seo-og',
        'keep-remote-objects',
        'skip-intel',
    ],
    package: [
        'target',
        'channel',
        'format',
        'skip-build',
        'dist-dir',
        'output-dir',
        'skip-subset',
        'skip-subset-fonts',
        'skip-intel',
    ],
    og: ['target', 'channel', 'action', 'compact'],
    worker: [],
    check: ['source-only', 'build', 'skip-subset', 'skip-subset-fonts'],
    'ci-build': ['source-only'],
    lint: [],
    'lint:fix': [],
    'type-check': ['app'],
    test: ['app'],
    data: ['app', 'source-only'],
};
const flags = new Set([
    'split-tiles',
    'resume', 'reconcile', 'verify-live',
    'compact',
    'skip-subset',
    'skip-subset-fonts',
    'skip-og',
    'skip-seo-og',
    'keep-remote-objects',
    'skip-intel',
    'skip-build',
    'dry-run',
    'help',
    'source-only',
    'build',
]);

export const parseTask = (argv, env = process.env) => {
    const [command = 'help', ...args] = argv.filter((arg) => arg !== '--');
    if (command === 'help' || command === '--help') return { command: 'help' };
    if (!schemas[command]) throw new Error(`Unknown command: ${command}`);
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: Object.fromEntries(
            [...schemas[command], 'dry-run', 'help'].map((name) => [
                name,
                { type: flags.has(name) ? 'boolean' : 'string' },
            ]),
        ),
    });
    if (values.help) return { command: 'help' };
    if (positionals.length && !['worker', 'data'].includes(command))
        throw new Error(`Unexpected arguments: ${positionals.join(' ')}`);
    const target = values.target || 'org';
    const channel = values.channel || env.DEPLOY_CHANNEL || 'prod';
    if (!['prod', 'beta'].includes(channel))
        throw new Error(`Unknown channel: ${channel}`);
    if (!['cn', 'org', 'all'].includes(target))
        throw new Error(`Unknown target: ${target}`);
    if (['preflight', 'publish', 'package'].includes(command) && target === 'all')
        throw new Error(`${command} requires a single target.`);
    if (values['dist-dir'] && target === 'all')
        throw new Error('--dist-dir requires a single target.');
    const allowedApps =
        command === 'type-check'
            ? ['all', ...Object.keys(apps), 'world', 'extractor', 'ganglia', 'search', 'relink']
            : command === 'test'
              ? ['all', ...Object.keys(apps), 'world', 'ganglia', 'relink', 'scripts']
              : ['all', ...Object.keys(apps), 'world'];
    if (values.app && !allowedApps.includes(values.app)) {
        throw new Error(`Unknown app: ${values.app}`);
    }
    if (values.app === 'world' && !['build', 'type-check', 'test'].includes(command))
        throw new Error('World builds and deploys independently; use pnpm world:build or pnpm world:deploy.');
    if (command === 'build' && values.app === 'all') delete values.app;
    if (values['split-tiles'] && (values.app || values['source-only']))
        throw new Error('--split-tiles requires a full build with private assets.');
    if (values.app && values['skip-intel'])
        throw new Error('--app and --skip-intel cannot be combined.');
    const only = values.only || 'all';
    if ((values.resume || values.reconcile) && (values.app || only !== 'all'))
        throw new Error('--resume and --reconcile require a full-site release.');
    if (['deploy', 'publish'].includes(command) && values.app) {
        if (!['intel', 'user-hub'].includes(values.app))
            throw new Error('App publishing supports intel or user-hub only.');
        if (only !== 'all')
            throw new Error(
                'App publishing requires both resources and site entrypoints; --only is not supported.',
            );
    }
    if (command === 'publish') {
        const allowed =
            target === 'cn'
                ? ['all', 'oss', 'server']
                : ['all', 'r2', 'resources', 'pages'];
        if (!allowed.includes(only))
            throw new Error(`Unsupported ${target} publish channel: ${only}`);
    }
    if (
        ((command === 'deploy' && target !== 'org') ||
            (command === 'publish' &&
                target === 'cn' &&
                ['all', 'server'].includes(only))) &&
        channel === 'beta'
    ) {
        throw new Error(
            'The CN server serves prod only. Use --target org for beta, or publish --target cn --only oss for beta resources.',
        );
    }
    const format = values.format || 'archive';
    if (command === 'package' && !['archive', 'pages'].includes(format))
        throw new Error(`Unknown package format: ${format}`);
    if (command === 'package' && format === 'pages' && target !== 'org')
        throw new Error('Pages packaging requires --target org.');
    const action = values.action || 'build';
    if (values.compact && action !== 'build') throw new Error('--compact applies to OG builds.');
    if (command === 'og' && !['build', 'publish', 'refresh'].includes(action))
        throw new Error(`Unknown OG action: ${action}`);
    if (
        command === 'worker' &&
        (positionals.length !== 2 ||
            !['search', 'relink'].includes(positionals[0]) ||
            !['check', 'deploy'].includes(positionals[1]))
    ) {
        throw new Error('Use worker search|relink check|deploy.');
    }
    if (
        command === 'data' &&
        (positionals.length > 1 || (values.app && positionals[0] !== 'fonts'))
    )
        throw new Error('Only data fonts accepts --app.');
    return {
        command,
        target,
        channel,
        only,
        resume: !!values.resume,
        reconcile: !!values.reconcile,
        verifyLive: !!values['verify-live'],
        format,
        action,
        compact: !!values.compact,
        positionals,
        app: values.app,
        distDir: values['dist-dir'],
        outputDir: values['output-dir'],
        skipBuild: !!values['skip-build'],
        skipIntel: !!values['skip-intel'],
        build: !!values.build,
        skipSubset: !!(
            values['skip-subset'] ||
            values['skip-subset-fonts'] ||
            env.SKIP_SUBSET_FONTS === '1'
        ),
        keepRemoteObjects: !!values['keep-remote-objects'] || env.ATLOS_KEEP_REMOTE_OBJECTS === '1',
        skipOg: !!(
            values['skip-og'] ||
            values['skip-seo-og'] ||
            (['deploy', 'publish'].includes(command) && values.app)
        ),
        dryRun: !!values['dry-run'],
        sourceOnly: !!values['source-only'],
        splitTiles: !!values['split-tiles'],
    };
};

const distPath = (runner, options, target) =>
    path.resolve(
        runner.root,
        options.distDir ||
            (options.app && options.app !== 'main'
                ? `dist/apps/${target}-${options.channel}`
                : `dist/${targets[target]}`),
    );
const appNames = (options) =>
    options.app
        ? [options.app]
        : Object.keys(apps).filter(
              (name) => !options.skipIntel || name !== 'intel',
          );
const targetNames = (options) =>
    options.target === 'all' ? Object.keys(targets) : [options.target];
const targetEnv = (options, target) => ({
    BUILD_TARGET: targets[target],
    DEPLOY_CHANNEL: options.channel,
    VITE_AUTH_BASE: `https://api.opendfieldmap.${target === 'cn' ? 'cn' : 'org'}`,
    SEO_SKIP_OG_UPLOAD: options.skipOg ? '1' : '0',
});

const verifyBuildOutput = async (runner, options, target) => {
    const dir = distPath(runner, options, target);
    await runner.local(`check build destinations for ${target}`, async () => {
        await verifyOutput(runner.root, dir);
        for (const name of appNames(options))
            await verifyOutput(
                runner.root,
                path.join(dir, apps[name]),
                'build',
                dir,
            );
    });
};

const fonts = async (runner, building = false) => {
    await runner.run('node', ['./scripts/fonts/catalog.mjs', ...(building ? ['--verify-on-build'] : [])]);
};

const prepare = async (runner, options) => {
    for (const target of targetNames(options)) {
        await verifyBuildOutput(runner, options, target);
    }
    const names = appNames(options);
    await finishTasks([
        ...(names.includes('main') || names.includes('layers') ? [dataTask(runner, 'prepare')] : []),
        ...(names.includes('intel') ? [dataTask(runner, 'intel')] : []),
        fonts(runner, true),
    ]);
};

const buildSite = async (runner, options, target, inspect) => {
    await verifyBuildOutput(runner, options, target);
    const dir = distPath(runner, options, target);
    const resources = await runner.local(
        `resolve ${target}/${options.channel} resources`,
        () => resourceConfig(runner.root, runner.env, options, target),
    );
    const cached = await inspect?.();
    if (cached?.matches) {
        await verifyArtifact(dir, options, target);
        console.log(`[build] reused verified ${target}/${options.channel} artifact`);
        return;
    }
    // Stage full deploys even when local reuse is unavailable.
    const stageDeploy = options.command === 'deploy' && !options.app;
    if (!cached && !stageDeploy && !options.splitTiles) return buildSiteAt(runner, options, target, dir, resources);
    if (runner.dryRun) {
        const work = path.join(path.dirname(dir), '.atlos-build-XXXXXX');
        await buildSiteAt(runner, options, target, path.join(work, 'site'), resources, work);
        console.log(`[build] install staged ${target} site at ${dir}`);
        return;
    }

    // Stage on the destination filesystem. A failed rebuild preserves the
    // previous verified site, and simultaneous builds never share Vite outputs.
    const destination = await fs.realpath(dir).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return dir;
    });
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const work = await fs.mkdtemp(path.join(path.dirname(destination), '.atlos-build-'));
    const site = path.join(work, 'site');
    let keepBackup = false;
    try {
        await buildSiteAt(runner, options, target, site, resources, work, cached);
        await cached?.record(site);
        // Overlapping builders can both finish. If another complete site won
        // the rename race, verify its destination again before replacing it.
        for (let attempt = 0; ; attempt++) {
            await verifyBuildOutput(runner, options, target);
            runner.signal?.throwIfAborted();
            const previous = path.join(work, 'previous-' + attempt);
            let moved = false;
            try {
                await fs.rename(destination, previous);
                moved = true;
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            try {
                await fs.rename(site, destination);
                break;
            } catch (error) {
                if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) continue;
                if (moved) {
                    try { await fs.rename(previous, destination); }
                    catch (restore) {
                        keepBackup = true;
                        throw new AggregateError([error, restore], `Could not restore site. Previous artifact: ${previous}`);
                    }
                }
                throw error;
            }
        }
    } finally {
        if (!keepBackup) await fs.rm(work, { recursive: true, force: true });
    }
};

const writeCnRegionShares = (runner, options, dir) =>
    runner.run('node', ['./scripts/seo/cn-region-shares.mjs', dir], targetEnv(options, 'cn'));

const buildSiteAt = async (runner, options, target, dir, resources, work, cached) => {
    const env = targetEnv(options, target);
    // Standalone apps build outside the complete artifact. Main-only builds
    // still invalidate the full-site receipt because Vite empties that root.
    await runner.local(`invalidate ${path.join(dir, receipt)}`, () =>
        fs.rm(path.join(dir, receipt), { force: true }),
    );
    const buildApp = async (name) => {
        const appDir = path.join(work || dir, apps[name]);
        if (options.app && name !== 'main')
            await runner.local(`invalidate ${name} app receipt`, () =>
                fs.rm(path.join(dir, apps[name], appReceipt), { force: true }),
            );
        const buildEnv = {
            ...env,
            NODE_ENV: 'production',
            BUILD_OUT_DIR: dir,
            ATLOS_SPLIT_TILES: options.splitTiles ? '1' : '0',
            ATLOS_SITE_FONT_OWNER: !options.app && name !== 'main' ? 'main' : '',
            ...(name === 'main' || name === 'layers' ? { ATLOS_MAP_REVISIONS: await runner.mapRevisions() } : {}),
            ...(name === 'user-hub' && runner.env.VITE_AUTH_BASE
                ? { VITE_AUTH_BASE: runner.env.VITE_AUTH_BASE }
                : {}),
        };
        if (work && name === 'main')
            return runner.run('node', ['./scripts/build-staged-main.mjs', dir], buildEnv);
        const args = ['build', '--logLevel', 'info', '--outDir', name === 'main' ? dir : appDir];
        if (work)
            return runner.run('node', [path.join(runner.root, 'node_modules/vite/bin/vite.js'), ...args],
                buildEnv, path.join(runner.root, 'apps', name));
        const filter = name === 'main' ? [] : ['--filter', `@atlos/${name}`];
        await runner.run('pnpm', [...filter, 'exec', 'vite', ...args], buildEnv);
    };
    const names = appNames(options);
    const standalone = names.filter((name) => name !== 'main');
    if (names.includes('main')) {
        const seo = () => runner.run('node', ['./scripts/build-seo-pages.mjs'], {
            ...env,
            SEO_PUBLIC_OUT_DIR: dir,
            SEO_SKIP_INTEL: names.includes('intel') ? '0' : '1',
            SEO_WRITE_ALL_POINT_FILES: '1',
            SEO_FORCE_POINT_FILES: '1',
            SEO_SKIP_IMAGES: '1',
        });
        if (work) {
            // Main empties its root. Build siblings beside it until all Vite
            // processes have exited, then install their complete directories.
            await finishTasks(names.map(async name => {
                if (await cached?.restore(name, name === 'main' ? dir : work)) return;
                await buildApp(name);
                if (name === 'main') await seo();
            }));
            for (const name of standalone) {
                const output = path.join(dir, apps[name]);
                await runner.local(`install staged ${name}`, async () => {
                    await fs.rm(output, { recursive: true, force: true });
                    await fs.rename(path.join(work, apps[name]), output);
                });
            }
        } else {
            await buildApp('main');
            await finishTasks([...standalone.map(buildApp), seo()]);
        }
        if (target === 'cn' && options.channel === 'prod')
            await writeCnRegionShares(runner, options, dir);
        if (options.channel === 'beta')
            await runner.local('omit the generic Beta cover', () =>
                fs.rm(path.join(dir, 'og_preview.jpg'), { force: true }));
    } else {
        await buildApp(standalone[0]);
    }
    await cached?.capture(dir, names);
    // Assemble shared font paths in order after the parallel app builds finish.
    for (const name of standalone) {
        const sharedAssets = await runner.local(`compose shared assets for ${name}`, async () => {
            const source = path.join(dir, apps[name], 'assets/fonts/shards');
            if (await fs.access(source).then(() => true, () => false)) {
                await fs.cp(source, path.join(dir, 'assets/fonts/shards'), { recursive: true });
                // Binaries are served once from the shared root. App-local
                // manifests retain the dependency contract for app publishes.
                for (const file of Object.keys(await hashFiles(source)))
                    if (file.endsWith('.woff2')) await fs.rm(path.join(source, file));
            }
            return collectAppSharedAssets(dir, name);
        });
        if (options.app)
            await runner.local(`record ${name} artifact`, async () => {
                await recordApp(
                    dir,
                    {
                        target,
                        channel: options.channel,
                        resources,
                        sharedAssets,
                        source: execFileSync('git', ['rev-parse', 'HEAD'], {
                            cwd: runner.root,
                            encoding: 'utf8',
                        }).trim(),
                        sourceDirty: !!execFileSync(
                            'git',
                            ['status', '--porcelain'],
                            { cwd: runner.root, encoding: 'utf8' },
                        ).trim(),
                        sourceOnly: !!options.sourceOnly,
                        builtAt: new Date().toISOString(),
                    },
                    name,
                );
            });
    }
    if (!options.app)
        await runner.local(
            `record and verify ${target}/${options.channel} full-site artifact`,
            async () => {
                const source = execFileSync('git', ['rev-parse', 'HEAD'], {
                    cwd: runner.root,
                    encoding: 'utf8',
                }).trim();
                const sourceDirty = !!execFileSync(
                    'git',
                    ['status', '--porcelain'],
                    { cwd: runner.root, encoding: 'utf8' },
                ).trim();
                const info = { target, channel: options.channel, source, sourceDirty, apps: appNames(options),
                    resources, sourceOnly: !!options.sourceOnly, archiveWebp: !options.sourceOnly, builtAt: new Date().toISOString() };
                if (options.splitTiles) {
                    info.tileDigest = runner.tileDigest;
                    // The publishers write indexes here. Satellite already has its SPA entry.
                    await fs.mkdir(path.join(dir, 'clips'), { recursive: true });
                }
                await fs.writeFile(path.join(dir, receipt), `${JSON.stringify(info, null, 2)}\n`);
                try {
                    await verifyArtifact(dir, options, target);
                } catch (error) {
                    await fs.rm(path.join(dir, receipt), { force: true });
                    throw error;
                }
            },
        );
};

const og = async (runner, options, target) => {
    const env = {
        ...targetEnv(options, target),
        SEO_OG_OUTPUT_DIR: `../seo-og/${targets[target]}`,
    };
    if (options.action === 'publish') {
        await runner.run(
            'node',
            [`./scripts/publish-seo-og-${target === 'cn' ? 'OSS' : 'R2'}.js`],
            env,
        );
    } else {
        await runner.run('node', ['./scripts/build-seo-pages.mjs'], {
            ...env,
            SEO_IMAGE_ONLY: '1',
            ...(options.compact ? { SEO_OG_COMPACT: '1' } : {}),
            SEO_OG_REFRESH_STATE_ONLY: options.action === 'refresh' ? '1' : '0',
        });
    }
};

const packagePages = async (runner, options) => {
    await runner.run(
        'node',
        [
            './scripts/package-pages.mjs',
            '--target',
            'org',
            '--channel',
            options.channel,
            '--dist-dir',
            distPath(runner, options, 'org'),
            ...(options.outputDir ? ['--output-dir', options.outputDir] : []),
            ...(options.skipIntel ? ['--skip-intel'] : []),
        ],
        targetEnv(options, 'org'),
    );
};

const verifyPublish = async (runner, options, target, dir) => {
    const info = await verifyArtifact(dir, options, target);
    if (!['server', 'pages'].includes(options.only)) {
        const resources = await resourceConfig(
            runner.root,
            runner.env,
            options,
            target,
        );
        if (JSON.stringify(resources) !== JSON.stringify(info.resources))
            throw new Error(
                'Artifact resource destination differs from the current configuration. Rebuild or restore the matching publishing configuration.',
            );
    }
    return info;
};

// Check the packaged tiles, including day/night and floor coverage, without
// generating publisher indexes or opening a remote release store.
const preflight = async (runner, options) => {
    const { target } = options;
    const dir = distPath(runner, options, target);
    const info = await verifyPublish(runner, options, target, dir);
    const origin = await siteUrl(runner, options, target);
    const tiles = info.tileDigest && await sourceTiles(runner.root, info.tileDigest);
    const inventory = await verifyReferences(dir, info, origin, tiles);
    const files = Object.keys(inventory);
    for (const [source, snapshot] of [['clips', 'tileCoverage'], ['satellite', 'satelliteCoverage']]) {
        const expected = JSON.parse(await fs.readFile(path.join(runner.root, 'src/data/map', snapshot + '.json'), 'utf8'));
        const paths = files.filter(file => file.startsWith(source + '/')).map(file => file.slice(source.length + 1));
        if (!isDeepStrictEqual(buildCompressedTileCoverage(paths), expected.regions))
            throw new Error(`Built ${source} coverage differs from ${snapshot}.json. Check Atlos-assets and rebuild.`);
    }
    console.log(`[preflight] ${target}/${options.channel}: ${files.length} files, ${info.apps.join(', ')}, ${info.resources.assetsHost}`);
    const saved = await localSnapshot(runner, target, options.channel);
    const source = site => [site.source || 'unknown', site.sourceDirty && '(dirty)',
        ...Object.entries(site.appVersions || {}).map(([app, version]) =>
            `${app}=${version.source}${version.sourceDirty ? ' (dirty)' : ''}`),
    ].filter(Boolean).join(' ');
    console.log(`[preflight] candidate ${source(info)}`);
    if (!saved) return;
    console.log(`[preflight] local baseline ${saved.id} ${source(saved)}`);
    if (!saved.files) return;
    // These indexes are generated at publish time and may not exist yet.
    const changes = new Map();
    for (const file of new Set([...files, ...Object.keys(saved.files)])) {
        if (inventory[file] === saved.files[file] || file === receipt || /^(clips|satellite)\/_index\//.test(file)) continue;
        const group = file.startsWith('seo/points/') ? 'seo/points' :
            file.includes('/') ? file.split('/')[0] : 'root';
        const counts = changes.get(group) || { written: 0, removed: 0 };
        if (Object.hasOwn(inventory, file)) counts.written++;
        else counts.removed++;
        changes.set(group, counts);
    }
    console.log('[preflight] artifact changes (+new/modified -removed):',
        [...changes].map(([group, counts]) => `${group} +${counts.written} -${counts.removed}`).join(', ') || 'none');
};

const publishTransports = async (runner, options, target, info, changes = '') => {
    const dir = distPath(runner, options, target);
    const env = {
        ...targetEnv(options, target),
        DIST_DIR: dir,
        ATLOS_TILE_DIR: options.tileDir || '',
        ATLOS_RELEASE_CHANGES: changes,
        ...(options.reconcile ? { SEO_OG_FORCE_VERIFY: '1' } : {}),
        ATLOS_KEEP_REMOTE_OBJECTS: options.keepRemoteObjects ? '1' : '0',
        PUBLISH_APP_PATH: options.app ? apps[options.app] : '',
        PUBLISH_SHARED_ASSETS: JSON.stringify(info?.appVersions?.[options.app]?.sharedAssets || []),
    };
    if (target === 'cn') {
        if (options.only === 'oss')
            await runner.run('node', ['./scripts/publish-oss.js'], env);
        else
            await runner.run(
                'bash',
                [
                    './scripts/deploy-cn-server.sh',
                    '--skip-build',
                    '--dist-dir',
                    dir,
                    ...(!options.reconcile ? ['--rsync'] : []),
                    '--server-only',
                ],
                env,
            );
    } else {
        if (options.only !== 'pages')
            await runner.run('node', ['./scripts/publish-R2.js'], {
                ...env,
                R2_UPLOAD_PROFILE:
                    options.only === 'resources' ? 'resources' : 'full',
            });
        if (['all', 'pages'].includes(options.only)) {
            await packagePages(runner, options);
            const config = pagesConfig[options.channel];
            await runner.run(
                'pnpm',
                [
                    'exec',
                    'wrangler',
                    'pages',
                    'deploy',
                    `.pages-dist/org-${options.channel}`,
                    '--project-name',
                    config.project,
                    '--branch',
                    config.branch,
                ],
                env,
            );
        }
    }
};

const publish = async (runner, options, target) => {
    let dir = distPath(runner, options, target);
    if (runner.dryRun) {
        console.log(
            `[release] ${options.app ? 'verify published baseline and compose app' : 'validate full artifact'}, publish and save verified snapshot`,
        );
        if (options.resume) {
            console.log('[release] resume only pending stages after checking local and remote release IDs');
            return;
        }
        if (options.app)
            dir = path.join(runner.root, 'dist/releases', `${target}-${options.channel}-COMPOSED`);
        const transport = { ...options, distDir: dir };
        if (target === 'cn' && options.only === 'all') {
            await publishTransports(runner, { ...transport, only: 'oss' }, target);
            await publishTransports(runner, { ...transport, only: 'server' }, target);
        } else await publishTransports(runner, transport, target);
        return;
    }
    // Reject invalid artifacts before contacting storage.
    const verified = options.app ? undefined : await verifyPublish(runner, options, target, dir);
    const store = await (runner.releaseStore || createReleaseStore)(
        runner,
        options,
        target,
    );
    const previous = await store.read();
    const step = runner.progress?.sites[target];
    if (options.resume) {
        if (!step || !previous || !['upload', 'entry', 'finalize'].includes(step.stage) || step.id !== previous.id)
            throw new Error(`Cannot resume ${target}: missing checkpoint or remote release changed.`);
        if (previous.status === 'ready' && previous.digest === step.digest) {
            console.log(`[release] ${target}: already published, skipping transfers`);
            return;
        }
        if (previous.status !== 'publishing')
            throw new Error(`Cannot resume ${target}: remote release is no longer pending.`);
    }
    if (options.app)
        dir = await composeApp(
            runner,
            options,
            target,
            dir,
            previous,
        );
    if (target === 'cn' && options.app === 'layers') await writeCnRegionShares(runner, options, dir);
    const info = verified ?? await verifyPublish(runner, options, target, dir);
    const origin = await siteUrl(runner, options, target);
    const tiles = await releaseTiles(runner, info);
    const files = await verifyReferences(dir, info, origin, tiles?.files);
    // The storage publishers regenerate these deterministic files. Include them
    // in the receipt before computing a delta or binding a retry to the artifact.
    if (runner.progress) {
        const inventory = Object.keys(files);
        for (const source of ['clips', 'satellite']) {
            const index = await buildClipIndex({ distDir: dir, source, files: inventory });
            if (!index.generated) continue;
            const prefix = source + '/_index/';
            for (const file of inventory) if (file.startsWith(prefix)) delete files[file];
            const generated = await hashFiles(path.join(dir, prefix));
            for (const [file, hash] of Object.entries(generated)) files[prefix + file] = hash;
        }
    }
    if (options.only === 'pages' || options.only === 'server')
        await verifyPublishedSharedAssets(runner, files, info, origin);
    const assets = Object.keys(files).filter(isManagedAsset);
    const protectedAssets = protectReleaseAssets(previous?.assets, assets);
    const fingerprint = digest(files);
    if (step && step.digest !== fingerprint)
        throw new Error(`Cannot resume ${target}: artifact changed.`);
    const id = step?.id ?? randomUUID();
    const inventory = runner.progress && (!step || step.stage === 'upload')
        ? await previousInventory(runner, options, target, step ? step.baseline : previous)
        : undefined;
    const baseline = step?.baseline ?? (inventory && {
        id: previous.id, digest: previous.digest, policy: previous.policy, status: previous.status,
    });
    const fullScan = !step || step.stage === 'upload' ? !inventory : step.fullScan;
    const record = stage => runner.progress?.record(target, { stage, digest: fingerprint, id, fullScan, baseline });
    const checkPending = async () => {
        const current = await store.read();
        if (current?.id !== id || current.status !== 'publishing')
            throw new Error(`Another publication replaced this release. Recheck ${target} before publishing.`);
    };
    if (!step) {
        runner.signal?.throwIfAborted();
        await store.write({ status: 'publishing', id, assets: protectedAssets });
        record('upload');
    }
    const transport = { ...options, distDir: dir, tileDir: tiles?.dir };
    if (options.only !== 'all') {
        await publishTransports(runner, transport, target, info);
    } else {
        if (!step || step.stage === 'upload') {
            const changes = await writeChanges(runner.root, files, inventory);
            try {
                await publishTransports(runner, { ...transport, only: target === 'cn' ? 'oss' : 'r2' }, target, info, changes);
                record('entry');
            } finally {
                if (changes) await fs.rm(changes, { force: true });
            }
        }
        if (step?.stage !== 'finalize') {
            // Resource uploads may take minutes. Do not activate a stale site
            // if another publisher took over in the meantime.
            await checkPending();
            await publishTransports(runner, { ...transport, only: target === 'cn' ? 'server' : 'pages' }, target, info);
            record('finalize');
        }
    }
    if (options.only === 'all') {
        console.log(`[release] ${target}: site deployed, saving release state`);
        const state = await saveSnapshot(
            runner,
            options,
            target,
            dir,
            id,
            files,
            info,
            tiles?.files,
        );
        runner.signal?.throwIfAborted();
        const now = Date.now();
        state.assets = options.app
            ? protectedAssets
            : retireReleaseAssets(protectedAssets, assets, now);
        await checkPending();
        await store.write(state);
        console.log(`[release] ${target}: ready`);
        if (options.verifyLive) runner.afterPublish.push(async () => {
            try {
                await verifyLive(runner, dir, info, origin);
                console.log(`[release] ${target}: live verification passed`);
            } catch (error) {
                runner.signal?.throwIfAborted();
                console.warn(`[release] ${target}: site deployed, live verification failed: ${error.message}`);
            }
        });
        if (!options.app && !options.keepRemoteObjects &&
            (fullScan || expiredReleaseAssets(state.assets, now).length)) runner.afterPublish.push(async () => {
            try {
                await store.deleteAssets(id);
            } catch (error) {
                console.warn(`[release] asset cleanup did not complete: ${error.message}`);
            }
        });
    } else {
        runner.signal?.throwIfAborted();
        await checkPending();
        await store.write({ status: 'partial', id, assets: protectedAssets });
    }
};

// allSettled waits for both sites before reporting partial success or deploying the shared Worker.
const sitePipelines = async (options, action) => {
    const names = targetNames(options);
    const results = await Promise.allSettled(names.map(action));
    results.forEach((result, index) =>
        console.log(
            `[${options.command}] ${names[index]}: ${result.status === 'fulfilled' ? 'succeeded' : result.reason.message}`,
        ),
    );
    if (results.some((result) => result.status === 'rejected'))
        throw new AggregateError(
            results
                .filter((result) => result.status === 'rejected')
                .map((result) => result.reason),
            `${options.command} failed; see site results above.`,
        );
};

const buildCheckedSites = async (runner, options) => {
    await fonts(runner, true);
    await sitePipelines({ ...options, target: 'all' }, (target) =>
        buildSite(runner, options, target),
    );
};

const executeTask = async (argv, dependencies = {}) => {
    const options = parseTask(argv, dependencies.env);
    if (options.command === 'help') {
        console.log(help);
        return;
    }
    const runner = createRunner({
        ...dependencies,
        env: {
            ...(dependencies.env || process.env),
            ATLOS_SOURCE_ONLY: options.sourceOnly ? '1' : '0',
        },
        dryRun: options.dryRun,
    });
    runner.releaseStore = dependencies.releaseStore;
    runner.afterPublish = [];
    const checkpoint = async () => {
        if (runner.dryRun || options.app || options.only !== 'all') return;
        runner.uploadPolicy = uploadPolicy(runner.env, options);
        runner.progress = await openProgress(runner, options);
    };
    // Share one revision calculation across targets and map entrypoints.
    // It runs only after data preparation and on a build cache miss.
    let revisions;
    runner.mapRevisions = () => {
        if (runner.dryRun || options.sourceOnly) return '';
        const files = options.splitTiles ? {} : undefined;
        return revisions ??= mapRevisions(runner.root, files).then(value => {
            if (files) runner.tileDigest = tileDigest(files);
            return JSON.stringify(value);
        });
    };
    runner.fetch = (url, init = {}) =>
        (dependencies.fetch || globalThis.fetch)(url, {
            ...init,
            signal:
                runner.signal && init.signal
                    ? AbortSignal.any([runner.signal, init.signal])
                    : runner.signal || init.signal,
        });
    if (options.app === 'world' && options.command === 'build') {
        if (options.distDir || options.outputDir) throw new Error('World builds to its dedicated dist/world directory.');
        await runner.run('node', ['./scripts/world.mjs', 'build']);
        return;
    }
    switch (options.command) {
        case 'build':
        case 'deploy': {
            const caches = new Map(targetNames(options).map((target) => [
                target, localBuildCache(runner, options, target, distPath(runner, options, target)),
            ]));
            if (!options.resume) await prepare(runner, options);
            if (options.command === 'deploy' && !options.skipOg && !options.resume) {
                for (const target of targetNames(options))
                    await og(runner, { ...options, action: 'build' }, target);
            }
            if (options.command === 'deploy') await checkpoint();
            await sitePipelines(options, async (target) => {
                if (!options.resume) await buildSite(runner, options, target, caches.get(target));
                if (options.command === 'deploy')
                    await publish(runner, options, target);
            });
            if (
                options.command === 'deploy' &&
                options.target === 'all' &&
                !options.app
            ) {
                console.log('[release] both sites ready, deploying relink');
                await runner.run('pnpm', [
                    '--filter',
                    'oem-relink',
                    'run',
                    'deploy',
                ]);
                console.log('[release] relink deployed');
            }
            runner.progress?.finish();
            break;
        }
        case 'preflight':
            await runner.local('verify full site and map coverage', () => preflight(runner, options));
            break;
        case 'publish':
            await checkpoint();
            await publish(runner, options, options.target);
            runner.progress?.finish();
            break;
        case 'package':
            if (!options.skipBuild) {
                await prepare(runner, options);
                await buildSite(runner, options, options.target);
            }
            await runner.local('verify package source artifact', () =>
                verifyArtifact(
                    distPath(runner, options, options.target),
                    options,
                    options.target,
                ),
            );
            if (options.format === 'pages') await packagePages(runner, options);
            else
                await runner.run(
                    'node',
                    [
                        './scripts/package-dist.mjs',
                        '--skip-build',
                        '--target',
                        options.target,
                        '--channel',
                        options.channel,
                        '--dist-dir',
                        distPath(runner, options, options.target),
                        ...(options.outputDir
                            ? ['--output-dir', options.outputDir]
                            : []),
                        ...(options.skipIntel ? ['--skip-intel'] : []),
                    ],
                    targetEnv(options, options.target),
                );
            break;
        case 'og':
            for (const target of targetNames(options))
                await og(runner, options, target);
            break;
        case 'worker':
            if (options.positionals[0] === 'relink')
                await dataTask(runner, 'relink-preview');
            await runner.run('pnpm', [
                '--filter',
                `oem-${options.positionals[0]}`,
                'run',
                options.positionals[1] === 'check' ? 'type-check' : 'deploy',
            ]);
            break;
        case 'data':
            if (options.positionals[0] === 'fonts')
                await fonts(runner);
            else await dataTask(runner, options.positionals[0]);
            break;
        case 'ci-build':
            await dataTask(runner, 'prepare');
            await checkDataAndTypes(runner, true);
            await buildCheckedSites(runner, options);
            break;
        case 'check':
            if (options.build) await dataTask(runner, 'prepare');
            await check(runner, options.build);
            if (options.build) await buildCheckedSites(runner, options);
            break;
        case 'type-check':
            await typeCheck(runner, options.app);
            break;
        case 'test':
            await test(runner, options.app);
            break;
        case 'lint':
        case 'lint:fix':
            await lint(runner, options.command === 'lint:fix');
            break;
    }
    await finishTasks(runner.afterPublish.map(run => run()));
};

export const runTask = executeTask;

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    runCli(async (signal) => {
        const args = process.argv.slice(2);
        try {
            await runTask(args, { signal });
        } catch (error) {
            if (['deploy', 'publish'].includes(args[0]) && !args.some(arg => /^--(app|only|resume)(=|$)/.test(arg)))
                console.warn('[release] If all sites reached upload, rerun the same command with --resume to continue.');
            throw error;
        }
    });
}
