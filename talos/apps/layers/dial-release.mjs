import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { joinCdnPath } from '../../scripts/release-channel.js';

export const dialAssets = join(import.meta.dirname, 'public/dial/assets');
export const runtimeDir = join(import.meta.dirname, '.dial-runtime');

function dialVersion() {
    const files = readdirSync(dialAssets, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort();
    const hash = createHash('sha256');
    for (const file of files) {
        hash.update(file.slice(dialAssets.length + 1) + '\0');
        hash.update(createHash('sha256').update(readFileSync(file)).digest());
    }
    return hash.digest('hex').slice(0, 16);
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
