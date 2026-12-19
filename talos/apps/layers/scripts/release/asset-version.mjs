import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { joinCdnPath } from '../../../../scripts/release-channel.js';

const directory = join(import.meta.dirname, '../../public/regions');

export function assetVersion(root, files, generated = {}) {
    const hash = createHash('sha256');
    for (const name of files.sort()) {
        hash.update(name + '\0');
        hash.update(createHash('sha256').update(generated[name] ?? readFileSync(join(root, name))).digest());
    }
    return hash.digest('hex').slice(0, 16);
}

// Publication and both entry bundles use the same reachable metadata.
export function regionManifests(directory) {
    const indexPath = resolve(directory, 'index.json');
    if (!existsSync(indexPath))
        throw new Error(
            'Layers data is missing. Run pnpm assets install in Atlos-assets.',
        );

    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    if (index.version !== 2 || !index.regions?.WL_11)
        throw new Error(
            'Layers data index is invalid. Regenerate the Layers data.',
        );

    const manifests = new Map();
    const visited = new Set();
    const pending = Object.entries(index.regions);
    for (const [subregion, level] of pending) {
        if (
            !/^(?:WL|VL|ES|DJ)_\d+$/.test(subregion) ||
            !/^(?:map0[12]_lv|indie_dg|dung01_wrdg|base01_lv)\d{3}$/.test(level)
        )
            throw new Error(
                `Invalid Layers destination: ${subregion}/${level}.`,
            );
        const destination = `${subregion}/${level}`;
        if (visited.has(destination)) continue;
        visited.add(destination);

        const file = `${level}.json`;
        const manifestPath = resolve(directory, file);
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (
            manifest.version !== 2 ||
            manifest.level !== level ||
            manifest.subregion !== subregion ||
            !new RegExp(`^${level}-[a-f0-9]{12}\\.bin$`).test(manifest.binary)
        )
            throw new Error(`Layers data for ${level} is incompatible.`);

        manifests.set(file, manifest);
        for (const portal of manifest.portals) pending.push([portal.subregion, portal.target]);
    }
    const worldPath = resolve(directory, 'world.json');
    if (!existsSync(worldPath)) throw new Error('Layers overview data is missing. Regenerate the Layers data.');
    const world = JSON.parse(readFileSync(worldPath, 'utf8'));
    if (world.version !== 2 || !/^world-[a-f0-9]{12}\.bin$/.test(world.binary) ||
        world.regions.length !== Object.keys(index.regions).length ||
        new Set(world.regions.map(({ subregion }) => subregion)).size !== world.regions.length ||
        world.regions.some(({ level, subregion }) => index.regions[subregion] !== level))
        throw new Error('Layers overview does not match the region index.');
    return { files: ['index.json', 'world.json', ...manifests.keys()].sort(), manifests, world, regions: index.regions };
}

// Both entry bundles pin metadata-only edits too. Geometry has its own content hashes.
export function regionCatalog(assetsHost, root = directory, metadata = regionManifests(root)) {
    const version = assetVersion(root, metadata.files);
    return { version, regions: metadata.regions, base: joinCdnPath(assetsHost, `layer/regions/${version}`) + '/' };
}
