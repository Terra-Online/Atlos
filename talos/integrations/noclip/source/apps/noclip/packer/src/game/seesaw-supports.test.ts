import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	inverseTransformPoint,
	trsMatrix,
	unityEulerQuaternion,
} from '@endfield/formats/unity/transform';

import type { Vec3 } from '@opendfieldmap/ganglia';
import { createCollisionWorld } from '@opendfieldmap/ganglia/collision';

import { seesawSupports } from '@opendfieldmap/ganglia-data/extractor/game/seesaw-supports';

const box: Vec3[] = Array.from({ length: 8 }, (_, bits) => [
	bits & 1 ? 2 : -2,
	bits & 2 ? 0.8 : 0.2,
	bits & 4 ? 7 : -7,
]);
const identity = trsMatrix([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
const worldOf = (surfaces: ReturnType<typeof seesawSupports>['surfaces']) => {
	const positions = surfaces
		.flatMap((s) => [
			s.vertices[0],
			s.vertices[1],
			s.vertices[2],
			s.vertices[0],
			s.vertices[2],
			s.vertices[3],
		])
		.flat();
	return createCollisionWorld({
		positions,
		indices: Array.from({ length: positions.length / 3 }, (_, i) => i),
	});
};

test('seesaw upper envelope retains a low pivot and independently raised ends', () => {
	const result = seesawSupports('board', [box], identity, identity, 25);
	const world = worldOf(result.surfaces);
	const support = (z: number) => world.groundAt([0, 0, z], { maxUp: 5, maxDown: 1, maxSlope: 85 });
	assert.ok(support(0)!.position[1] < 1);
	assert.ok(support(-5)!.position[1] > 2.5);
	assert.ok(support(5)!.position[1] > 2.5);
	assert.equal(result.transfers.length, 0);
	assert.deepEqual(box[0], [-2, 0.2, -7]);
});

test('seesaw envelope applies the actual pivot and world placement', () => {
	const pivot = trsMatrix([0, 2, 0], [0, 0, 0, 1], [1, 1, 1]);
	const translated = box.map((p) => [p[0], p[1] + 2, p[2]] as Vec3);
	const placement = trsMatrix([10, 20, 30], unityEulerQuaternion([0, 90, 0]), [1, 1, 1]);
	const result = seesawSupports('board', [translated], pivot, placement, 25);
	const world = worldOf(result.surfaces);
	const center = world.groundAt([10, 22, 30], { maxUp: 5, maxDown: 1, maxSlope: 85 });
	const end = world.groundAt([15, 22, 30], { maxUp: 5, maxDown: 1, maxSlope: 85 });
	assert.ok(center && center.position[1] < 23);
	assert.ok(end && end.position[1] > 24.5);
	assert.throws(() => seesawSupports('bad', [box], identity, identity, Number.NaN), /invalid/);
	assert.throws(() => seesawSupports('bad', [box.slice(1)], identity, identity, 25), /box collider/);
});

test('each seesaw face retains its actual winning discrete tilt pose after placement', () => {
	const placement = trsMatrix([10, 20, 30], unityEulerQuaternion([0, 90, 0]), [1, 1, 1]);
	const result = seesawSupports('board', [box], identity, placement, 25);
	assert.equal(result.surfacePoses.length, result.surfaces.length);
	const used = new Set<number>();
	for (const [index, surface] of result.surfaces.entries()) {
		const [span] = result.surfacePoses[index];
		assert.equal(result.surfacePoses[index].length, 1);
		assert.equal(span.body, 0);
		assert.equal(span.fromPose, span.toPose);
		used.add(span.fromPose);
		const bounds = result.poses[span.fromPose];
		assert.ok(bounds);
		// the centred board's box midpoint gives sin/cos of its source tilt, even after world rotation.
		const middle = inverseTransformPoint(
			placement,
			bounds.min.map((value, axis) => (value + bounds.max[axis]) / 2),
		);
		const angle = Math.atan2(middle[2], middle[1]);
		const c = Math.cos(angle),
			s = Math.sin(angle);
		for (const point of surface.vertices) {
			assert.ok(
				point.every((value, axis) => value >= bounds.min[axis] - 1e-6 && value <= bounds.max[axis] + 1e-6),
			);
			const [x, y, z] = inverseTransformPoint(placement, point);
			const local = [x, y * c + z * s, -y * s + z * c];
			assert.ok(Math.abs(local[0]) <= 2 + 1e-6);
			assert.ok(local[1] >= 0.2 - 1e-6 && local[1] <= 0.8 + 1e-6);
			assert.ok(Math.abs(local[2]) <= 7 + 1e-6);
			assert.ok(Math.abs(local[1] - 0.8) < 1e-6 || Math.abs(Math.abs(local[2]) - 7) < 1e-6);
		}
	}
	assert.ok(used.size >= 3);
});
