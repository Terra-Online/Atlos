import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClusterLayout, createMarkerOcclusion, type ClusterPoint } from '../src/annotationLayout.ts';

function point(id: string, x: number, options: Partial<ClusterPoint> = {}): ClusterPoint {
    return { id, x, y: 0, depth: 0, type: 'ore', tier: 1, pinned: false, ...options };
}

test('clusters only nearby points of the same type and floor', () => {
    const layout = createClusterLayout(60);
    const points = [point('a', 0), point('b', 24), point('c', 12, { tier: 2 }),
        point('d', 16, { type: 'plant' }), point('e', 16, { pinned: true }),
        point('f', 14, { depth: 0.06 })];
    const { membership } = layout.update(points, 'abcdef', true, true, 0, 100);
    assert.deepEqual([...membership.groups], [['a', ['a', 'b']]]);
    assert.deepEqual([...membership.members], ['b']);
});

test('keeps groups while orbiting, splits after zoom and restores dense mode when toggled off', () => {
    const layout = createClusterLayout(60);
    const points = [point('a', 0), point('b', 24)];
    const initial = layout.update(points, 'ab', true, true, 0, 100);
    assert.equal(initial.membership.groups.size, 1);
    const moving = layout.update(points, 'ab', true, false, 1, 124);
    assert.equal(moving.membership.groups.size, 1);
    const settled = layout.update(points, 'ab', true, false, 1, 300);
    assert.equal(settled.membership.groups.size, 0);
    const toggled = layout.update(points, 'ab', false, true, 1, 400);
    assert.equal(toggled.membership.members.size, 0);
    assert.equal(toggled.pending, false);
});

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
