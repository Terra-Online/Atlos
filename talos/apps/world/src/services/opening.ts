import {
    FOCUS_BYTES,
    FOCUS_MEMBERS,
} from '@endfield/noclip-format/oem';
import { canWarmBlocks, type ByteRange } from '@endfield/noclip-viewer/package-source';
import { record } from '@/services/noclip/types';
import { transport } from './transport';

type Batch = { path: string; ranges: ByteRange[] };
type Group = [path: string, fileSize: number, members: number[], bcTails?: number[]];

function isList(value: unknown, limit: number): value is number[] {
    return Array.isArray(value) && value.length <= limit && value.every(Number.isSafeInteger);
}

function isTriples(value: unknown): value is number[] {
    return isList(value, Infinity) && value.length % 3 === 0;
}

function isGroup(value: unknown): value is Group {
    return (
        Array.isArray(value) &&
        (value.length === 3 || (value.length === 4 && isTriples(value[3]))) &&
        typeof value[0] === 'string' &&
        Number.isSafeInteger(value[1]) &&
        isTriples(value[2])
    );
}

// A supplemental read is useful only if the camera still wants that mesh.
// Keep the focal batch independent so a slow neighbour cannot block it.
export function openingBatches(
    data: unknown,
    generation: string,
    ids: number[],
    bc = false,
    point?: string,
    extraBytes = 0,
): Batch[] {
    if (
        !ids.length ||
        ids.length > FOCUS_MEMBERS ||
        !record(data) ||
        data.generation !== generation ||
        !Array.isArray(data.groups)
    )
        return [];
    const nearby = point && extraBytes && record(data.nearby) ? data.nearby[point] : null;
    const predicted = new Set(isList(nearby, 96) ? nearby : []);
    const found = new Map<number, { path: string; range: ByteRange }>();
    const wanted = new Set(ids);
    for (const id of wanted) predicted.delete(id);
    const batches: Batch[] = [];
    const append = (path: string, ranges: ByteRange[]) => {
        ranges.sort((a, b) => a.offset - b.offset);
        for (let i = 0; i < ranges.length; i += 24)
            batches.push({ path, ranges: ranges.slice(i, i + 24) });
    };
    let bytes = 0;
    for (const group of data.groups) {
        if (!isGroup(group)) return [];
        const [path, fileSize, geometry, tails] = group;
        const members = bc && tails ? geometry.concat(tails) : geometry;
        const ranges: ByteRange[] = [];
        for (let i = 0; i < members.length; i += 3) {
            const id = members[i];
            const priority = wanted.delete(id);
            if (!priority && !predicted.has(id)) continue;
            const offset = members[i + 1],
                length = members[i + 2];
            if (offset < 0 || length < 1 || offset + length > fileSize)
                return [];
            if (!priority) {
                found.set(id, { path, range: { offset, length, fileSize } });
                continue;
            }
            bytes += length;
            if (bytes > FOCUS_BYTES) return [];
            ranges.push({ offset, length, fileSize });
        }
        append(path, ranges);
    }
    const extra = new Map<string, ByteRange[]>();
    for (const id of predicted) {
        const item = found.get(id);
        if (!item || item.range.length > extraBytes) continue;
        extraBytes -= item.range.length;
        const ranges = extra.get(item.path) ?? [];
        ranges.push(item.range);
        extra.set(item.path, ranges);
    }
    for (const [path, ranges] of extra) append(path, ranges);
    return batches;
}

export async function opening(
    file: string,
    generation: string,
    focus: () => number[] | Promise<number[]>,
    signal: AbortSignal,
    point?: string,
    batch = 0,
) {
    const response = await transport.fetch('scene', new URL(file, document.baseURI), {
        signal,
        credentials: 'same-origin',
        redirect: 'error',
    });
    if (!response.ok) return [];
    const index: unknown = await response.json();
    if (!record(index) || index.generation !== generation || signal.aborted) return [];
    const baked = point && record(index.focus) && index.focus[point];
    const ids = isList(baked, FOCUS_MEMBERS) ? baked : await focus();
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    const extraBytes = connection?.saveData ? 0 : batch >= 2 ** 20 ? 2 * batch : batch;
    return openingBatches(index, generation, ids, canWarmBlocks(), point, extraBytes);
}
