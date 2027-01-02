import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const root = resolve(import.meta.dirname, '..');

// Receipts include uncommitted source changes. They do not participate in the
// recipe versions or cache keys of offline scene builds.
export async function sourceDigest(base, entries) {
    const hash = createHash('sha256');
    async function visit(name) {
        const file = join(base, name);
        const info = await lstat(file);
        if (info.isDirectory()) {
            for (const entry of (await readdir(file)).sort()) {
                if (entry.startsWith('.') || ['node_modules', 'dist', 'out', 'coverage'].includes(entry)) continue;
                if (entry.endsWith('.local.json') || entry.endsWith('.tsbuildinfo')) continue;
                await visit(name + '/' + entry);
            }
        } else if (info.isFile()) {
            const data = await readFile(file);
            hash.update(name + '\0' + data.length + '\0').update(data);
        } else {
            throw new Error('Unexpected World source entry ' + name);
        }
    }
    for (const entry of entries) await visit(entry);
    return hash.digest('hex');
}

export const rendererIdentity = () => sourceDigest(root, [
    'packages/world-format', 'packages/world-viewer', 'packages/ganglia/src',
    // Opening geometry is generated at build time with the packer's CPU reader.
    'packages/world-packer/src/commands/web-layout.ts', 'packages/world-packer/src/commands/opening-visibility.ts',
    'packages/world-packer/src/commands/oem-release.ts',
    'src/services', 'src/component', 'src/store', 'src/platform', 'src/styles', 'src/lib', 'src/locale',
    'src/data/map', 'src/data/marker', 'src/data/files.json', 'src/data/types.json',
    'src/assets/images', 'src/assets/logos', 'public/favicon.svg',
    'apps/world/src', 'apps/world/public', 'apps/world/package.json', 'apps/world/index.html',
    'apps/world/tsconfig.json', 'apps/world/scene-resources.ts', 'apps/world/vite.config.ts',
    'apps/world/shader-programs.ts', 'apps/world/bake-watermark.ts',
    'scripts/world.mjs', 'scripts/world-source.mjs', 'scripts/world-cdn.mjs', 'scripts/world-scene.mjs',
    'scripts/world-overviews.json', 'scripts/fonts/vite-plugin.mjs', 'scripts/fonts/requirements.mjs',
    'scripts/fonts/catalog-data.mjs', 'scripts/fonts/catalog.mjs', 'scripts/fonts/generate.py',
    'scripts/fonts/layout-v1.json', 'scripts/release-artifact.mjs', 'scripts/release-snapshot.mjs',
    'scripts/release-channel.js', 'scripts/lib/bundle-report.mjs', 'pnpm-lock.yaml', 'patches',
]);

export const routeIdentity = () => sourceDigest(root, [
    'packages/world-format', 'packages/world-packer/src', 'packages/world-packer/paths.ts',
    'packages/world-packer/package.json', 'packages/endfield-cli', 'packages/endfield-formats',
    'packages/endfield-install', 'packages/ganglia/src', 'pnpm-lock.yaml',
    'apps/world/physical-route-builder.ts', 'apps/world/physical-task.ts', 'apps/world/solver-worker.ts',
    'apps/world/route-worker.ts', 'apps/world/dev-route-server.ts', 'apps/world/moving-coin.ts',
    'apps/world/travel-arrivals.ts', 'apps/world/terminal-routes.ts', 'apps/world/water-contact.ts',
    'apps/world/scene-resources.ts', 'apps/world/src/moving-bounds.ts', 'apps/world/src/moving-contact.ts',
]);

export function assertWorldBuild(saved, renderer, files, delivery) {
    if (!saved.delivery || !delivery || !isDeepStrictEqual(saved.delivery, delivery))
        throw new Error('World CDN receipt missing or changed, rebuild with a verified delivery');
    if (saved.app !== 'world' || !saved.renderer || saved.renderer !== renderer || !isDeepStrictEqual(saved.files, files))
        throw new Error('World artifact or renderer inputs changed, rebuild before deploying');
}
