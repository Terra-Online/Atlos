import { finishTasks } from './task-runner.mjs';
import { prepareDerivedData } from './lib/prepared-data.mjs';

// The two formats packages have separate browser and Node test projects.
const worldProjects = {
    'world-packer': ['tsconfig.json'],
    'world-viewer': ['tsconfig.app.json', 'tsconfig.node.json'],
    'world-format': ['tsconfig.lib.json', 'tsconfig.test.json'],
    'endfield-formats': ['tsconfig.lib.json', 'tsconfig.test.json'],
    'endfield-install': ['tsconfig.json'],
    'endfield-cli': ['tsconfig.json'],
};
export const worldPackages = Object.keys(worldProjects).map((name) => 'packages/' + name);
export const dataPackages = ['3d-data-builder', '@atlos/game-client', '@atlos/world-data'];

const scripts = {
    overrides: 'validate-marker-overrides.mjs',
    intel: 'validate-intel-data.mjs',
    locale: 'validate-locale-icu.mjs',
    'tile-coverage': 'generate-tile-coverage.mjs',
    markers: 'build-markers.mjs',
    'marker-diff': 'build-markers.mjs',
    'search-index': 'build-search-index.mjs',
    'relink-preview': 'build-relink-preview.mjs',
    seo: 'build-seo-pages.mjs',
};

const checkCoverage = runner => runner.run('node', ['./scripts/generate-tile-coverage.mjs', '--check']);

export const dataTask = async (runner, name = 'check') => {
    if (name === 'prepare') {
        await dataTask(runner, 'markers');
        await prepareDerivedData(runner, task => dataTask(runner, task), checkCoverage(runner));
    } else if (name === 'check') {
        for (const task of ['intel', 'locale'])
            await dataTask(runner, task);
        await checkCoverage(runner);
        await runner.run('node', ['./scripts/build-markers.mjs', '--check']);
    } else if (scripts[name]) {
        await runner.run(
            'node',
            [
                `./scripts/${scripts[name]}`,
                ...(name === 'marker-diff' ? ['--snapshot'] : []),
                ...(name === 'intel' && runner.env.ATLOS_SOURCE_ONLY === '1'
                    ? ['--source-only']
                    : []),
            ],
            name === 'seo'
                ? {
                      SEO_WRITE_ALL_POINT_FILES: '1',
                      SEO_SKIP_IMAGES: '1',
                  }
                : {},
        );
    } else {
        throw new Error(
            `Unknown data task: ${name}. Use prepare, check, ${Object.keys(scripts).join(', ')}.`,
        );
    }
};

export const prepareTypes = async (runner, app = 'all') => {
    if (['all', 'main', 'relink'].includes(app))
        await dataTask(runner, 'relink-preview');
};

export const typeCheck = async (runner, app = 'all', prepare = true) => {
    if (prepare) await prepareTypes(runner, app);
    const projects = {
        main: '.',
        intel: 'apps/intel',
        'user-hub': 'apps/user-hub',
        layers: 'apps/layers',
        world: 'apps/world',
        extractor: 'packages/world-packer',
        ganglia: 'packages/ganglia',
        search: 'oem-search',
        relink: 'oem-relink',
    };
    if (app !== 'all' && !projects[app])
        throw new Error(`Unknown type-check app: ${app}`);
    // Typed lint also uses these projects; keep memory use bounded on CI.
    for (const [name, project] of Object.entries(projects)) {
        if (app !== 'all' && app !== name) continue;
        if (name === 'extractor') {
            for (const [pkg, configs] of Object.entries(worldProjects))
                for (const config of configs)
                    await runner.run('pnpm', ['--filter', '@atlos/' + pkg, 'exec', 'tsc', '--noEmit', '--project', config]);
            for (const pkg of dataPackages)
                await runner.run('pnpm', ['--filter', pkg, 'typecheck']);
            continue;
        }
        const packageName = name === 'world'
            ? '@atlos/world'
            : name === 'ganglia' ? '@opendfieldmap/ganglia' : null;
        await runner.run('pnpm', [
            ...(packageName ? ['--filter', packageName] : []),
            'exec',
            'tsc',
            '--noEmit',
            '--project',
            packageName ? '.' : project,
        ]);
        if (name === 'world') await runner.run('pnpm', ['--filter', packageName, 'exec', 'tsc', '--noEmit', '--project', 'tsconfig.worker.json']);
    }
};

export const test = async (runner, app = 'all') => {
    if (
        !['all', 'main', 'intel', 'user-hub', 'scripts', 'relink', 'world', 'ganglia', 'layers'].includes(app)
    )
        throw new Error(`Unknown test app: ${app}`);
    if (app === 'all' || app === 'scripts')
        await runner.run('node', ['--test', './scripts/tasks.spec.mjs', './scripts/closure.spec.mjs', './scripts/package-pages.spec.mjs', './scripts/seo/core-sitemap.spec.mjs', './scripts/seo/region-catalog.spec.mjs', './scripts/seo/region-pages.spec.mjs', './scripts/seo-og-queue.spec.mjs', './scripts/lib/cdn-object-policy.spec.mjs', './scripts/lib/shared-assets.spec.mjs', './scripts/map-tiles.spec.mjs', './scripts/world-source.test.mjs', './scripts/world-cdn.test.mjs']);
    if (app === 'all' || app === 'main' || app === 'relink') {
        await runner.run('pnpm', [
            'exec',
            'vitest',
            'run',
            ...(app === 'all'
                ? []
                : app === 'main'
                  ? ['--exclude', 'oem-relink/**']
                  : ['oem-relink']),
        ]);
    }
    if (app === 'all' || app === 'ganglia')
        await runner.run('pnpm', ['--filter', '@opendfieldmap/ganglia', 'test']);
    if (app === 'all' || app === 'world') {
        await runner.run('pnpm', ['exec', 'vitest', 'run', '--config', 'apps/world/vitest.config.ts']);
        await runner.run('node', ['--test', '--test-concurrency=4', ...worldPackages.map((pkg) => pkg + '/**/*.test.ts')]);
        for (const pkg of dataPackages)
            await runner.run('pnpm', ['--filter', pkg, 'test']);
        await runner.run('node', ['--test', 'apps/world/dev/routing/dev-route-server.test.mjs', 'apps/world/dev/routing/route-worker.test.mjs',
            'apps/world/dev/routing/moving-coin.test.mjs', 'apps/world/bench/network.test.mjs']);
    }
    if (app === 'all' || app === 'layers')
        await runner.run('pnpm', ['--filter', '@atlos/layers', 'test']);
    if (app === 'all' || app === 'intel')
        await runner.run('pnpm', [
            'exec',
            'vitest',
            'run',
            '--config',
            'apps/intel/vitest.config.ts',
        ]);
    if (app === 'all' || app === 'user-hub')
        await runner.run('pnpm', [
            'exec',
            'vitest',
            'run',
            '--config',
            'apps/user-hub/vitest.config.ts',
        ]);
};

export const lint = async (runner, fix = false) => {
    await runner.run('node', ['./scripts/lint.mjs', ...(fix ? ['--fix'] : [])]);
};

export const checkDataAndTypes = async (runner, prepared = false) => {
    await dataTask(runner, 'check');
    if (!prepared) await prepareTypes(runner);
    await typeCheck(runner, 'all', false);
};

export const check = async (runner, prepared = false) => {
    if (!prepared) await prepareTypes(runner);
    await finishTasks([
        checkDataAndTypes(runner, true),
        lint(runner),
        test(runner),
    ]);
};
