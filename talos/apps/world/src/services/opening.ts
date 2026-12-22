import {
    FOCUS_BYTES,
    FOCUS_MEMBERS,
    type Companion,
} from '@endfield/noclip-format/oem';
import type { ByteRange } from '@endfield/noclip-viewer/package-source';
import { record } from '@/services/noclip/types';
import { transport } from './transport';

type Batch = { path: string; ranges: ByteRange[] };
type Group = [path: string, fileSize: number, members: number[]];

function isGroup(value: unknown): value is Group {
    return (
        Array.isArray(value) &&
        value.length === 3 &&
        typeof value[0] === 'string' &&
        Number.isSafeInteger(value[1]) &&
        Array.isArray(value[2]) &&
        value[2].length % 3 === 0 &&
        value[2].every(Number.isSafeInteger)
    );
}

// The index is optional. It cannot name a new host, override the delivery's
// pinned archive layout, or expand the point's normal foreground budget.
export function openingBatches(
    data: unknown,
    generation: string,
    ids: number[],
): Batch[] {
    if (
        !ids.length ||
        ids.length > FOCUS_MEMBERS ||
        !record(data) ||
        data.generation !== generation ||
        !Array.isArray(data.groups)
    )
        return [];
    const wanted = new Set(ids);
    const batches: Batch[] = [];
    let bytes = 0;
    for (const group of data.groups) {
        if (!isGroup(group)) return [];
        const [path, fileSize, members] = group;
        const ranges: ByteRange[] = [];
        for (let i = 0; i < members.length; i += 3) {
            if (!wanted.delete(members[i])) continue;
            const offset = members[i + 1],
                length = members[i + 2];
            if (offset < 0 || length < 1 || offset + length > fileSize)
                return [];
            bytes += length;
            if (bytes > FOCUS_BYTES) return [];
            ranges.push({ offset, length, fileSize });
        }
        ranges.sort((a, b) => a.offset - b.offset);
        for (let i = 0; i < ranges.length; i += 24)
            batches.push({ path, ranges: ranges.slice(i, i + 24) });
    }
    return batches;
}

export async function opening(
    file: string,
    scene: string,
    generation: string,
    id: string,
    companion: Promise<Companion>,
    signal: AbortSignal,
) {
    const response = transport.fetch('scene', new URL(file, document.baseURI), {
        signal,
        credentials: 'omit',
        redirect: 'error',
    });
    const [data, index] = await Promise.all([
        companion,
        response.then((r): Promise<unknown> | null => (r.ok ? r.json() : null)),
    ]);
    const point = data.points.find((p) => p.id === id && p.scene === scene);
    return openingBatches(index, generation, point?.view?.focus ?? []);
}
