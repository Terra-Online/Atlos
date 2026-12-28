import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

// SEO renders the current entry after Vite. Never copy stale point exports.
export const stagePublic = (source, output) => stageFiles(source, output, ['seo/points']);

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
    const entries = fs.readdirSync(source, { recursive: true, withFileTypes: true });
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
    const pending = files.values();
    const copyFiles = async () => {
        for (const [from, to] of pending) await fs.promises.copyFile(from, to, mode);
    };
    await Promise.all(Array.from({ length: 4 }, copyFiles));
    // Restore read-only directory modes after their children are in place.
    for (const [dir, permissions] of directories.reverse()) fs.chmodSync(dir, permissions);
}

if (!isMainThread && workerData?.type === 'stage-files') {
    await copyTree(workerData.source, workerData.output, workerData.exclude);
}
