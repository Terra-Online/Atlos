// Combine two independent cold overview captures. Keep only repeatedly visible,
// non-pinned instance blocks and geometry, never textures or private camera data.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../.cache/noclip/apps/noclip/packer/package.json', import.meta.url));
const { FOCUS_BYTES, FOCUS_MEMBERS } = await import(require.resolve('@endfield/noclip-format/oem'));
const { BlobKind } = await import(require.resolve('@endfield/noclip-format/blobs'));
const [first, second] = process.argv.slice(2);
const hints = {};
for (const file of (await readdir(first)).sort()) {
    if (!/^[A-Z]{2}_\d+\.json$/.test(file)) continue;
    const [a, b] = await Promise.all([first, second].map(async dir =>
        JSON.parse(await readFile(join(dir, file), 'utf8'))));
    if (a.failed || b.failed || a.generation !== b.generation || a.scene !== b.scene ||
        a.level !== b.level || a.cam.some((v, i) => Math.abs(v - b.cam[i]) > 1))
        throw new Error('Inconsistent overview captures for ' + file);
    const common = new Set(b.draws.map(draw => draw.id));
    const pool = a.draws.filter(draw => common.has(draw.id))
        .sort((x, y) => y.priority - x.priority || x.id - y.id);
    const focus = [];
    let bytes = 0;
    for (const kind of [BlobKind.Instances, BlobKind.Geometry]) {
        // Reserve space for meshes even in dense Wuling scenes.
        const blocks = kind === BlobKind.Instances;
        const limit = blocks ? FOCUS_BYTES / 3 : FOCUS_BYTES;
        for (const row of pool) {
            if (row.kind !== kind || row.length + bytes > limit) continue;
            focus.push(row.id);
            bytes += row.length;
            if (focus.length >= (blocks ? FOCUS_MEMBERS / 2 : FOCUS_MEMBERS)) break;
        }
    }
    if (!focus.length) throw new Error('Empty overview ' + file);
    const { scene, generation, level } = a;
    hints[file.slice(0, -5)] = { scene, generation, level, focus };
    console.log(file, focus.length, bytes);
}
if (!Object.keys(hints).length) throw new Error('No overview captures');
await writeFile(new URL('./world-overviews.json', import.meta.url), JSON.stringify(hints, null, 2) + '\n');
