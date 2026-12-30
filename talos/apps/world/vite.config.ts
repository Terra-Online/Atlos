import { sceneCatalog } from './scene-resources';
import { bakeWatermark } from './bake-watermark';
import { shaderPrograms } from './shader-programs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { hashFiles } from '../../scripts/release-snapshot.mjs';
import { basename, resolve } from 'node:path';
import { defineConfig, loadEnv, normalizePath, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import typegpu from 'unplugin-typegpu/vite';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';
import { bundleReport } from '../../scripts/lib/bundle-report.mjs';
import { resourceConfig } from '../../scripts/release-artifact.mjs';
import { getDeployChannel, joinCdnPath } from '../../scripts/release-channel.js';

// TypeGPU and the shared viewer use the WebGPU descriptor bit flags even
// when navigator.gpu is absent. Inline those constants in this bundle only.
const flags = {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32,
        UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16, TRANSIENT_ATTACHMENT: 32 },
    GPUColorWrite: { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 },
    GPUMapMode: { READ: 1, WRITE: 2 },
};
const graphicsFlags = Object.fromEntries(Object.entries(flags).flatMap(([group, values]) =>
    Object.entries(values).map(([name, value]) => [group + '.' + name, String(value)])));

// Share the main build's tile revisions without shipping its search index.
function tileVersions(raw: string): string {
    const revisions: unknown = JSON.parse(raw);
    const tiles = revisions && typeof revisions === 'object' && 'tiles' in revisions
        ? revisions.tiles
        : null;
    if (!tiles || typeof tiles !== 'object' || !('clips' in tiles) || !('satellite' in tiles))
        throw new Error('ATLOS_MAP_REVISIONS must include clips and satellite tile revisions');
    return JSON.stringify({ clips: tiles.clips, satellite: tiles.satellite });
}

export default defineConfig(async ({ command, mode, isPreview }): Promise<UserConfig> => {
    const root = resolve(import.meta.dirname, '../..');
    const env = { ...loadEnv(mode, root, ''), ...process.env };
    if (command === 'build' && !env.VITE_WORLD_CATALOG_URL)
        throw new Error(
            'Set VITE_WORLD_CATALOG_URL to a verified immutable release before building World',
        );
    // The minimap shares the main map's CDN keys, even on a standalone host.
    // Local previews may point to a mirror of those same assets.
    const building = command === 'build';
    // Both builds import the same decoder. Share the immutable module URL
    // but keep the WebAssembly instance and its memory local to each worker.
    const programs = building
        ? normalizePath(createRequire(import.meta.url).resolve('@endfield/noclip-viewer/shader-programs'))
        : undefined;
    const zstd = programs && normalizePath(createRequire(programs).resolve('zstddec'));
    const manualChunks = (id: string) => {
        if (id === zstd) return 'world-zstd';
        if (id === programs) return 'world-shaders';
    };
    const assetsHost = building
        ? joinCdnPath(env.VITE_WORLD_MAP_ASSETS_URL?.trim(), '') ||
          (await resourceConfig(root, env, { channel: getDeployChannel() }, 'org')).assetsHost
        : '';
    if (building && !assetsHost && env.VITE_WORLD_CATALOG_URL?.startsWith('https:') && env.ATLOS_SOURCE_ONLY !== '1')
        throw new Error('Configure the main map CDN or VITE_WORLD_MAP_ASSETS_URL before building World');
    const devRoutes =
        command === 'serve' && !isPreview
            ? (await import('./dev-route-server')).routeServer
            : null;
    return {
        // A single browser-only artifact can be mounted at / or /world/.
        // Point links have one path component relative to the application.
        base: command === 'build' ? './' : '/',
        // Keep the renderer’s native private fields. Lowering them to WeakMap
        // lookups adds work inside every mesh selection and draw loop.
        build: {
            target: 'es2022',
            emptyOutDir: true,
            rollupOptions: { output: { manualChunks } },
        },
        envDir: root,
        // Vite's dev client assigns top-level defines to window. Use the
        // transform instead so native read-only GPU constants stay untouched.
        esbuild: { define: graphicsFlags },
        optimizeDeps: { esbuildOptions: { define: graphicsFlags } },
        plugins: [
            programs ? shaderPrograms(root, mode, programs) : false,
            typegpu(),
            bundleReport('world'),
            fontShardsPlugin('world'),
            {
                name: 'world-startup',
                apply: 'build',
                transformIndexHtml: {
                    order: 'post',
                    handler(_html, { bundle }) {
                        // The regional catalogs share an origin. Start the
                        // connection without guessing which one owns the token.
                        const url = env.VITE_WORLD_CATALOG_URL;
                        const renderer = Object.values(bundle ?? {}).find(
                            (chunk) => chunk.type === 'chunk' && chunk.isDynamicEntry &&
                                chunk.moduleIds.includes(resolve(root, 'apps/world/src/main.tsx')),
                        );
                        // The font preload entry and renderer share a static
                        // import. Discover its styles, including the shared failure UI,
                        // with the document instead of after the renderer arrives.
                        const main = renderer?.type === 'chunk' ? renderer : null;
                        const modules = main ? [main.fileName, ...main.imports] : [];
                        // Warm the shared decoder script while the scene and renderer
                        // load. The worker pool still owns evaluation and lifetime.
                        const decoder = Object.keys(bundle ?? {}).find((file) =>
                            /^decode-worker-[\w-]+\.js$/.test(basename(file)),
                        );
                        const styles = new Set<string>();
                        for (const name of modules) {
                            const chunk = bundle?.[name];
                            if (chunk?.type === 'chunk') {
                                for (const file of chunk.viteMetadata?.importedCss ?? []) styles.add(file);
                            }
                        }
                        return [
                            ...(url?.startsWith('https://') ? [{
                                tag: 'link',
                                attrs: { crossorigin: '', rel: 'preconnect', href: new URL(url).origin },
                            }] : []),
                            ...modules.map((name) => ({
                                tag: 'link',
                                attrs: {
                                    crossorigin: '', rel: 'modulepreload', href: './' + name,
                                    // The scene scheduler is the entry module. Fetch it
                                    // before a slow renderer download can delay point reads.
                                    ...(bundle?.[name]?.type === 'chunk' && bundle[name].isEntry
                                        ? { fetchpriority: 'high' } : {}),
                                    ...(name === main?.fileName ? { 'data-world-renderer': basename(name) } : {}),
                                },
                            })),
                            ...(decoder ? [{
                                tag: 'link',
                                attrs: {
                                    crossorigin: '', rel: 'modulepreload', href: './' + decoder,
                                    fetchpriority: 'low',
                                },
                            }] : []),
                            ...Array.from(styles, (name) => ({
                                tag: 'link',
                                attrs: { crossorigin: '', rel: 'preload', as: 'style', href: './' + name },
                            })),
                        ];
                    },
                },
            },
            react(),
            svgr(),
            devRoutes?.(env.WORLD_ROUTING_DIRECTORY, {
                sceneBinding: sceneCatalog(env.VITE_WORLD_CATALOG_URL),
                extractor: resolve(root, '.cache/noclip'),
                config: env.WORLD_GAME_CONFIG,
                node: env.WORLD_EXTRACTOR_NODE,
                solver:
                    'workspace:' +
                    createHash('sha256')
                        // Physical route caches also depend on extractor normalization.
                        .update(
                            await readFile(
                                resolve(root, '.cache/noclip/.generated.json'),
                            ),
                        )
                        .update(
                            JSON.stringify(
                                await hashFiles(
                                    resolve(root, 'packages/ganglia/src'),
                                ),
                            ),
                        )
                        .digest('hex'),
            }),
        ],
        resolve: {
            alias: { '@': resolve(root, 'src') },
            dedupe: ['react', 'react-dom'],
        },
        define: {
            ...(building && graphicsFlags),
            __WORLD_EDITIONS__: env.WORLD_EDITIONS || '[]',
            __WORLD_BADGE__: JSON.stringify(await bakeWatermark(
                resolve(import.meta.dirname, 'src/assets/downloads/beta.svg'),
            )),
            __ASSETS_HOST: JSON.stringify(assetsHost),
            ...(building && env.ATLOS_MAP_REVISIONS && {
                __TILE_VERSIONS__: tileVersions(env.ATLOS_MAP_REVISIONS),
            }),
            __APP_VERSION__: JSON.stringify(env.BUILD_ASSET_VERSION || ''),
        },
        worker: { format: 'es', rollupOptions: { output: { manualChunks } } },
        server: {
            proxy: {
                '/clips': 'http://127.0.0.1:5173',
                '/satellite': 'http://127.0.0.1:5173',
                // App chunks and font manifests are local, map artwork is shared.
                [isPreview ? '/assets/images' : '/assets']: 'http://127.0.0.1:5173',
                '/oem': 'http://127.0.0.1:5199',
            },
        },
    };
});
