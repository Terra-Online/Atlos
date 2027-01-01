import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  transformPoint,
  trsMatrix,
  unityEulerQuaternion,
} from '3d-data-builder/formats/unity/transform';
import type { Vec3 } from '3d-data-builder/ganglia';
import { supportEndpoints } from '3d-data-builder/physics/game/swept-supports';

const box: Vec3[] = Array.from({ length: 8 }, (_, bits) => [
  bits & 1 ? 2 : -2,
  bits & 2 ? 0.8 : 0.2,
  bits & 4 ? 7 : -7,
]);

test('endpoint boxes cover all collider bodies after placement and retain the path ends', () => {
  const start = trsMatrix([10, 20, 30], unityEulerQuaternion([0, 90, 0]), [1, 2, 1]);
  const end = trsMatrix([15, 40, 35], unityEulerQuaternion([0, 90, 0]), [1, 2, 1]);
  const other: Vec3[] = [
    [-9, 21, 50],
    [-8, 22, 51],
  ];
  const poses: Vec3[][][] = [
    [box.map((p) => transformPoint(start, p)), other],
    [[[100, 200, 300]]],
    [box.map((p) => transformPoint(end, p))],
  ];
  const before = structuredClone(poses);
  const result = supportEndpoints(poses);
  assert.ok(
    result.initial.min.every((value, axis) => Math.abs(value - [-9, 20.4, 28][axis]) < 1e-6),
  );
  assert.ok(result.initial.max.every((value, axis) => Math.abs(value - [17, 22, 51][axis]) < 1e-6));
  assert.ok(
    result.terminal.min.every((value, axis) => Math.abs(value - [8, 40.4, 33][axis]) < 1e-6),
  );
  assert.ok(
    result.terminal.max.every((value, axis) => Math.abs(value - [22, 41.6, 37][axis]) < 1e-6),
  );
  assert.deepEqual(poses, before);
});

test('tilted endpoint bounds enclose the actual box and allow closed paths with coincident ends', () => {
  const tilted = trsMatrix([0, 2, 0], unityEulerQuaternion([25, 0, 0]), [1, 1, 1]);
  const end = box.map((p) => transformPoint(tilted, p));
  const result = supportEndpoints([[box], [end]]);
  assert.ok(result.terminal.max[1] > 5.6);
  assert.ok(result.terminal.min[1] < -0.7);
  for (const p of end) {
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(p[axis] >= result.terminal.min[axis] && p[axis] <= result.terminal.max[axis]);
    }
  }
  const closed = supportEndpoints([[box], [end], [box]]);
  assert.deepEqual(closed.initial, closed.terminal);
  assert.notEqual(closed.initial.min, closed.terminal.min);
  assert.throws(() => supportEndpoints([]), /missing/);
  assert.throws(() => supportEndpoints([[[]]]), /missing/);
  assert.throws(() => supportEndpoints([[[[0, Number.NaN, 0]]]]), /invalid/);
});
