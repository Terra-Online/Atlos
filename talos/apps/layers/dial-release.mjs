import { assetVersion } from './asset-version.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { joinCdnPath } from '../../scripts/release-channel.js';

export const dialAssets = join(import.meta.dirname, 'public/dial/assets');
export const runtimeDir = join(import.meta.dirname, '.dial-runtime');

function dialVersion() {
    const files = readdirSync(dialAssets, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dialAssets, join(entry.parentPath, entry.name)));
    return assetVersion(dialAssets, files);
}

export function dialConfig({ building, sourceOnly, assetsHost, devBase = '/layer/dial/assets/' }) {
    const ready = !sourceOnly &&
        ['interact.js', 'fxaa.js', 'loader.js', 'materials.js', 'shaders.js']
            .every((file) => existsSync(join(runtimeDir, file))) &&
        ['atlos-valley.json', 'atlos-meshes.json', 'scene.json']
            .every((file) => existsSync(join(dialAssets, file)));
    const version = building && ready ? dialVersion() : undefined;
    return {
        ready,
        version,
        entry: join(import.meta.dirname, ready ? 'dial/bridge.js' : 'src/dialRuntimeStub.ts'),
        assetBase: version ? joinCdnPath(assetsHost, `layer/dial/${version}/assets`) + '/' : devBase,
    };
}
