import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClusterMotion } from '../src/clusterMotion.ts';
import type { Position } from '../src/region.ts';

const points = new Map<string, Position>([['a', [0, 0, 0]], ['b', [24, 12, 0]]]);
const grouped = { groups: new Map([['a', ['a', 'b']]]), members: new Set(['b']) };
const separate = { groups: new Map<string, string[]>(), members: new Set<string>() };

test('splits from the cluster center and fades its old representation out', () => {
    const motion = createClusterMotion();
    const initial = motion.update(grouped, points, 'ab', 100, true);
    assert.deepEqual(initial.poses.map(({ position, opacity }) => [position, opacity]), [[[12, 6, 0], 1]]);
    assert.equal(initial.pending, false);

    const start = motion.update(separate, points, 'ab', 200, true);
    assert.equal(start.pending, true);
    assert.deepEqual(start.poses.map(({ position, opacity }) => [position, opacity]),
        [[[12, 6, 0], 0], [[12, 6, 0], 0], [[12, 6, 0], 1]]);
    const moving = motion.update(separate, points, 'ab', 300, true);
    assert(moving.poses[0].position[0] < 12 && moving.poses[1].position[0] > 12);
    assert(moving.poses.every(({ opacity }) => opacity > 0 && opacity < 1));

    const settled = motion.update(separate, points, 'ab', 520, true);
    assert.equal(settled.pending, false);
    assert.deepEqual(settled.poses.map(({ position }) => position), [...points.values()]);
});

test('reverses into a cluster from the current on-screen poses', () => {
    const motion = createClusterMotion();
    motion.update(grouped, points, 'ab', 100, true);
    motion.update(separate, points, 'ab', 200, true);
    const split = motion.update(separate, points, 'ab', 300, true);
    const merge = motion.update(grouped, points, 'ab', 300, true);
    for (const pose of merge.poses) {
        const previous = split.poses.find(({ visual }) => visual === pose.visual);
        assert.deepEqual(pose.position, previous?.position);
        assert.equal(pose.opacity, previous?.opacity);
    }
    assert.equal(merge.poses.filter(({ exiting }) => exiting).length, 2);
    const settled = motion.update(grouped, points, 'ab', 620, true);
    assert.equal(settled.pending, false);
    assert.equal(settled.poses.length, 1);
    assert.deepEqual(settled.poses[0].position, [12, 6, 0]);
});

test('reduced motion and filter changes commit cluster membership immediately', () => {
    const motion = createClusterMotion();
    motion.update(grouped, points, 'ab', 100, true);
    const reduced = motion.update(separate, points, 'ab', 150, false);
    assert.equal(reduced.pending, false);
    assert.equal(reduced.poses.length, 2);

    motion.update(grouped, points, 'ab', 180, true);
    const filtered = motion.update(separate, new Map([['b', points.get('b')!]]), 'b', 200, true);
    assert.equal(filtered.pending, false);
    assert.deepEqual(filtered.poses.map(({ visual, opacity }) => [visual.id, opacity]), [['b', 1]]);
});
