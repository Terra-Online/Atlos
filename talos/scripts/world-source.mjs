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
    protocol, source + '/apps/noclip/viewer', 'src/services/noclip',
    'apps/world/src', 'apps/world/public', 'apps/world/package.json', 'apps/world/index.html',
    'apps/world/vite.config.ts', 'apps/world/shader-programs.ts', 'apps/world/bake-watermark.ts',
    'scripts/world.mjs', 'scripts/world-cdn.mjs', 'scripts/fonts/vite-plugin.mjs',
    'pnpm-lock.yaml', 'patches',
]);

export const routeIdentity = () => sourceDigest(root, [
    protocol, source + '/apps/noclip/packer/src', source + '/packages',
    'packages/ganglia-data/src', 'packages/ganglia/src',
    'apps/world/physical-route-builder.ts', 'apps/world/physical-task.ts',
    'apps/world/solver-worker.ts', 'pnpm-lock.yaml',
]);

export function assertWorldBuild(saved, renderer, files) {
    if (saved.app !== 'world' || !saved.renderer || saved.renderer !== renderer || !isDeepStrictEqual(saved.files, files))
        throw new Error('World artifact or renderer inputs changed, rebuild before deploying');
}
