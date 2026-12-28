import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { stagePublic } from './lib/stage-files.mjs';

const output = process.argv[2];
// The caller owns a new staging directory. Never overlay a previous site.
fs.mkdirSync(output);
let copy;
try {
    await build({
        build: { outDir: output },
        plugins: [{
            name: 'atlos-staged-public',
            enforce: 'post',
            config(config) {
                if (config.publicDir === false || config.build?.copyPublicDir === false) return;
                const source = path.resolve(config.root || process.cwd(), config.publicDir || 'public');
                if (!fs.existsSync(source)) return;
                // Rollup can transform sources while the complete public tree
                // is copied. Its generated assets still win any name collisions.
                copy = stagePublic(source, output, process.env.ATLOS_SPLIT_TILES === '1');
                copy.catch(() => {}); // Observed by both generateBundle and finally.
                return { build: { emptyOutDir: false, copyPublicDir: false } };
            },
            generateBundle() { return copy; },
        }],
    });
} finally {
    await copy;
}
