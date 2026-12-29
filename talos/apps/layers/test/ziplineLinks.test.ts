import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ziplineLinks } from '../scripts/region/zipline-links.mjs';

test('exports each reciprocal zipline pair once from the authored target lists', () => {
    const pole = (levelLogicId: number, targets: number[]) => ({
        levelLogicId, entityDataIdKey: 'int_simple_travel_pole_wrdg', dependencyGroupId: 1,
        position: { x: levelLogicId, y: 20, z: 5 },
        properties: [{ key: 'target_list', value: { type: 14,
            valueArray: targets.map((valueBit64) => ({ valueBit64 })),
        } }],
    });
    // All three belong to the same group, and poles 1 and 2 are adjacent, but only pole 3 links to both.
    const files = [
        ['sub.json', { interactives: [pole(1, [3]), pole(2, [3])] }],
        ['main.json', { interactives: [pole(3, [2, 1])] }],
    ];
    assert.deepEqual(ziplineLinks(files), [
        { id: 'zipline:1:3', positions: [[1, 20, 5], [3, 20, 5]] },
        { id: 'zipline:2:3', positions: [[2, 20, 5], [3, 20, 5]] },
    ]);
});
