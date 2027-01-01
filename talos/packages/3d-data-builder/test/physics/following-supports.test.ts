import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LevelInteractive } from '3d-data-builder/formats/endfield/level-interactives';
import type { MemoryPackValue } from '3d-data-builder/formats/endfield/memory-pack';
import {
  transformPoint,
  trsMatrix,
  unityEulerQuaternion,
} from '3d-data-builder/formats/unity/transform';
import { collisionBox } from '3d-data-builder/game/collision-ground';
import type { Vec3 } from '3d-data-builder/ganglia';
import { followingSupport, isFollowingBox } from '3d-data-builder/physics/game/following-supports';

const bits = (v: number) => {
  const data = new DataView(new ArrayBuffer(4));
  data.setFloat32(0, v);
  return String(data.getUint32(0));
};
const param = (key: string, values: number[], type = 5) => ({
  key,
  value: {
    type,
    valueArray: values.map((v) => ({
      valueBit64: type === 3 ? String(v) : bits(v),
      valueString: null,
    })),
  },
});
const template = (): MemoryPackValue => ({
  componentList: [
    {
      $type: '_InteractiveLogicControllerComponentDataForMemoryPack',
      propertyList: [param('logic_type', [12], 3)],
    },
  ],
  configProperties: [param('box_max_distance', [65]), param('end_pos', [100, 2, 300], 11)],
  saveProperties: [param('state', [0], 3)],
});
const row = {
  template: 'box',
  position: [10, 0, 20],
  properties: [],
  componentProperties: new Map(),
} as unknown as LevelInteractive;
const bodies: Vec3[][] = [
  collisionBox([1, 1, 1]).vertices.map((p): Vec3 => [p[0] + 10, p[1] + 1, p[2] + 20]),
];

test('sources retain the authored activity range and actual solid without a transport state space', () => {
  const data = followingSupport('x', 'level', 'model', template(), row, bodies, 'box');
  assert.equal(isFollowingBox(template(), row), true);
  assert.deepEqual(data.spawn, row.position);
  assert.equal(data.maxDistance, 65);
  assert.deepEqual(
    data.bodies[0],
    [0, 1, 3, 2, 4, 5, 7, 6].map((i) => bodies[0][i]),
  );
  assert.equal(data.assumption, 'placement-within-activity-range');
  assert.equal('surfaces' in data, false);
  assert.equal('activation' in data, false);
  assert.equal('movement' in data, false);
});

test('saved state restores the activity centre once without granting a separate free endpoint', () => {
  const saved = template() as Record<string, MemoryPackValue>;
  saved.saveProperties = [param('state', [1], 3)];
  const data = followingSupport('x', 'level', 'model', saved, row, bodies, 'box');
  assert.deepEqual(data.spawn, [100, 2, 300]);
  assert.deepEqual(data.bodies[0][0], [99, 2, 299]);
  assert.deepEqual(bodies[0][0], [9, 0, 19]);
});

test('invalid activity ranges and solids do not grant placements', () => {
  const invalid = template() as Record<string, MemoryPackValue>;
  invalid.configProperties = [param('box_max_distance', [-1])];
  assert.throws(
    () => followingSupport('x', 'level', 'model', invalid, row, bodies, 'box'),
    /activity range/,
  );
  assert.throws(
    () => followingSupport('x', 'level', 'model', template(), row, [], 'box'),
    /solid geometry/,
  );
});

test('controller declaration is a fallback, while effective placement properties take precedence', () => {
  const source = template() as Record<string, MemoryPackValue>;
  source.componentList = [
    {
      $type: '_InteractiveLogicControllerComponentDataForMemoryPack',
      logicType: 12,
      propertyList: [],
    },
  ];
  assert.equal(isFollowingBox(source, row), true);
  const changed = {
    ...row,
    componentProperties: new Map([
      [29, [{ key: 'logic_type', type: 3, values: [{ bits: 24n, text: null }] }]],
    ]),
  } as LevelInteractive;
  assert.equal(isFollowingBox(source, changed), false);
});

test('rotated mirrored multiple BoxColliders preserve coordinates with bit-indexed edge axes', () => {
  const source = [1, -1].map((sign) =>
    collisionBox([1, 2, 3]).vertices.map((p) =>
      transformPoint(trsMatrix([10, 2, 20], unityEulerQuaternion([0, 37, 0]), [sign, 1, 1]), p),
    ),
  );
  const before = structuredClone(source);
  const result = followingSupport('x', 'level', 'model', template(), row, source, 'box');
  assert.deepEqual(source, before);
  for (let i = 0; i < source.length; i++) {
    const b = result.bodies[i];
    assert.deepEqual(
      [...b].map((p) => JSON.stringify(p)).sort(),
      [...source[i]].map((p) => JSON.stringify(p)).sort(),
    );
    for (let bits = 0; bits < 8; bits++)
      for (let axis = 0; axis < 3; axis++) {
        const expected =
          b[0][axis] +
          [1, 2, 4].reduce((sum, mask) => sum + (bits & mask ? b[mask][axis] - b[0][axis] : 0), 0);
        assert.ok(Math.abs(b[bits][axis] - expected) < 1e-5);
      }
  }
  const convex = followingSupport('x', 'level', 'model', template(), row, source, 'convex');
  assert.equal(convex.geometryKind, 'convex');
  assert.deepEqual(convex.bodies, source);
});
