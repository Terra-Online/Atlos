import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boundsOf } from './terrain-shards.mjs';
import { buildWorldRelief } from './src/worldRelief.ts';

function mergeParts(parts) {
    const partsArray = [...parts.values()];
    const positions = new Float32Array(partsArray.reduce((size, part) => size + part.positions.length, 0));
    const indices = new Uint32Array(partsArray.reduce((size, part) => size + part.indices.length, 0));
    let p = 0, i = 0;
    for (const part of partsArray) {
        positions.set(part.positions, p);
        for (const index of part.indices) indices[i++] = index + p / 3;
        p += part.positions.length;
    }
    return { positions, indices };
}

export async function writeWorld(entries, levels, output, writeJson) {
    const buffers = [];
    const pack = ({ positions, indices }) => {
        buffers.push(Buffer.from(positions.buffer), Buffer.from(indices.buffer));
        return { positions: positions.length, indices: indices.length };
    };
    const regions = entries.map(([, level]) => {
        const { entry, display } = levels.get(level);
        const source = mergeParts(display);
        const bounds = boundsOf(source.positions);
        const relief = pack(buildWorldRelief(source, bounds));
        const { scene, regionKey, subregion, names, elevation, binary, batches, landmark, connections, mechanisms } = entry;
        const mechanismPaths = mechanisms?.map((item) => item.kind === 'wheel'
            ? { center: item.center, axis: item.axis, radius: item.radius } : { path: item.path });
        return { level, scene, regionKey, subregion, names, elevation, connections, mechanismPaths, bounds, relief,
            terrain: { binary, batches }, landmark };
    });
    const bytes = Buffer.concat(buffers);
    const binary = 'world-' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.bin';
    await writeFile(join(output, binary), bytes);
    await writeJson('world.json', { version: 2, binary, regions });
    console.log('World overview:', regions.length, 'regions,', bytes.length, 'relief geometry bytes');
}
