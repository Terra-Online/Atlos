import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  InteractiveParam,
  LevelInteractive,
} from '3d-data-builder/formats/endfield/level-interactives';
import type { MemoryPackValue } from '3d-data-builder/formats/endfield/memory-pack';
import { UnityClass } from '3d-data-builder/formats/unity/serialized-file';
import {
  transformPoint,
  trsMatrix,
  unityEulerQuaternion,
} from '3d-data-builder/formats/unity/transform';
import type { TypeTreeObject } from '3d-data-builder/formats/unity/type-tree';
import type { PPtr } from '3d-data-builder/formats/unity/values';
import { readPrefabSupport } from '3d-data-builder/game/prefab-support';
import { bindingKey } from '3d-data-builder/game/prefabs/pose-paths';
import type { Vec3 } from '3d-data-builder/ganglia';
import type { AssetResolver, ObjectRef } from '3d-data-builder/install/assets/assets';
import { forkliftOf, forkliftSupports } from '3d-data-builder/physics/game/forklift-supports';
import { supportBounds } from '3d-data-builder/physics/game/swept-supports';

const floatBits = (value: number) => {
  const data = new DataView(new ArrayBuffer(4));
  data.setFloat32(0, value);
  return BigInt(data.getUint32(0));
};
const property = (key: string, type: number, values: bigint[]): MemoryPackValue => ({
  key,
  value: { type, valueArray: values.map((bits) => ({ valueBit64: String(bits) })) },
});
const vectorProperty = (key: string, point: Vec3) => property(key, 12, point.map(floatBits));
const param = (key: string, type: number, values: bigint[]): InteractiveParam => ({
  key,
  type,
  values: values.map((bits) => ({ bits, text: null })),
});
const template = (): MemoryPackValue => ({
  componentList: [
    {
      $type: 'Beyond_Gameplay_InteractiveLogicControllerComponentDataForMemoryPack',
      logicType: 24,
      propertyList: [property('logic_type', 3, [24n])],
    },
  ],
  configProperties: [
    vectorProperty('start_pos', [3, 0.5, 0]),
    vectorProperty('end_pos', [3, 4.5, 0]),
    property('speed', 5, [floatBits(2)]),
  ],
  saveProperties: [property('state', 3, [0n]), property('is_on', 1, [1n])],
  templateVariant: [
    [
      'variant',
      {
        diffProperties: [
          vectorProperty('end_pos', [3, 8.5, 0]),
          property('speed', 5, [floatBits(4)]),
        ],
      },
    ],
  ],
});
const row = (): LevelInteractive => ({
  id: 1n,
  template: 'unrelated-name',
  createState: 0,
  position: [10, 20, 30],
  rotation: [0, 90, 0],
  scale: [2, 3, 4],
  modelScale: 0,
  isLocked: false,
  properties: [],
  componentProperties: new Map(),
});
const pointer = (id: number) => ({ m_FileID: 0, m_PathID: BigInt(id) });
const identity = trsMatrix([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);

const sourceMesh = (): TypeTreeObject => {
  const bounds = { m_Center: { x: 0.5, y: 0, z: 0.5 }, m_Extent: { x: 0.5, y: 0, z: 0.5 } };
  return {
    m_Name: 'synthetic collider',
    m_BakedTriangleCollisionMesh: new Uint8Array(),
    m_VertexData: {
      m_VertexCount: 4,
      m_Channels: [{ stream: 0, offset: 0, format: 0, dimension: 3 }],
      m_DataSize: new Uint8Array(
        new Float32Array([999, 999, 999, 0, 0, 0, 1, 0, 0, 0, 0, 1]).buffer,
      ),
    },
    m_IndexFormat: 0,
    m_IndexBuffer: new Uint8Array(new Uint16Array([8, 0, 1, 2, 8]).buffer),
    m_SubMeshes: [
      {
        firstByte: 2,
        indexCount: 3,
        topology: 0,
        baseVertex: 1,
        firstVertex: 1,
        vertexCount: 3,
        localAABB: bounds,
      },
    ],
    m_LocalAABB: bounds,
    m_BindPose: [],
    m_BoneNameHashes: [],
  };
};

const prefab = (field: string, mesh: TypeTreeObject | null = null) => {
  const objects = new Map<number, { classId: number; data: TypeTreeObject }>();
  const node = (id: number, position: Vec3, children: number[], components: number[]) => {
    objects.set(id, {
      classId: UnityClass.GameObject,
      data: {
        m_IsActive: true,
        m_Component: [id + 1, ...components].map((c) => ({ component: pointer(c) })),
      },
    });
    objects.set(id + 1, {
      classId: UnityClass.Transform,
      data: {
        m_GameObject: pointer(id),
        m_LocalPosition: { x: position[0], y: position[1], z: position[2] },
        m_LocalRotation: { x: 0, y: 0, z: 0, w: 1 },
        m_LocalScale: { x: 1, y: 1, z: 1 },
        m_Children: children.map((c) => pointer(c + 1)),
      },
    });
  };
  node(10, [0, 0, 0], [20, 30], [12]);
  node(20, [3, 0.5, 0], [40], []);
  node(30, [0, 0, 0], [], [32]);
  node(40, [0.25, 1, 0], [], [42]);
  objects.set(12, { classId: UnityClass.MonoBehaviour, data: { [field]: pointer(21) } });
  // an undecodable static chassis must remain outside the moving subtree.
  objects.set(32, { classId: 64, data: { m_Mesh: pointer(99), m_Convex: true } });
  objects.set(42, {
    classId: mesh ? 64 : 65,
    data: mesh
      ? { m_Mesh: pointer(99), m_Convex: false }
      : {
          m_Center: { x: 0, y: 0, z: 0 },
          m_Size: { x: 2, y: 2, z: 2 },
        },
  });
  if (mesh) {
    objects.set(99, { classId: 43, data: mesh });
  }
  const reference = (id: number) =>
    ({
      file: { node: { path: 'CAB-test' } },
      info: { classId: objects.get(id)!.classId, pathId: BigInt(id) },
    }) as ObjectRef;
  const resolver = {
    read: async (ref: ObjectRef) => objects.get(Number(ref.info.pathId))!.data,
    resolve: async (_: ObjectRef, ptr: PPtr) =>
      objects.has(Number(ptr.pathId)) ? reference(Number(ptr.pathId)) : null,
  } as unknown as AssetResolver;
  return { objects, resolver, root: reference(10) };
};

test('forklift control recognizes its component and merges variant and placement properties', () => {
  const placed = row();
  placed.template = 'variant';
  placed.properties = [
    param('speed', 5, [floatBits(6)]),
    param('state', 3, [2n]),
    param('is_on', 1, [0n]),
  ];
  const control = forkliftOf(template(), placed)!;
  assert.deepEqual(control.start, [3, 0.5, 0]);
  assert.deepEqual(control.end, [3, 8.5, 0]);
  assert.equal(control.speed, 6);
  assert.equal(control.initialState, 2);
  assert.equal(control.initiallyOn, false);
  assert.equal(control.assumption, 'fully-enabled');
  placed.componentProperties.set(29, [param('logic_type', 3, [9n])]);
  assert.equal(forkliftOf(template(), placed), null);
  assert.equal(forkliftOf({ componentList: [] }, placed), null);
});

test('forklift control rejects missing poses, invalid speed and malformed state gates', () => {
  for (const bad of [
    param('start_pos', 12, [floatBits(1)]),
    param('end_pos', 12, [floatBits(1), floatBits(Infinity), 0n]),
    param('speed', 5, [floatBits(0)]),
    param('speed', 5, [floatBits(Number.NaN)]),
    param('state', 3, []),
    param('is_on', 1, [2n]),
  ]) {
    const placed = row();
    placed.properties = [bad];
    assert.throws(() => forkliftOf(template(), placed), /invalid forklift/);
  }
  const placed = row();
  placed.componentProperties.set(29, [param('logic_type', 5, [24n])]);
  assert.throws(() => forkliftOf(template(), placed), /invalid forklift logic/);
});

test('lifted selects the moving child hierarchy and preserves the existing seesaw pivot contract', async () => {
  for (const field of ['lifted', 'rotatingRoot', 'MovingPartRoot', 'movingPartRoot']) {
    const source = prefab(field);
    const body = await readPrefabSupport(source.resolver, source.root);
    assert.equal(body.bodies.length, 1);
    assert.deepEqual(supportBounds(body.bodies), { min: [2.25, 0.5, -1], max: [4.25, 2.5, 1] });
    assert.equal(body.movingPart, true);
    assert.equal(body.pivot !== null, field === 'rotatingRoot');
    assert.equal(body.translationRoot !== null, field === 'lifted');
    if (body.pivot) {
      assert.deepEqual(transformPoint(body.pivot, [0, 0, 0]), [3, 0.5, 0]);
    }
  }
});

test('forklift poses replace the rest offset once, retaining rotation, scale, speed and source spans', async () => {
  const source = prefab('lifted');
  const body = await readPrefabSupport(source.resolver, source.root);
  const before = structuredClone(body.bodies);
  const placed = row();
  placed.properties = [param('start_pos', 12, [floatBits(4), floatBits(2), floatBits(1)])];
  const control = forkliftOf(template(), placed)!;
  const placement = trsMatrix(placed.position, unityEulerQuaternion(placed.rotation), placed.scale);
  const result = forkliftSupports('lift', body, placement, control);
  const expected = [control.start, control.end].map((position) =>
    supportBounds([
      before[0].map(([x, y, z]) =>
        transformPoint(placement, [x - 3 + position[0], y - 0.5 + position[1], z + position[2]]),
      ),
    ]),
  );
  assert.deepEqual(result.poses, expected);
  assert.deepEqual(result.endpoints, { initial: expected[0], terminal: expected[1] });
  assert.deepEqual(body.bodies, before);
  assert.equal(result.transfers.length, 1);
  assert.equal(result.transfers[0].speed, 2);
  assert.equal(result.transfers[0].body, 0);
  assert.equal(result.transfers[0].fromPose, 0);
  assert.equal(result.transfers[0].toPose, 1);
  assert.equal(result.surfacePoses.length, result.surfaces.length);
  assert.ok(result.surfacePoses.flat().some((span) => span.fromPose === 0));
  assert.ok(result.surfacePoses.flat().some((span) => span.toPose === 1));
});

test('fully-enabled forklift exports both vertical caps for a disabled initial gate and upper state', async () => {
  const source = prefab('lifted');
  const body = await readPrefabSupport(source.resolver, source.root);
  const placed = row();
  placed.properties = [param('is_on', 1, [0n]), param('state', 3, [1n])];
  const result = forkliftSupports('lift', body, identity, forkliftOf(template(), placed)!);
  assert.equal(result.surfaces.length, 2);
  assert.equal(result.transfers.length, 1);
  assert.deepEqual(result.transfers[0].from, [3.25, 2.5, 0]);
  assert.deepEqual(result.transfers[0].to, [3.25, 6.5, 0]);
  assert.equal(result.control.initialState, 1);
  assert.equal(result.control.initiallyOn, false);
  assert.throws(
    () => forkliftSupports('lift', { ...body, translationRoot: null }, identity, result.control),
    /subtree/,
  );
});

test('a collider with neither a cook nor decodable source fails explicitly', async () => {
  const source = prefab('lifted', { m_BakedTriangleCollisionMesh: new Uint8Array() });
  await assert.rejects(readPrefabSupport(source.resolver, source.root));
});

test('ordinary nonconvex colliders use their indexed static source mesh when the cook is empty', async () => {
  const mesh = sourceMesh();
  const source = prefab('lifted', mesh);
  const body = await readPrefabSupport(source.resolver, source.root);
  assert.deepEqual(body.bodies, [
    [
      [3.25, 1.5, 0],
      [4.25, 1.5, 0],
      [3.25, 1.5, 1],
    ],
  ]);
  for (const invalid of [
    { ...mesh, m_BakedTriangleCollisionMesh: Uint8Array.of(1) },
    { ...mesh, m_BindPose: [{}] },
    {
      ...mesh,
      m_SubMeshes: [
        {
          firstByte: 2,
          indexCount: 3,
          topology: 3,
          baseVertex: 1,
          firstVertex: 1,
          vertexCount: 3,
          localAABB: mesh.m_LocalAABB,
        },
      ],
    },
  ]) {
    const broken = prefab('lifted', invalid);
    await assert.rejects(readPrefabSupport(broken.resolver, broken.root));
  }
});

test('a root-moving platform uses the whole model only when its controller authorizes it', async () => {
  const source = prefab('unrelatedField');
  source.objects.set(32, {
    classId: 65,
    data: { m_Center: { x: 0, y: 0, z: 0 }, m_Size: { x: 2, y: 1, z: 2 } },
  });
  const ordinary = await readPrefabSupport(source.resolver, source.root);
  assert.equal(ordinary.movingPart, false);
  const moving = await readPrefabSupport(source.resolver, source.root, { rootMotion: true });
  assert.equal(moving.movingPart, true);
  assert.deepEqual(moving.movingRoot, identity);
  assert.deepEqual(moving.bodies, ordinary.bodies);
  const explicit = prefab('lifted');
  const preferred = await readPrefabSupport(explicit.resolver, explicit.root, { rootMotion: true });
  assert.notDeepEqual(preferred.movingRoot, identity);
  assert.deepEqual(
    preferred.bodies,
    (await readPrefabSupport(explicit.resolver, explicit.root)).bodies,
  );
  const invalid = prefab('unrelatedField');
  await assert.rejects(readPrefabSupport(invalid.resolver, invalid.root, { rootMotion: true }));
});

test('whole-prefab export retains chassis and moving solids with indexed faces', async () => {
  const source = prefab('lifted');
  source.objects.set(32, {
    classId: 65,
    data: { m_Center: { x: 0, y: 0, z: 0 }, m_Size: { x: 6, y: 1, z: 4 } },
  });
  const moving = await readPrefabSupport(source.resolver, source.root);
  const whole = await readPrefabSupport(source.resolver, source.root, { wholePrefab: true });
  assert.equal(moving.bodies.length, 1);
  assert.equal(whole.bodies.length, 2);
  assert.ok(whole.bodyTriangles.every((triangles) => triangles?.length === 12));
  assert.deepEqual(supportBounds(whole.bodies), { min: [-3, -0.5, -2], max: [4.25, 2.5, 2] });
});

test('whole-prefab export applies active state and clip transforms to collision', async () => {
  const source = prefab('lifted');
  for (const id of [10, 20, 30, 40]) source.objects.get(id)!.data.m_Name = 'node' + id;
  source.objects.set(32, {
    classId: 65,
    data: { m_Center: { x: 0, y: 0, z: 0 }, m_Size: { x: 6, y: 1, z: 4 } },
  });
  const whole = await readPrefabSupport(source.resolver, source.root, {
    wholePrefab: true,
    pose: {
      key: 'open',
      active: new Map([['node30', false]]),
      clips: [
        {
          animator: null,
          transforms: new Map([
            [bindingKey('node20/node40'), [{ kind: 'position', value: [0, 5, 0] }]],
          ]),
          active: new Map(),
          materials: new Map(),
          renderers: new Map(),
          motion: null,
        },
      ],
    },
  });
  assert.equal(whole.bodies.length, 1);
  assert.deepEqual(supportBounds(whole.bodies), { min: [2, 4.5, -1], max: [4, 6.5, 1] });
  assert.equal(whole.bodyTriangles[0]?.length, 12);
});
