import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

if (!isMainThread) {
    fs.cpSync(workerData.source, workerData.output, {
        recursive: true, dereference: true, mode: fs.constants.COPYFILE_FICLONE,
    });
} else {
    const { build } = await import('vite');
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
                    const worker = new Worker(new URL(import.meta.url), { workerData: { source, output } });
                    copy = new Promise((resolve, reject) => {
                        worker.once('error', reject);
                        worker.once('exit', (code) => code ? reject(new Error('Public directory copy failed')) : resolve());
                    });
                    copy.catch(() => {}); // Observed by both generateBundle and finally.
                    return { build: { emptyOutDir: false, copyPublicDir: false } };
                },
                generateBundle() { return copy; },
            }],
        });
    } finally {
        await copy;
    }
}
