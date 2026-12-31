import { expect, it, vi } from 'vitest';
import { FOCUS_BYTES } from '@endfield/noclip-format/oem';
import { opening, openingBatches } from './opening';
import { transport } from './transport';
import { OPENING_PAGE_SIZE, pointOpening, type PackedIndex } from '@endfield/noclip-format/edition';

const generation = 'a'.repeat(32);
const table = {
    generation,
    groups: [
        ['cells', 64, [8, 32, 12, 7, 0, 4, 6, 4, 4]],
        ['sky', 4096, [1, 0, 4096]],
    ],
};

it('prefetches only baked members, in archive order with no duplicate reads', () => {
    expect(openingBatches(table, generation, [8, 6, 8, 99])).toEqual([
        {
            path: 'cells',
            ranges: [
                { offset: 4, length: 4, fileSize: 64 },
                { offset: 32, length: 12, fileSize: 64 },
            ],
        },
    ]);
});

it('starts aligned mip tails only with confirmed device support and shares the byte limit', () => {
    const mixed = { generation, groups: [['cells', 64, [8, 32, 12], [9, 0, 16]]] };
    expect(openingBatches(mixed, generation, [8, 9])[0].ranges).toEqual([
        { offset: 32, length: 12, fileSize: 64 },
    ]);
    expect(openingBatches(mixed, generation, [8, 9], true)[0].ranges).toEqual([
        { offset: 0, length: 16, fileSize: 64 },
        { offset: 32, length: 12, fileSize: 64 },
    ]);
    const excess = { generation, groups: [['cells', FOCUS_BYTES + 1, [1, 0, 1], [2, 1, FOCUS_BYTES]]] };
    expect(openingBatches(excess, generation, [1, 2], true)).toEqual([]);
});

it('preloads only the selected ID page and keeps nearby reads separate from the target', () => {
    const groups: PackedIndex['groups'] = [
        ['district', 'valley', [11, ...Array<number>(OPENING_PAGE_SIZE - 1).fill(2), 68_000_000_000], 'first'],
        ['district', 'cave', [12], 'other'],
        ['annex', 'ship', [26]],
    ];
    expect(pointOpening(groups, '11')?.file).toBe('assets/opening-first-0.json');
    const last = 11 + (OPENING_PAGE_SIZE - 1) * 2;
    expect(pointOpening(groups, String(last))?.file).toBe('assets/opening-first-0.json');
    expect(pointOpening(groups, String(last + 68_000_000_000))?.file).toBe('assets/opening-first-1.json');
    expect(pointOpening(groups, '12')).toEqual({
        partition: 'district', scene: 'cave', file: 'assets/opening-other-0.json',
    });
    expect(pointOpening(groups, '26')?.scene).toBe('ship');
    expect(pointOpening(groups, '26')?.file).toBeUndefined();
    for (const id of ['14', '27', '-1', '01', '11.0']) expect(pointOpening(groups, id)).toBeUndefined();
    const page = { ...table, nearby: { '12': [8, 7, 6, 7] } };
    const primary = openingBatches(table, generation, [8]);
    expect(openingBatches(page, generation, [8], true, '13', 8)).toEqual(primary);
    expect(openingBatches(page, generation, [8], true, '12', 4)).toEqual([
        ...primary, { path: 'cells', ranges: [{ offset: 0, length: 4, fileSize: 64 }] },
    ]);
});

it('can start a pinned point before its companion and only falls back for a missing ID', async () => {
    vi.stubGlobal('document', { baseURI: 'https://world.test/' });
    const fetch = vi.spyOn(transport, 'fetch').mockImplementation(() =>
        Promise.resolve(Response.json({ ...table, focus: { '12': [8] } })));
    const fallback = vi.fn(() => [6]);
    const signal = new AbortController().signal;
    try {
        const page = 'assets/opening-test.json';
        expect(await opening(page, generation, fallback, signal, '12')).toEqual(openingBatches(table, generation, [8]));
        expect(await opening(page, 'stale', fallback, signal, '12')).toEqual([]);
        expect(fallback).not.toHaveBeenCalled();
        expect(await opening(page, generation, fallback, signal, '13')).toEqual(openingBatches(table, generation, [6]));
        expect(fallback).toHaveBeenCalledTimes(1);
    } finally {
        fetch.mockRestore();
        vi.unstubAllGlobals();
    }
});

it('discards stale, out-of-bounds or oversized opening hints', () => {
    expect(openingBatches(table, 'b'.repeat(32), [8])).toEqual([]);
    for (const members of [
        [1, 1, FOCUS_BYTES + 1],
        [1, -1, 1],
        [1, FOCUS_BYTES + 2, 1],
        [1, 0],
        [1, 0, 0],
    ]) {
        const data = {
            generation,
            groups: [['cells', FOCUS_BYTES + 2, members]],
        };
        expect(openingBatches(data, generation, [1])).toEqual([]);
    }
});
