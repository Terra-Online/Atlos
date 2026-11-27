import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiddenReliefFaces } from '../relief-cleanup.ts';

test('hides fins and disconnected scraps, but keeps a small anchored platform', () => {
    const positions = [
        0, 0, 0, 0, 0, 4, 4, 0, 4, 4, 0, 2.15, 4, 0, 2, 4, 0, 0,
        8, 0, 2.05,
        10, 0, 10, 10.1, 3, 10, 10, 0, 10.2,
        12, 0, 12, 12, 0, 12.4, 12.4, 0, 12,
        15, 0, 15, 15, 0, 15.4, 15.4, 0, 15,
    ];
    const indices = [
        0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5,
        3, 6, 4,
        7, 8, 9,
        10, 11, 12,
        13, 14, 15,
    ];
    assert.deepEqual([...hiddenReliefFaces(positions, indices, [[15.12, 0.2, 15.1]])].sort(), [4, 5, 6]);
    assert.deepEqual([...hiddenReliefFaces(positions, indices, [])].sort(), [4, 5, 6, 7]);
});

test('keeps a layer focusable when its only authored landing surface is small', () => {
    const positions = [0, 0, 0, 0, 0, 0.4, 0.4, 0, 0];
    assert.deepEqual([...hiddenReliefFaces(positions, [0, 1, 2], [])], []);
});
