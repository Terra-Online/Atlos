import { sceneCatalog } from './scene-resources';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hashFiles } from '../../scripts/release-snapshot.mjs';
import { resolve } from 'node:path';
import { defineConfig, loadEnv, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import typegpu from 'unplugin-typegpu/vite';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';
import { resourceConfig } from '../../scripts/release-artifact.mjs';
import { routeServer } from './dev-route-server';
import { getDeployChannel } from '../../scripts/release-channel.js';

export default defineConfig(async ({ command, mode, isPreview }): Promise<UserConfig> => {
    const root = resolve(import.meta.dirname, '../..');
    const env = { ...loadEnv(mode, root, ''), ...process.env };
    if (command === 'build' && !env.VITE_WORLD_CATALOG_URL)
        throw new Error(
            'Set VITE_WORLD_CATALOG_URL to a verified immutable release before building World',
        );
    const assetsHost =
        command === 'serve'
            ? ''
            : (
                  await resourceConfig(
                      root,
                      env,
                      { channel: getDeployChannel() },
                      'org',
                  )
              ).assetsHost;
    return {
        base: '/',
        // Keep the renderer’s native private fields. Lowering them to WeakMap
        // lookups adds work inside every mesh selection and draw loop.
        build: { target: 'es2022', emptyOutDir: true },
        envDir: root,
        plugins: [
            typegpu(),
            fontShardsPlugin('world'),
            react(),
            svgr(),
            routeServer(env.WORLD_ROUTING_DIRECTORY, {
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
            __ASSETS_HOST: JSON.stringify(assetsHost),
            __APP_VERSION__: JSON.stringify(env.BUILD_ASSET_VERSION || ''),
        },
        worker: { format: 'es' },
        server: {
            proxy: {
                '/clips': 'http://127.0.0.1:5173',
                '/satellite': 'http://127.0.0.1:5173',
                // A built World serves its own JS, styles and font shards under /assets.
                ...(!isPreview && { '/assets': 'http://127.0.0.1:5173' }),
                '/oem': 'http://127.0.0.1:5199',
            },
        },
    };
});
