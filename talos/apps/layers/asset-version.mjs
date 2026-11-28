import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { joinCdnPath } from '../../scripts/release-channel.js';

const directory = join(import.meta.dirname, 'public/regions');

export function assetVersion(root, files) {
    const hash = createHash('sha256');
    for (const name of files.sort()) {
        hash.update(name + '\0');
        hash.update(createHash('sha256').update(readFileSync(join(root, name))).digest());
    }
    return hash.digest('hex').slice(0, 16);
}

// Both entry bundles pin metadata-only edits too. Geometry has its own content hashes.
export function regionCatalog(assetsHost, root = directory) {
    const version = assetVersion(root, readdirSync(root).filter((name) => name.endsWith('.json')));
    return { version, base: joinCdnPath(assetsHost, `layer/regions/${version}`) + '/' };
}
