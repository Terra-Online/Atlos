import { resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import typegpu from 'unplugin-typegpu/vite';
import { defineConfig } from 'vite';

import { packageServer } from './vite-plugins/package-server.ts';

// packages the packer wrote; override with NOCLIP_PACKAGES=/path/to/dir
const packagesRoot = resolve(process.env.NOCLIP_PACKAGES ?? resolve(import.meta.dirname, '../../../../../../.cache/endfield/packages'));

export default defineConfig({
	plugins: [
		typegpu(),
		react(),
		packageServer(packagesRoot, resolve(process.env.NOCLIP_RELEASES ?? resolve(import.meta.dirname, '../../../../../../.cache/endfield/releases'))),
	],
	worker: {
		format: 'es',
	},
});
