import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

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
    'packages/world-format', 'packages/world-viewer', 'pnpm-lock.yaml', 'patches',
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
