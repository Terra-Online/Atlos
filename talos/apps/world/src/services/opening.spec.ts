import { expect, it } from 'vitest';
import { FOCUS_BYTES } from '@endfield/noclip-format/oem';
import { openingBatches } from './opening';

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
