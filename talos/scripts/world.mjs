import fs from 'node:fs/promises';
import path from 'node:path';
import { build, loadEnv } from 'vite';
import { execFileSync } from 'node:child_process';
import { createRequire, findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createRunner, ROOT } from './task-runner.mjs';
import { hashFiles } from './release-snapshot.mjs';
import { verifyOutput } from './release-artifact.mjs';
import { prepare } from './noclip.mjs';
import { documentHints, openingRanges, verifyEditions } from './world-cdn.mjs';
import { syncFonts } from './fonts/catalog.mjs';

const command = process.argv[2];
if (!['build', 'deploy'].includes(command)) throw new Error('Use world.mjs build|deploy');
const output = path.join(ROOT, 'dist/world');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const { identity: pin, upstream } = await prepare();
const runner = createRunner();
// Pages uploads the entire output directory. Keep build provenance outside it.
const receipt = path.join(ROOT, 'dist/.world-build.json');
const primary = process.env.WORLD_DELIVERY_DIRECTORY;
const additional = JSON.parse(process.env.WORLD_ADDITIONAL_DELIVERIES || '[]');
const verify = (url) => verifyEditions(url, primary, additional);

// Both optional client chunks come from the installed dependency graph.
// Ship their notices with the build, outside the startup request path.
async function compatibilityNotices() {
    const app = createRequire(path.join(ROOT, 'apps/world/package.json'));
    const viewer = createRequire(app.resolve('@endfield/noclip-viewer/host'));
    const read = (entry, file) => {
        const manifest = findPackageJSON(pathToFileURL(entry));
        if (!manifest) throw new Error('Missing package for ' + entry);
        return fs.readFile(path.join(path.dirname(manifest), file), 'utf8');
    };
    const decoder = viewer.resolve('dds-ktx-parser');
    const notices = await Promise.all([
        'core-js', read(app.resolve('core-js'), 'LICENSE'),
        'naga-wasm', read(app.resolve('naga-wasm'), 'LICENSE-MIT'),
        'dds-ktx-parser', read(decoder, 'LICENSE'), read(decoder, 'THIRD-PARTY-NOTICES.md'),
    ]);
    await fs.writeFile(path.join(output, 'compatibility-notices.txt'), notices.join('\n\n'));
}

async function preloadScript(hints) {
    if (!hints) return;
    const built = await build({
        configFile: false,
        publicDir: false,
        logLevel: 'error',
        resolve: { alias: { '@': path.join(ROOT, 'src') } },
        define: { __WORLD_HINTS__: JSON.stringify(hints) },
        build: {
            target: 'es2022',
            write: false,
            lib: { entry: path.join(ROOT, 'apps/world/src/early.ts'), formats: ['iife'], name: 'worldEarly' },
        },
    });
    const chunks = (Array.isArray(built) ? built : [built]).flatMap((bundle) => bundle.output);
    if (chunks.length !== 1 || chunks[0].type !== 'chunk')
        throw new Error('World preload must be a single inline script');
    return chunks[0].code.replace(/<\/script/gi, '<\\/script');
}

if (command === 'build') {
    await verifyOutput(ROOT, output);
    const catalog = process.env.VITE_WORLD_CATALOG_URL || loadEnv('production', ROOT, 'VITE_').VITE_WORLD_CATALOG_URL;
    if (!catalog) throw new Error('Set VITE_WORLD_CATALOG_URL before building World');
    const { delivery, editions } = await verify(catalog);
    const openings = await openingRanges(editions, [primary, ...additional]);
    const early = await preloadScript(documentHints(editions));
    // Standalone World builds bypass the main site's preparation pipeline.
    if (process.env.ATLOS_SOURCE_ONLY !== '1') await syncFonts({ verifyOnBuild: true });
    await fs.rm(receipt, { force: true });
    await runner.run('pnpm', ['--filter', '@atlos/world', 'exec', 'vite', 'build', '--outDir', output], {
        BUILD_TARGET: 'r2',
        WORLD_EDITIONS: JSON.stringify(editions),
    });
    await compatibilityNotices();
    if (early) {
        const page = path.join(output, 'index.html');
        const html = await fs.readFile(page, 'utf8');
        await fs.writeFile(page, html.replace('</head>', () => `<script>${early}</script></head>`));
    }
    for (const [name, bytes] of openings)
        await fs.writeFile(path.join(output, name), bytes, { flag: 'wx' });
    await fs.writeFile(receipt, JSON.stringify({ app: 'world', catalog, delivery, renderer: pin, upstream, source: git('rev-parse', 'HEAD'), files: await hashFiles(output) }, null, 2));
} else {
    // A release checkout can be detached. Wrangler would infer "HEAD" as a preview branch.
    const { values: { branch } } = parseArgs({
        args: process.argv.slice(3),
        options: { branch: { type: 'string' } },
    });
    const saved = JSON.parse(await fs.readFile(receipt, 'utf8'));
    const files = await hashFiles(output);
    if (typeof saved.catalog !== 'string' || new URL(saved.catalog).protocol !== 'https:')
        throw new Error('Local data artifacts cannot be deployed; build with the production HTTPS catalog');
    const { delivery } = await verify(saved.catalog);
    if (JSON.stringify(saved.delivery) !== JSON.stringify(delivery))
        throw new Error('World CDN receipt changed; rebuild the frontend');
    if (saved.app !== 'world' || saved.renderer !== pin || JSON.stringify(saved.files) !== JSON.stringify(files))
        throw new Error('World artifact changed or renderer pin differs; rebuild before deploying');
    const args = ['exec', 'wrangler', 'pages', 'deploy', output, '--project-name', 'oem-world'];
    if (branch) args.push('--branch', branch);
    await runner.run('pnpm', args, {}, path.join(ROOT, 'apps/world'));
}
