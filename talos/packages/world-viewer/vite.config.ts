import { resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import typegpu from 'unplugin-typegpu/vite';
import { defineConfig } from 'vite';

import { packageServer } from './vite-plugins/package-server.ts';

const cache = resolve(import.meta.dirname, '../../.cache/endfield');
const packagesRoot = resolve(process.env.WORLD_PACKAGES ?? process.env.NOCLIP_PACKAGES ?? resolve(cache, 'packages'));
const releasesRoot = resolve(process.env.WORLD_RELEASES ?? process.env.NOCLIP_RELEASES ?? resolve(cache, 'releases'));

export default defineConfig({
	plugins: [
		typegpu(),
		react(),
		packageServer(packagesRoot, releasesRoot),
	],
	worker: {
		format: 'es',
	},
});
