import assert from 'node:assert/strict';
import test from 'node:test';

import { exercises } from '#@/bench/tasks/mechanisms.ts';
import { gameplayWorkload, selection } from '#@/bench/tasks/workload.ts';
import type { Catalog } from '#@/src/catalog.ts';

const map: Catalog = {
  scene: 'm',
  source: { buildGuid: 'a', contentHash: 'b' },
  moving: [],
  anchors: ['b', 'a', 'c', 'd', 'base'].map((id, i) => ({
    id,
    scene: 'm',
    level: 'L',
    kind: i === 4 ? 'base' : 'teleport',
    position: [i < 2 ? 1 : i, i < 2 ? 1 : 0, 0],
    ...(i === 4
      ? { requiresGroundProjection: true, groundRange: [-1, 3] as [number, number] }
      : {}),
  })),
  targets: [
    {
      id: 'm/L/coin',
      level: 'L',
      baseTemplate: 'coin',
      goal: [0, 0, 0],
      interaction: { radius: 0.5, airborne: true },
    },
  ],
};
test('nearest-disabled breaks ties by ID, retains other floors and discloses locked bases', () => {
  const select = (variant: 'nearest-disabled' | 'bases' | 'partial') =>
    gameplayWorkload(map, { group: 'census', variant }).cases[0].query.starts;
  const available = (variant: Parameters<typeof select>[0]) =>
    select(variant)
      .filter((s) => s.state === 'available')
      .map((s) => s.id);
  assert.deepEqual(available('nearest-disabled'), ['b', 'c', 'd']);
  assert.equal(available('partial').length, 2);
  assert.equal(select('nearest-disabled').length, 5);
  assert.deepEqual(select('bases').find((a) => a.id === 'base')?.groundRange, [-1, 3]);
  assert.equal(available('bases').length, 5);
});
test('an independent goal hit can miss an exercise or use the wrong device', () => {
  const task = {
    ...gameplayWorkload(map, { group: 'census' }).cases[0],
    mechanism: {
      group: 'rope',
      scenario: 'm',
      trained: false,
      expected: 'complete' as const,
      device: 'a',
      assertions: ['exercise:rope'],
    },
  };
  const proof = { modes: ['rope'], connections: ['rope/b/u'], supports: [], boosts: [] };
  assert.equal(exercises(task).rope, null);
  assert.equal(exercises(task, proof).rope, false);
  assert.equal(exercises(task, { ...proof, connections: ['rope/a/u'] }).rope, true);
});

test('a new scene with one public target is a valid development sample', () => {
  const { cases } = gameplayWorkload(map);
  assert.deepEqual(
    cases.map((t) => t.id),
    ['m/L/coin'],
  );
  assert.equal(cases[0].query.starts.length, 5);
  assert.equal(selection.safeParse({ group: 'holdout' }).success, false);
});
