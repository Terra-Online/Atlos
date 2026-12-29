import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

// The staged output is empty. Most releases have tens of thousands of
// regular files; keep four copy operations in flight on the libuv I/O pool.
async function copyPublic(source, output) {
    const entries = fs.readdirSync(source, { recursive: true, withFileTypes: true });
    const mode = fs.constants.COPYFILE_FICLONE;
    // SEO renders both the current point metadata and this release's app
    // entry after Vite. Local exports can still contain retired redirects.
    const excluded = path.join(source, 'seo', 'points');
    if (entries.some((entry) => !entry.isFile() && !entry.isDirectory())) {
        return fs.promises.cp(source, output, {
            recursive: true, dereference: true, mode,
            filter: (file) => file !== excluded && path.basename(file) !== '.DS_Store',
        });
    }
    const files = [];
    const directories = [];
    const prefix = excluded + path.sep;
    const finderDir = path.sep + '.DS_Store' + path.sep;
    for (const entry of entries) {
        if (entry.name === '.DS_Store') continue;
        const from = path.join(entry.parentPath, entry.name);
        if (from.startsWith(prefix) || (from === excluded && entry.isDirectory())) continue;
        const relative = path.relative(source, from);
        if ((path.sep + relative).includes(finderDir)) continue;
        const to = path.join(output, relative);
        if (entry.isDirectory()) {
            fs.mkdirSync(to, { recursive: true });
            directories.push([to, fs.statSync(from).mode]);
        } else {
            files.push([from, to]);
        }
    }
    const pending = files.values();
    const copyFiles = async () => {
        for (const [from, to] of pending) await fs.promises.copyFile(from, to, mode);
    };
    await Promise.all(Array.from({ length: 4 }, copyFiles));
    // Restore read-only directory modes after their children are in place.
    for (const [dir, permissions] of directories.reverse()) fs.chmodSync(dir, permissions);
}

if (!isMainThread) {
    await copyPublic(workerData.source, workerData.output);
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
                    const worker = new Worker(new URL(import.meta.url), {
                        workerData: { source, output },
                    });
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
