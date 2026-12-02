import assert from 'node:assert/strict';
import { test } from 'node:test';
import { regionTerrain } from '../scripts/region/region-terrain.mjs';

const transform = { scaleX: 1, scaleZ: 1, offsetX: 0, offsetZ: 0 };
const area = (id: string, left: number, right: number) => ({
    level: id,
    area: { id, polygon: [[[left, -10], [right, -10], [right, 0], [left, 0]]] },
});

test('reassigns source polygons and keeps the original slope across a painted seam', () => {
    const split = regionTerrain([area('a', 0, 5), area('b', 5, 10)],
        new Map([['0,0', 'a']]), 10, transform, 0);
    const reassign = [[6, 6, 1], [9, 9, 1], [6, 6, 9]];
    const moved: unknown[] = [];
    split(reassign, (level: string, piece: number[][]) => moved.push([level, piece]));
    assert.deepEqual(moved, [['b', reassign]]);

    const pieces: [string, number[][]][] = [];
    split([[2, 2, 2], [8, 8, 2], [2, 2, 8]], (level: string, piece: number[][]) => pieces.push([level, piece]));
    assert.deepEqual(pieces.map(([level]) => level), ['a', 'b']);
    for (const [level, piece] of pieces) {
        assert.ok(piece.every(([x, y]) => (level === 'a' ? x <= 5 : x >= 5) && y === x));
        assert.deepEqual(piece.filter(([x]) => x === 5), [[5, 5, 2], [5, 5, 5]]);
    }
});

test('assigns overlap and gap surfaces to a single native owner', () => {
    const split = regionTerrain([area('a', 0, 6), area('b', 4, 8)],
        new Map([['0,0', 'b']]), 10, transform, 0);
    const check = (left: number) => {
        const result: string[] = [];
        split([[left, 0, 1], [left + 0.1, 0, 2], [left, 0, 3]], (owner: string) => result.push(owner));
        return result;
    };
    assert.deepEqual(check(2), ['a']);
    assert.deepEqual(check(5), ['b']);
    assert.deepEqual(check(9), ['b']);
});
