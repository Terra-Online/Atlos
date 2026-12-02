import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarkerOcclusion, markerBounds } from '../src/components/regionCanvas/annotationLayout.ts';

test('dims only substantially covered markers and restores full opacity as they separate', () => {
    const behind = (distance: number, pinned = false) => {
        const occlude = createMarkerOcclusion();
        assert.equal(occlude(48, 68, false, false, 1), 1);
        return occlude(48 + distance, 68, false, pinned, 1);
    };
    assert.equal(behind(0), 0.64);
    assert(behind(8) > 0.64 && behind(8) < 1);
    assert.equal(behind(18), 1);
    assert.equal(behind(100), 1);
    assert.equal(behind(0, true), 1);
});

test('reuses projected bounds and clears overlap between frames across the grid origin', () => {
    const occlude = createMarkerOcclusion();
    const front = markerBounds(2, 4, false);
    const back = markerBounds(2, 4, false);
    assert.equal(occlude.add(front, false, 1), 1);
    assert.equal(occlude.add(back, false, 1), 0.64);

    occlude.clear();
    markerBounds(90, 4, false, front);
    assert.equal(occlude.add(front, false, 1), 1);
    assert.equal(occlude.add(back, false, 1), 1);
});
