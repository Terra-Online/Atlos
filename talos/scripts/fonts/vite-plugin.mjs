import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tierCharacters } from './catalog-data.mjs';
import { partsForText, requirements } from './requirements.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { getDeployChannel, joinCdnPath } from '../release-channel.js';
import { resourceConfig } from '../release-artifact.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const shardPath = 'assets/fonts/shards/v1';
export const fontVariables = {
    'UD_ShinGo Bold': 'b',
    'UD_ShinGo DemiBold': 'db',
    'UD_ShinGo Medium': 'm',
    'UD_ShinGo Regular': 'r',
    HMSans: 'h',
};

const resolveFontAssetUrl = (file, manifestUrl) => {
    if (manifestUrl.startsWith('/') || manifestUrl.startsWith('./')) {
        // Keep Vite's origin-relative dev paths and World's document-relative
        // production paths. Both fetch and preload resolve them in the page.
        const directory = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);
        return `${directory}${file}`;
    }
    return new URL(file, manifestUrl).href;
};

// Rewriting only font-family avoids changing @font-face definitions or strings.
export const regionFontStyles = (app = 'main') => ({
    postcssPlugin: 'atlos-region-fonts',
    // World already requires WebGPU. Drop legacy encodings of the same face
    // before Vite resolves their URLs, keeping the complete family stack.
    Once(root, { list }) {
        if (app !== 'world') return;
        root.walkAtRules('font-face', (face) => {
            face.walkDecls('src', (src) => {
                const [first, ...rest] = list.comma(src.value);
                if (!first || !/format\(['"]?woff2['"]?\)$/i.test(first)) return;
                const keep = rest.filter(
                    (item) => !/format\(['"]?(?:woff|truetype|opentype)['"]?\)$/i.test(item),
                );
                if (keep.length !== rest.length) src.value = [first, ...keep].join(', ');
            });
        });
    },
    Declaration(declaration) {
        if (
            declaration.prop !== 'font-family' ||
            declaration.parent.type === 'atrule'
        )
            return;
        const original = declaration.value;
        declaration.value = original
            .replace(
                /^(['"])Novecento (Medium|DemiBold|Bold)\1/i,
                (family, _quote, weight) => {
                    const face = weight.toLowerCase() === 'medium' ? 'medium' : 'heading';
                    return `var(--font-novecento-${face}, ${family})`;
                },
            )
            .replace(
                /(['"])(UD_ShinGo (?:Bold|DemiBold|Medium|Regular)|HMSans)\1|\bHMSans\b(?![\w-])/g,
                (_match, _quote, family) => {
                    const face = fontVariables[family || 'HMSans'];
                    return `var(--font-${face}, "OEM-pending-${face}")`;
                },
            );
        // Inherited font-family is already resolved. Rebind the app's body
        // stack at explicit boundaries so local aliases isolate inherited text.
        if (
            declaration.parent.selector === 'body' &&
            original !== declaration.value
        ) {
            declaration.parent.after(
                declaration.parent.clone({
                    selector: ':where([data-font-owner])',
                    nodes: [declaration.clone()],
                }),
            );
        }
    },
});

export const readFonts = async (project = root, directory = path.join(project, '.cache/font-shards/v1')) => {
    const indexBytes = await fs.readFile(path.join(directory, 'index.json')).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        throw new Error(
            'Font shards are missing. Run pnpm assets install in Atlos-assets or regenerate with pnpm data fonts.',
        );
    });
    const index = JSON.parse(indexBytes);
    const files = new Set();
    const manifests = {};
    for (const region of ['CN', 'HK', 'JP']) {
        const name = index[region];
        if (!name || name.startsWith('.') || path.basename(name) !== name)
            throw new Error(`Missing or invalid ${region} font manifest.`);
        const bytes = await fs.readFile(path.join(directory, name));
        if (
            !name.endsWith(
                `-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.json`,
            )
        )
            throw new Error(`Modified font manifest: ${name}`);
        const manifest = JSON.parse(bytes);
        if (manifest.region !== region || manifest.version !== 'v1')
            throw new Error(`Invalid font manifest: ${name}`);
        const expected =
            region === 'JP'
                ? ['b', 'db', 'm', 'r']
                : ['b', 'db', 'm', 'r', 'h'];
        if (
            manifest.packing?.target !== 1024 ||
            expected.some((face) => !manifest.faces[face]?.base)
        )
            throw new Error(`Incomplete font manifest: ${name}`);
        files.add(name);
        for (const parts of Object.values(manifest.faces))
            for (const part of Object.values(parts)) {
                if (part.file.startsWith('.') || path.basename(part.file) !== part.file)
                    throw new Error('Invalid font shard path.');
                files.add(part.file);
            }
        manifests[region] = manifest;
    }
    return { directory, index, files, manifests };
};

const readVerifiedFile = async (directory, file) => {
    const bytes = await fs.readFile(path.join(directory, file));
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
    if (!file.includes(`-${hash}.`))
        throw new Error(`Modified immutable font resource: ${file}`);
    return bytes;
};

export const checkFonts = async (project = root, directory) => {
    const fonts = await readFonts(project, directory);
    const files = [...fonts.files];
    for (let index = 0; index < files.length; index += 64) {
        await Promise.all(
            files.slice(index, index + 64).map((file) => readVerifiedFile(fonts.directory, file)),
        );
    }
    return fonts;
};

// Standalone World has UI and map labels, but no document reader or editable
// map text. Select by coverage so an older cache can still supply new labels
// from its residual shards. Never narrow a shared manifest in place.
export function worldFonts(fonts, { base, labels }) {
    const index = {};
    const files = new Set();
    const manifests = {};
    const generated = new Map();
    for (const [region, source] of Object.entries(fonts.manifests)) {
        const text = base[region] + labels[region];
        const maps = [];
        const remap = (id) => {
            const range = source.maps[id];
            const found = maps.indexOf(range);
            return found < 0 ? maps.push(range) - 1 : found;
        };
        const faces = {};
        for (const [face, parts] of Object.entries(source.faces)) {
            const selected = {};
            for (const key of partsForText(source, face, text)) {
                const part = parts[key];
                selected[key] = { ...part, map: remap(part.map) };
                if (part.range !== undefined)
                    selected[key].range = remap(part.range);
                files.add(part.file);
            }
            faces[face] = selected;
        }
        const manifest = { ...source, maps, faces };
        const bytes = Buffer.from(JSON.stringify(manifest));
        const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
        const name = `${region}-${hash}.json`;
        index[region] = name;
        files.add(name);
        generated.set(name, bytes);
        manifests[region] = manifest;
    }
    return { directory: fonts.directory, index, files, manifests, generated };
}

// Keep World's subset in a separate cache. A shared site's base also contains
// all editor, account and reader UI and cannot be pruned in place.
async function standaloneFonts(fonts) {
    const originals = await fs.stat(path.join(root, 'src/assets/fonts_original'))
        .catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
        });
    if (!originals?.isDirectory()) return worldFonts(fonts, await tierCharacters());
    // catalog.mjs also loads the validators here from its CLI entry point.
    const { syncFonts } = await import('./catalog.mjs');
    return syncFonts({ world: true });
}

const initialFontPreloadTags = (fonts, metadata) => {
    if (!fonts || !Object.keys(metadata.requirements).length) return [];
    const preloadByRegion = Object.fromEntries(
        Object.entries(metadata.requirements).map(([region, data]) => {
            const manifest = fonts.manifests[region];
            const manifestUrl = metadata.manifests[region];
            const urls = new Set();
            for (const [face, keys] of Object.entries(data.shell || {}))
                for (const key of keys || []) {
                    const part = manifest?.faces?.[face]?.[key];
                    if (part && manifestUrl)
                        urls.add(resolveFontAssetUrl(part.file, manifestUrl));
                }
            return [region, [...urls]];
        }),
    );
    const payload = JSON.stringify(preloadByRegion);
    return [
        {
            tag: 'script',
            attrs: { type: 'text/javascript' },
            children: `(()=>{const p=${payload};let l='';try{l=localStorage.getItem('talos:locale')||navigator.language||''}catch{};const v=String(l).toLowerCase().replace('_','-');const r=v.includes('ja')||v.includes('jp')?'JP':v.includes('zh-tw')||v.includes('zh-hk')||v.includes('zh-hant')?'HK':v.includes('zh-cn')||v.includes('zh-hans')?'CN':null;for(const h of p[r]||[]){const n=document.createElement('link');n.rel='preload';n.as='font';n.type='font/woff2';n.crossOrigin='anonymous';n.href=h;document.head.appendChild(n)}})()`,
            injectTo: 'head-prepend',
        },
    ];
};

/** @returns {import('vite').Plugin} */
export const fontShardsPlugin = (app = 'main') => {
    let fonts;
    let base;
    let building;
    let sharedCatalog = false;
    let scriptBase;
    let metadata = { manifests: {}, requirements: {}, shellFiles: {} };
    const preloadEntry = '/@atlos-font-preload';
    const preloadFile = path.join(root, 'src/locale/fontPreload.ts');
    return {
        name: 'atlos-font-shards',
        configResolved(config) {
            building = config.command === 'build';
            scriptBase = config.base;
            // A sibling's public directory may overlap generated shards. Keep
            // Vite's overwrite order if it contains its own shard tree.
            sharedCatalog = building && app !== 'world' && process.env.ATLOS_SITE_FONT_OWNER === 'main' &&
                Boolean(process.env.BUILD_OUT_DIR) && path.resolve(config.root) !== path.resolve(root) &&
                !(config.publicDir && config.build.copyPublicDir && existsSync(path.join(config.publicDir, shardPath)));
        },
        buildStart() {
            if (fonts && building)
                this.emitFile({
                    type: 'chunk',
                    id: preloadFile,
                    name: 'font-preload',
                    preserveSignature: 'strict',
                });
        },
        resolveId(id) {
            if (id === preloadEntry) return '\0atlos-font-preload';
        },
        load(id) {
            if (id === '\0atlos-font-preload')
                return `import ${JSON.stringify(preloadFile)};`;
        },
        transform(_code, id) {
            if (
                id.split('?')[0] === path.join(root, 'src/locale/fontConfig.ts')
            ) {
                // Unlike dev `define` globals, module dependencies are ready
                // before the early entry executes, even before @vite/client.
                return {
                    code: `export const manifests = ${JSON.stringify(metadata.manifests)};\nexport const requirements = ${JSON.stringify(metadata.requirements)};\nexport const shellFiles = ${JSON.stringify(metadata.shellFiles)};`,
                    map: null,
                };
            }
        },
        transformIndexHtml: {
            // A separate Rollup entry avoids Vite merging this into the much
            // larger application entry when processing HTML module scripts.
            order: 'post',
            handler(_html, context) {
                if (!fonts) return;
                const chunk = Object.values(context.bundle || {}).find(
                    (entry) =>
                        entry.type === 'chunk' &&
                        entry.facadeModuleId === preloadFile,
                );
                if (building && !chunk)
                    throw new Error('Missing font preload entry.');
                return [
                    ...initialFontPreloadTags(fonts, metadata),
                    {
                        tag: 'script',
                        attrs: {
                            type: 'module',
                            crossorigin: '',
                            ...(app === 'world' && building ? { async: true } : {}),
                            src: chunk
                                ? joinCdnPath(scriptBase, chunk.fileName)
                                : preloadEntry,
                        },
                        injectTo: 'head-prepend',
                    },
                ];
            },
        },
        async config(config, env) {
            const sourceOnly = process.env.ATLOS_SOURCE_ONLY === '1';
            // Manifests are needed for HTML. Verify the resources when their
            // bytes are used, so startup and builds do not scan them twice.
            if (!sourceOnly) fonts = await readFonts();
            if (env.command === 'serve') base = '';
            else if (app === 'world') {
                // The map CDN has full manifests only. Ship the smaller
                // manifests next to World, at either / or /world/.
                base = config.base ?? './';
                if (fonts) fonts = await standaloneFonts(fonts);
            } else {
                base = (
                    await resourceConfig(
                        root,
                        process.env,
                        { channel: getDeployChannel() },
                        process.env.BUILD_TARGET === 'r2' ? 'org' : 'cn',
                    )
                ).assetsHost;
            }
            const manifests = Object.fromEntries(
                Object.entries(fonts?.index || {}).map(([region, name]) => [
                    region,
                    joinCdnPath(base, `${shardPath}/${name}`),
                ]),
            );
            const appRequirements = fonts
                ? await requirements(fonts.manifests, app)
                : {};
            const shellFiles = Object.fromEntries(
                Object.entries(appRequirements).map(([region, data]) => [
                    region,
                    Object.fromEntries(
                        Object.entries(data.shell || {}).map(([face, keys]) => [
                            face,
                            (keys || [])
                                // Prefetch only the UI subset while the
                                // language picker is open. Labels and prose
                                // remain demand-driven.
                                .filter((key) =>
                                    (data.ui?.[face] || []).includes(key),
                                )
                                .map((key) => fonts.manifests[region]?.faces?.[face]?.[key])
                                .filter(Boolean)
                                .map((part) =>
                                    resolveFontAssetUrl(part.file, manifests[region]),
                                ),
                        ]),
                    ),
                ]),
            );
            metadata = { manifests, requirements: appRequirements, shellFiles };
            const existing = config.css?.postcss;
            if (typeof existing === 'string')
                throw new Error(
                    'Font regions require inline PostCSS configuration.',
                );
            return {
                css: { postcss: { plugins: [regionFontStyles(app)] } },
            };
        },
        configureServer(server) {
            server.middlewares.use(async (request, response, next) => {
                const pathname = new URL(request.url || '/', 'http://localhost')
                    .pathname;
                const marker = `/${shardPath}/`;
                const index = pathname.indexOf(marker);
                if (index < 0 || !fonts) return next();
                const file = pathname.slice(index + marker.length);
                if (!fonts.files.has(file)) {
                    response.statusCode = 404;
                    response.end();
                    return;
                }
                try {
                    const bytes = await readVerifiedFile(fonts.directory, file);
                    response.setHeader(
                        'Content-Type',
                        file.endsWith('.json')
                            ? 'application/json'
                            : 'font/woff2',
                    );
                    response.setHeader(
                        'Cache-Control',
                        'public,max-age=31536000,immutable',
                    );
                    response.end(bytes);
                } catch (error) {
                    next(error);
                }
            });
        },
        async generateBundle() {
            // Only separate app builds need private copies for baseline checks.
            if (!fonts || sharedCatalog) return;
            const files = [...fonts.files];
            for (let i = 0; i < files.length; i += 32) {
                const batch = files.slice(i, i + 32);
                const bytes = await Promise.all(batch.map((file) => fonts.generated?.get(file) ?? readVerifiedFile(fonts.directory, file)));
                batch.forEach((file, index) => this.emitFile({
                    type: 'asset', fileName: `${shardPath}/${file}`, source: bytes[index],
                }));
            }
        },
    };
};
