import assert from 'node:assert/strict';
import { test } from 'node:test';
import { labelHeight } from '../scripts/region/label-height.mjs';

const lower = { positions: [0, 5, 0, 10, 5, 0, 0, 5, 10], indices: [0, 1, 2] };
const upper = { positions: [0, 20, 0, 10, 30, 0, 0, 20, 10], indices: [0, 1, 2] };

test('preserves authored height and chooses the correct support in a stacked location', () => {
    const parts = new Map([[4, lower], [7, upper]]);
    assert.equal(labelHeight(parts, [2, 13, 2], 0, 5), 13);
    assert.equal(labelHeight(parts, [2, 0, 2], 0), 22);
    assert.equal(labelHeight(parts, [2, 0, 2], 0, 6), 5);
    assert.equal(labelHeight(parts, [2, 0, 2], 4, 25), 5);
    assert.equal(labelHeight(parts, [2, 0, 2], 0, 60), 60);
});

test('uses the nearest point on the indexed surface when the label is off the mesh', () => {
    const parts = new Map([[0, upper]]);
    assert.equal(labelHeight(parts, [4, 0, -5], 0), 24);
    assert.equal(labelHeight(parts, [4, 0, -5], 0, 35), 35);
});
