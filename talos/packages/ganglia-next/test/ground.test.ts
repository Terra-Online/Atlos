import assert from 'node:assert/strict';
import test from 'node:test';

import type { Vec3, Request, PhysicalInput } from '#@/src/kernel/index.ts';
import { compare } from '#@/test/conformance.ts';
import { physical } from '#@/test/scene.ts';

function walk(a: Vec3, b: Vec3): Request {
  return {
    query: { starts: [{ id: 't', position: a, state: 'available', cost: 0.5 }], goal: b },
    plan: { start: 't', actions: [{ mode: 'walk', to: b, sprint: false, dash: false }] },
  };
}

test('settle at the floor and price the start exactly once, including a zero-length trip', () => {
  const q = walk([0, 0.45, 0], [2, 0.005, 0]);
  const locked = structuredClone(q);
  locked.query.starts[0].state = 'locked';
  const zero = walk([0, 0, 0], [0, 0, 0]);
  zero.plan.actions = [];
  const [a, b, c] = compare(physical, [q, locked, zero], 'multi');
  assert(a.status === 'valid' && Math.abs(a.cost - 0.9) < 1e-9);
  assert.deepEqual(b, { status: 'rejected', reason: 'start', index: 0 });
  assert(c.status === 'valid' && c.cost === 0.5);
});

function step(h: number): PhysicalInput {
  const rect = (x: number, b: number, y: number): Vec3[] => [
    [x, y, -2],
    [x, y, 2],
    [b, y, 2],
    [b, y, -2],
  ];
  const surfaces = [rect(-2, 0, 0), rect(0, 2, h)].map((vertices, i) => ({
    id: String(i),
    vertices,
  }));
  return {
    ...physical,
    ground: { ...physical.ground, surfaces },
    collision: {
      positions: surfaces.flatMap((s) => s.vertices.flat()),
      indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
    },
  };
}
test('the tangent foot clears a low rim, but cannot subdivide an excessive rise', () => {
  for (const h of [0.1, 0.135, 0.3, 0.35, 0.4]) {
    const p: Vec3 = [-1, 0.005, 0],
      q: Vec3 = [1, h + 0.005, 0];
    const [up, down] = compare(step(h), [walk(p, q), walk(q, p)], 'riser ' + h);
    for (const value of [up, down]) {
      if (h <= 0.3) assert.equal(value.status, 'valid');
      else assert.deepEqual(value, { status: 'rejected', reason: 'step', index: 0 });
    }
  }
});
test('a loaded hole, a missing source and an unloaded footprint have different verdicts', () => {
  const q = walk([1, 0.005, 1], [3, 0.005, 1]);
  const ground = {
    ...physical.ground,
    tiles: [{ x: 0, z: 0 }],
    build: { cellSize: 0.1, tileCells: 20 },
  };
  for (const [reason, world] of [
    ['unloaded', { ...physical, ground }],
    ['source-missing', { ...physical, ground: { ...ground, missingTiles: [{ x: 1, z: 0 }] } }],
    ['support', { ...physical, ground, collision: { positions: [], indices: [] } }],
  ] satisfies [string, PhysicalInput][]) {
    const [result] = compare(world, [q], reason);
    assert(result.status !== 'valid' && result.reason === reason);
  }
});
test('a wall between legal endpoints blocks the full sweep', () => {
  const scene: PhysicalInput = {
    ...physical,
    roundedWalls: [{ state: 'active', min: [-0.1, 0, -1], max: [0.1, 2, 1] }],
  };
  assert.deepEqual(compare(scene, [walk([-1, 0, 0], [1, 0, 0])], 'wall')[0], {
    status: 'rejected',
    reason: 'collision',
    index: 0,
  });
});
