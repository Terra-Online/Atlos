import assert from 'node:assert/strict';
import test from 'node:test';

import { components, diagnose, type Graph } from '#@/bench/research/connectivity.ts';
import { discover } from '#@/bench/research/discovery.ts';
import { wander } from '#@/bench/research/witness.ts';
import type { Action, Vec3 } from '#@/src/kernel/index.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import { physical } from '#@/test/scene.ts';

test('a one-way drop reaches the lower component and no reverse witness follows', () => {
  const graph: Graph = {
    points: [
      [0, 5, 0],
      [1, 5, 0],
      [3, 0, 0],
      [4, 0, 0],
    ],
    edges: [
      [0, 1, 'walk', false],
      [1, 0, 'walk', false],
      [1, 2, 'drop', true],
      [2, 3, 'walk', false],
      [3, 2, 'walk', false],
    ],
    start: [0],
    goal: [3],
  };
  assert.equal(components(graph).count, 2);
  assert(components(graph).connected);
  assert(!components({ ...graph, start: [3], goal: [0] }).connected);
  assert(!components({ ...graph, edges: graph.edges.filter((e) => !e[3]) }).connected);
  const row = {
    id: 'test',
    group: {},
    key: 'x',
    status: 'empty' as const,
    deliveries: [],
    elapsedMs: 1,
    late: 0,
    tailMs: 0,
    verifyMs: 0,
  };
  assert.equal(diagnose(row).stage, 'unknown');
  assert.equal(diagnose({ ...row, diagnostics: { entryAttached: false } }).stage, 'entry');
  assert.equal(diagnose({ ...row, diagnostics: { exitAttached: false } }).stage, 'exit');
  assert.equal(
    diagnose({
      ...row,
      diagnostics: { connected: true },
      deliveries: [{ status: 'rejected', ms: 1, index: 1, reason: 'gait' }],
    }).stage,
    'physical',
  );
});

test('a seeded walk is evidence for the exact goal and can be replayed from the original start', () => {
  const sample = () =>
    wander(physical, [0, 0.005, 0], 'deterministic', 'unseen-region', 'standard');
  const generated = sample();
  assert(generated.sample);
  assert.deepEqual(sample(), generated);
  const [proof] = prepareMotion(physical).execute([generated.sample]);
  assert(proof.status === 'valid' && proof.cost > 0);
  assert.equal(generated.sample.query.waypoints, undefined);
});

test('landing coverage counts distinct cells, including valid but walkable jumps, within budget', () => {
  const origin: Vec3 = [0, 0.005, 0];
  const jump = (x: number): Action => ({
    mode: 'jump',
    sprint: false,
    dash: false,
    to: [x, 0.005, 0],
  });
  const sample = (xs: number[], calls = 32) =>
    discover(physical, origin, 'standard', 'seed', () => xs.map(jump), { calls });
  const a = sample([7, 2, 2, 3]),
    b = sample([3, 2, 7, 2]);
  assert.equal(a.valid, 3);
  assert.equal(a.duplicates, 1);
  assert.equal(a.walkable, 3);
  assert.equal(sample([7, 8]).valid, 0);
  assert.deepEqual(a.regions.toSorted(), b.regions.toSorted());
  assert.equal(sample([7, 2], 2).valid, 0);
  assert.equal(sample([2, 7], 2).valid, 1);
});
