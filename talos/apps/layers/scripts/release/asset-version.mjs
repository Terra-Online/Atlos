import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { joinCdnPath } from '../../../../scripts/release-channel.js';
import { encodeTransport } from '../../src/model/geometryTransport.ts';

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

const meshName = (prefix, bytes) =>
    `${prefix}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.bin`;

// Validate the original package before replacing its names in either catalog.
// Both builds calculate identical names. Only the standalone viewer retains
// the binary payloads and emits the versioned manifests.
function releaseRegions(root, { manifests, world }, output) {
    const pack = (prefix, file, parts, error) => {
        if (!new RegExp(`^${prefix}-[a-f0-9]{12}[.]bin$`).test(file)) throw new Error(error);
        const source = readFileSync(join(root, file));
        if (meshName(prefix, source) !== file) throw new Error(error);
        const packed = encodeTransport(source, parts, error);
        const name = meshName(prefix, packed);
        if (name === file) throw new Error(`Layers mesh name collision for ${file}.`);
        output?.set(name, packed);
        return name;
    };
    const json = { 'index.json': readFileSync(join(root, 'index.json')) };
    /** @type {Record<string, [string, string?]>} */
    const geometry = {};
    for (const [file, entry] of manifests) {
        const { level, batches, landmark } = entry;
        const binary = pack(level, entry.binary, batches, `Layers geometry for ${level} does not match its manifest.`);
        const model = landmark && {
            ...landmark,
            binary: pack(level + '-landmarks', landmark.binary, [landmark, ...(landmark.rotors ?? [])],
                `Landmark geometry for ${level} does not match its manifest.`),
        };
        geometry[level] = model ? [binary, model.binary] : [binary];
        json[file] = JSON.stringify({ ...entry, binary, landmark: model });
    }
    const regions = world.regions.map((region) => {
        const { level, terrain, landmark } = region;
        const source = manifests.get(level + '.json');
        if (JSON.stringify({ binary: source.binary, batches: source.batches, landmark: source.landmark }) !==
            JSON.stringify({ ...terrain, landmark })) {
            throw new Error(`Layers overview terrain for ${level} differs from the regional data.`);
        }
        const [binary, model] = geometry[level];
        return { ...region, terrain: { ...terrain, binary }, landmark: landmark && { ...landmark, binary: model } };
    });
    const binary = pack('world', world.binary, regions.map(({ relief }) => relief),
        'Layers overview geometry does not match its manifest.');
    json['world.json'] = JSON.stringify({ ...world, binary, regions });
    return { json, geometry };
}

/**
 * The directory digest covers the exact manifests served, including portal-only levels.
 * @param {string} assetsHost
 * @param {string} [root]
 * @param {ReturnType<typeof regionManifests>} [metadata]
 * @param {Map<string, string | Uint8Array>} [output] Files relative to the release's regions directory.
 */
export function regionCatalog(assetsHost, root = directory, metadata = regionManifests(root), output) {
    const { json, geometry } = releaseRegions(root, metadata, output);
    const version = assetVersion(root, metadata.files, json);
    if (output) for (const [file, source] of Object.entries(json)) output.set(`${version}/${file}`, source);
    return { version, regions: metadata.regions, geometry, base: joinCdnPath(assetsHost, `layer/regions/${version}`) + '/' };
}
