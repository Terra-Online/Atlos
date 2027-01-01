import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const source = 'integrations/noclip/source';
const protocol = source + '/apps/noclip/format';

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
    protocol, source + '/apps/noclip/viewer', 'integrations/noclip/paths.ts',
    // World compiles its minimap, labels, projection, controls and playback out
    // of the same source modules as the map. Installed client files stay out.
    'src/services', 'src/component', 'src/store', 'src/platform', 'src/styles', 'src/lib', 'src/locale',
    'src/data/map', 'src/data/marker', 'src/data/files.json', 'src/data/types.json',
    'src/assets/images', 'src/assets/logos', 'public/favicon.svg',
    'packages/ganglia/src', 'packages/3d-data-builder/src/ganglia/model', 'packages/3d-data-builder/src/ganglia/movement.ts',
    'apps/ganglia-server/src/client.ts', 'apps/ganglia-server/src/protocol.ts',
    'apps/world/src', 'apps/world/public', 'apps/world/package.json', 'apps/world/index.html',
    'apps/world/tsconfig.json', 'apps/world/scene-resources.ts', 'apps/world/vite.config.ts', 'apps/world/shader-programs.ts', 'apps/world/bake-watermark.ts',
    'scripts/world.mjs', 'scripts/world-cdn.mjs', 'packages/3d-data-builder/src/world/delivery', 'scripts/world-overviews.json',
    'scripts/fonts/vite-plugin.mjs', 'scripts/fonts/requirements.mjs', 'scripts/fonts/catalog-data.mjs',
    'scripts/fonts/catalog.mjs', 'scripts/fonts/generate.py', 'scripts/fonts/layout-v1.json',
    'scripts/release-artifact.mjs', 'scripts/release-channel.js', 'scripts/lib/bundle-report.mjs',
    'pnpm-lock.yaml', 'patches',
]);

export const routeIdentity = () => sourceDigest(root, [
    protocol, source + '/apps/noclip/packer/src', 'packages/3d-data-builder/src', 'packages/ganglia/src',
    'apps/world/physical-route-builder.ts', 'apps/world/physical-task.ts',
    'apps/world/solver-worker.ts', 'pnpm-lock.yaml',
]);

export function assertWorldBuild(saved, renderer, files) {
    if (saved.app !== 'world' || !saved.renderer || saved.renderer !== renderer || !isDeepStrictEqual(saved.files, files))
        throw new Error('World artifact or renderer inputs changed, rebuild before deploying');
}
