import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';
import { joinCdnPath } from '../release-channel.js';

export const sharedDirectory = 'assets/shared';
const extensions = /^(?:woff2?|ttf|otf|webp|png|jpe?g|gif)$/;
export function isSharedAsset(file) {
    const match = /^assets\/shared\/[a-f0-9]{20}\.([a-z0-9]+)$/.exec(file.replaceAll('\\', '/'));
    return !!match && extensions.test(match[1]);
}

export function matchesSharedDigest(file, hash) {
    return isSharedAsset(file) && basename(file).split('.')[0] === hash.slice(0, 20);
}

/** @returns {import('vite').Plugin} */
export function sharedAssetsPlugin(assetsHost) {
    // Vite renders JS, CSS and HTML URLs before generateBundle. Carry the CDN
    // key alongside Rollup's original name so older documents keep their URLs.
    const sharedKey = (file) => {
        const key = sharedDirectory + '/' + file.split('/')[0];
        return isSharedAsset(key) ? key : undefined;
    };
    return {
        name: 'atlos-shared-assets',
        apply: 'build',
        config() {
            return {
                experimental: {
                    renderBuiltUrl(file, { type }) {
                        const key = type === 'asset' && sharedKey(file);
                        if (key) {
                            const suffix = file.match(/[?#].*$/)?.[0] || '';
                            return joinCdnPath(assetsHost, key) + suffix;
                        }
                    },
                },
            };
        },
        outputOptions(options) {
            const naming = options.assetFileNames;
            return {
                ...options,
                assetFileNames(info) {
                    const legacy = typeof naming === 'function' ? naming(info) : naming;
                    const ext = extname(info.names[0] || '').slice(1).toLowerCase();
                    if (!extensions.test(ext)) return legacy;
                    const hash = createHash('sha256').update(info.source).digest('hex').slice(0, 20);
                    const name = hash + '.' + (ext === 'jpeg' ? 'jpg' : ext);
                    return name + '/' + legacy;
                },
            };
        },
        generateBundle: {
            order: 'post',
            handler(_options, bundle) {
                for (const [file, asset] of Object.entries(bundle)) {
                    const key = sharedKey(file);
                    if (!key || asset.type !== 'asset') continue;
                    const legacy = file.slice(file.indexOf('/') + 1);
                    this.emitFile({ type: 'asset', fileName: legacy, source: asset.source });
                    this.emitFile({ type: 'asset', fileName: key, source: asset.source });
                    delete bundle[file];
                }
            },
        },
    };
}
