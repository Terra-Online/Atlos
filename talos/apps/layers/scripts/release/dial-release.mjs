import { assetVersion } from './asset-version.mjs';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { joinCdnPath } from '../../../../scripts/release-channel.js';

export const dialAssets = join(import.meta.dirname, '../../public/dial/assets');
export const runtimeDir = join(import.meta.dirname, '../../.dial-runtime');
const defaultRegionIndex = join(import.meta.dirname, '../../public/regions/index.json');

// Assemble only the files used by each view. The raw artist exports and
// their texture references remain intact for incremental dial:prepare runs.
function dialRelease(assets) {
    const read = name => JSON.parse(readFileSync(join(assets, name + '.json'), 'utf8'));
    const { meshBySrc, textureFiles } = read('index');
    const materials = read('materials');
    /** @type {Record<string, string>} */
    const catalogs = {};
    /** @type {string[]} */
    const files = [];
    const addMesh = (pack, prefix) => {
        if (!new RegExp('^' + prefix + '-[a-f0-9]{12}[.]bin$').test(pack?.binary))
            throw new Error('Invalid Diorama mesh reference: ' + prefix);
        files.push(pack.binary);
    };
    const common = { textureFiles, materials, scene: read('scene') };
    for (const [name, prefix] of [['atlos-valley', 'region01'], ['atlos-wuling', 'region02']]) {
        const native = read(name);
        if (native) addMesh(native, prefix);
        else if (name === 'atlos-wuling') {
            // Only the optional non-VFS scene uses the original panel mesh.
            common.legacy = read('atlos-meshes');
            common.meshBySrc = meshBySrc;
            addMesh(common.legacy, 'meshes');
        }
        catalogs[name + '.json'] = JSON.stringify(native && {
            ...native, materials: { ...materials, ...native.materials },
            textures: { ...textureFiles, ...native.textures },
        });
    }
    catalogs['index.json'] = JSON.stringify(common);
    if (existsSync(join(assets, 'atlos-dijiang.json'))) {
        const exterior = read('atlos-dijiang');
        if (exterior) {
            addMesh(exterior, 'dijiang');
            files.push('atlos-dijiang.json');
        }
    }
    const textureDir = join(assets, 'textures');
    const textures = !existsSync(textureDir) ? [] : readdirSync(textureDir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => relative(assets, join(entry.parentPath, entry.name)).replace(/\\/g, '/'));
    const version = assetVersion(assets, [...Object.keys(catalogs), ...files, ...textures], catalogs);
    if (textures.length) files.push('textures');
    return { version, catalogs, files };
}

function hasTexture(directory, file) {
    // The URL parser can rewrite these paths before requesting them.
    // eslint-disable-next-line no-control-regex -- Reject ASCII controls before URL normalization.
    if (typeof file !== 'string' || /[\\%?#\x00-\x1f\x7f]/.test(file) || file.endsWith(' ')) return false;
    const segments = file.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false;

    // Match published names exactly, even on a case-insensitive filesystem.
    const leaf = segments.pop();
    let parent = directory;
    for (const segment of segments) {
        if (!readdirSync(parent).includes(segment)) return false;
        parent = join(parent, segment);
        if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return false;
    }
    if (!readdirSync(parent).includes(leaf)) return false;
    const path = join(parent, leaf);
    return !!lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path;
}

function dijiangReady(assets, regionIndex) {
    if (!existsSync(regionIndex)) return true;
    try {
        const { regions } = JSON.parse(readFileSync(regionIndex, 'utf8'));
        const exposed = Object.entries(regions ?? {}).some(([subregion, level]) =>
            subregion === 'DJ_1' || (/^DJ_\d+$/.test(subregion) && /^(?:base01_lv\d{3}|DJ_1)$/.test(level)));
        if (!exposed) return true;

        const assetNames = readdirSync(assets);
        const catalogName = 'atlos-dijiang.json';
        const catalogPath = join(assets, catalogName);
        if (!assetNames.includes(catalogName) || !lstatSync(catalogPath, { throwIfNoEntry: false })?.isFile())
            return false;
        const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
        if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || catalog.kind !== 'dijiang-exterior')
            return false;
        const { hull, binary, entries, materials, textures } = catalog;
        if (typeof hull?.mesh !== 'string' || !hull.mesh ||
            typeof hull.sourceGeneration !== 'string' || !hull.sourceGeneration ||
            typeof binary !== 'string' || !/^dijiang-[a-f0-9]{12}\.bin$/.test(binary) || !assetNames.includes(binary) ||
            !lstatSync(join(assets, binary), { throwIfNoEntry: false })?.isFile() ||
            !Array.isArray(entries) || !entries.some((entry) => Array.isArray(entry) && entry[0] === hull.mesh)) {
            return false;
        }

        const names = new Set(Object.keys(textures ?? {}));
        for (const material of Object.values(materials ?? {})) {
            if (!material || typeof material !== 'object') return false;
            for (const { tex } of Object.values(material.textures ?? {})) {
                if (typeof tex !== 'string' || !tex) return false;
                names.add(tex);
            }
        }
        if (!names.size) return true;
        const directory = join(realpathSync(assets), 'textures');
        if (!assetNames.includes('textures') || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
            return false;
        return [...names].every((name) => hasTexture(directory, textures?.[name]?.file ?? name + '.webp'));
    } catch {
        return false;
    }
}

export function dialConfig(
    { building, sourceOnly, assetsHost, devBase = '/layer/dial/assets/' },
    { assets = dialAssets, runtime = runtimeDir, regionIndex = defaultRegionIndex } = {},
) {
    const ready = !sourceOnly &&
        ['interact.js', 'fxaa.js', 'loader.js', 'materials.js', 'shaders.js']
            .every((file) => existsSync(join(runtime, file))) &&
        ['atlos-valley.json', 'atlos-wuling.json', 'scene.json', 'materials.json', 'index.json']
            .every((file) => existsSync(join(assets, file))) &&
        dijiangReady(assets, regionIndex);
    if (building && ready && !readFileSync(join(runtime, 'loader.js'), 'utf8').includes('export const packedCatalogVersion = 1;'))
        throw new Error('Outdated Diorama loader. Sync Atlos-assets or regenerate it with dial:prepare.');
    const release = building && ready ? dialRelease(assets) : undefined;
    const version = release?.version;
    return {
        ready,
        version,
        catalogs: release?.catalogs,
        files: release?.files ?? [],
        entry: join(import.meta.dirname, ready ? '../../src/dial/bridge.ts' : '../../src/dial/dialRuntimeStub.ts'),
        assetBase: version ? joinCdnPath(assetsHost, `layer/dial/${version}/assets`) + '/' : devBase,
    };
}
