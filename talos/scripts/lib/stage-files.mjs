import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { finishTasks } from '../task-runner.mjs';

// SEO renders the current entry after Vite. Never copy stale point exports.
export const stagePublic = (source, output, splitTiles = false) =>
    stageFiles(source, output, ['seo/points', ...(splitTiles ? ['clips', 'satellite'] : [])]);

export async function stageFiles(source, output, exclude = []) {
    const worker = new Worker(new URL(import.meta.url), {
        workerData: { type: 'stage-files', source, output, exclude }, execArgv: [],
    });
    const [code] = await once(worker, 'exit');
    if (code) throw new Error(`Staging ${source} failed (${code})`);
}

// The staged output is empty. Keep four copies in flight on the libuv pool.
async function copyTree(source, output, exclude) {
    fs.mkdirSync(output, { recursive: true });
    // Skip whole excluded roots before walking the 100k-file satellite tree.
    const entries = fs.readdirSync(source, { withFileTypes: true })
        .filter(entry => !exclude.includes(entry.name))
        .flatMap(entry => entry.isDirectory()
            ? [entry, ...fs.readdirSync(path.join(source, entry.name), { recursive: true, withFileTypes: true })]
            : [entry]);
    const mode = fs.constants.COPYFILE_FICLONE;
    const excluded = exclude.map(key => path.join(source, key));
    if (entries.some((entry) => !entry.isFile() && !entry.isDirectory())) {
        return fs.promises.cp(source, output, {
            recursive: true, dereference: true, mode,
            filter: (file) => !excluded.includes(file) && path.basename(file) !== '.DS_Store',
        });
    }
    const files = [];
    const directories = [];
    const prefixes = excluded.map(file => file + path.sep);
    const finderDir = path.sep + '.DS_Store' + path.sep;
    for (const entry of entries) {
        if (entry.name === '.DS_Store') continue;
        const from = path.join(entry.parentPath, entry.name);
        if (excluded.includes(from) || prefixes.some(prefix => from.startsWith(prefix))) continue;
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
    await copyFiles(files);
    // Restore read-only directory modes after their children are in place.
    for (const [dir, permissions] of directories.reverse()) fs.chmodSync(dir, permissions);
}

export async function copyFiles(files) {
    const pending = files.values();
    const copy = async () => {
        for (const [from, to] of pending) await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    };
    await finishTasks(Array.from({ length: 4 }, copy));
}

if (!isMainThread && workerData?.type === 'stage-files') {
    await copyTree(workerData.source, workerData.output, workerData.exclude);
}
