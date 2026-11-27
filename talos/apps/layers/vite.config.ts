import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import svgr from 'vite-plugin-svgr';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';

const talos = resolve(import.meta.dirname, '../..');

export default defineConfig({
    plugins: [
        fontShardsPlugin(),
        react(),
        svgr(),
        viteStaticCopy({
            targets: [
                ...['marker', 'item', 'category', 'emoji'].map((category) => ({
                    src: resolve(talos, 'src/assets/images', category),
                    dest: 'assets/images',
                })),
                { src: resolve(talos, 'public/files'), dest: '.' },
                { src: resolve(talos, 'public/search/docs'), dest: 'search' },
            ].filter(({ src }) => existsSync(src)),
        }),
    ],
    resolve: { alias: { '@': resolve(talos, 'src') }, dedupe: ['react', 'react-dom'] },
    define: {
        __ASSETS_HOST: JSON.stringify(''),
        __APP_VERSION__: JSON.stringify(''),
        __SEARCH_DOC_VERSIONS__: '{}',
    },
    envDir: talos,
    server: { host: '127.0.0.1', port: 5177, strictPort: true, fs: { allow: [talos] } },
});
