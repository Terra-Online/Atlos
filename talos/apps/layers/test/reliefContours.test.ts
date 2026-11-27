import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reliefContours } from '../relief-contours.ts';

function deck(x: number, z: number, right: number, top: number, y = 0) {
    return {
        positions: [x, y, z, x, y, top, right, y, top, right, y, z],
        indices: [0, 1, 2, 0, 2, 3],
    };
}

test('omits a coplanar seam even when another batch splits the shared edge', () => {
    const [left, low, high] = reliefContours([
        deck(0, 0, 4, 4), deck(4, 0, 8, 2), deck(4, 2, 8, 4),
    ]);
    assert(left.includes(0));
    assert(!left.includes(4));
    assert(!low.includes(0) && !high.includes(0));
});

test('preserves the edge at a real opening or height step', () => {
    const [nearOpening] = reliefContours([deck(0, 0, 4, 4), deck(4.8, 0, 9, 4)]);
    const [nearStep] = reliefContours([deck(0, 0, 4, 4), deck(4, 0, 8, 4, 1)]);
    assert(nearOpening.includes(4));
    assert(nearStep.includes(4));
});

test('does not extrude a long thin mesh shard without supporting surface', () => {
    const [sliver] = reliefContours([deck(0, 0, 8, 0.28)]);
    assert.deepEqual(sliver, []);
});
