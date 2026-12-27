import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSuite } from '#@/bench/mechanisms/suite.ts';
import { assessReachability, groupNavigation } from '#@/bench/navigation/evidence.ts';
import { buildNavigation } from '#@/bench/navigation/workload.ts';
import { cases as longRange } from '#@/bench/scenes/map02-long-range.ts';
import type { Surface } from '#@/src/geometry.ts';
import { writeScenePack } from '#@/src/scene-pack.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';

test('a verified one-way drop admits only the downward request and uses replay cost', async () => {
  const request = (from: number, to: number): RouteQuery => ({
    starts: [{ id: 'ledge', state: 'available', cost: 2, position: [0, from, 0] }],
    goal: [0, to, 0],
  });
  const candidates = [
    { source: 'manual', reference: 'fall', plan: { wait: 1, claimedCost: 0 } },
    { source: 'planner', reference: 'direct', plan: { wait: 0, claimedCost: 99 } },
  ];
  // With g = 10 m/s², a 5 m drop from rest takes one second.
  const check = (query: RouteQuery) =>
    assessReachability(query, candidates, (q, plan) => {
      if (q.starts[0].position[1] - q.goal[1] !== 5) return { status: 'rejected' };
      return { status: 'valid', cost: q.starts[0].cost + plan.wait + 1 };
    });

  const down = await check(request(5, 0));
  assert.equal(down.status, 'known-reachable');
  assert.deepEqual(down.reference, { source: 'planner', reference: 'direct', cost: 3 });
  assert.equal(down.checks.length, 2);
  const up = await check(request(0, 5));
  assert.equal(up.status, 'unknown');
  assert.equal(up.reference, undefined);
});

test('a failed search or absent coverage is inconclusive without an independent proof', async () => {
  const query: RouteQuery = {
    starts: [{ id: 'floor', state: 'available', cost: 0, position: [0, 0, 0] }],
    goal: [0, 5, 0],
  };
  const claims = [{ source: 'search', reference: 'budget', plan: 'unreachable' }];
  const missing = () => ({ status: 'missing-input' as const });
  const open = await assessReachability(query, claims, missing);
  assert.equal(open.status, 'unknown');
  assert.deepEqual(open.checks[0].execution, { status: 'missing-input' });

  // A closed two-floor fixture with only a directed drop admits a height bound.
  const proof = (q: RouteQuery) =>
    q.goal[1] > q.starts[0].position[1] ? 'drop-only/nonincreasing-height' : undefined;
  const closed = await assessReachability(query, claims, missing, proof);
  assert.equal(closed.status, 'proven-unreachable');
  assert.equal(closed.proof, 'drop-only/nonincreasing-height');
});

test('an invalid time cannot outrank a verified zero-cost arrival', async () => {
  const query: RouteQuery = {
    starts: [{ id: 'here', state: 'available', cost: 0, position: [1, 0, 0] }],
    goal: [1, 0, 0],
  };
  const plans = [NaN, -1, 0].map((plan) => ({ source: 'fixture', reference: String(plan), plan }));
  const checked = await assessReachability(query, plans, (_, cost) => ({ status: 'valid', cost }));
  assert.equal(checked.reference?.cost, 0);
  assert.deepEqual(
    checked.checks.map(({ execution }) => execution.status),
    ['error', 'error', 'valid'],
  );
});

test('the 14 original requests coexist with two-way samples from clear floors on each map', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-navigation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { source, sources } = await readSuite(
    fileURLToPath(new URL('../bench/scenes/mechanisms/suite.json', import.meta.url)),
  );
  const inputs = { map01: { directory: 'west' }, map02: { directory: 'east' } };
  await writeFile(join(root, 'input-index.json'), JSON.stringify({ inputs }));
  for (const [scene, { directory }] of Object.entries(inputs)) {
    const path = join(root, directory);
    await mkdir(path);
    const settings = {
      profile: sources[scene].profile,
      maxSlope: 45,
      stepUp: 0.4,
      stepDown: 0.6,
      cellSize: 0.15,
      cellHeight: 0.05,
      tileCells: 256,
    };
    const surfaces: Surface[] = [0, 5, 10].map((y) => ({
      id: String(y),
      vertices: [
        [1, y, 1],
        [1, y, 5],
        [5, y, 5],
        [5, y, 1],
      ],
    }));
    await writeScenePack(path, { scene, source, settings, selection: {} }, (append) =>
      append(
        {
          positions: surfaces.flatMap((s) => s.vertices.flat()),
          indices: [0, 4, 8].flatMap((i) => [i, i + 1, i + 2, i, i + 2, i + 3]),
          records: [{ id: 1, first: 0, count: 6, bounds: { min: [1, 0, 1], max: [5, 10, 5] } }],
          coverage: {},
          exclusions: [{ min: [1, 10, 1], max: [5, 13, 5], state: 'active' }],
        },
        [{ x: 0, z: 0, surfaces }],
      ),
    );
  }

  const workload = await buildNavigation(root);
  assert.deepEqual(await buildNavigation(root), workload);
  const scenarios = workload.suite.scenarios;
  assert.deepEqual(
    scenarios.map((s) => s.setup.scene),
    ['map01', 'map02'],
  );
  for (const scenario of scenarios) {
    const sampled = scenario.cases.filter((c) => workload.strata[c.id].sample === 'open-world');
    assert.equal(sampled.length, 2);
    const [a, b] = sampled;
    assert.deepEqual(a.query.starts[0].position, b.query.goal);
    assert.deepEqual(b.query.starts[0].position, a.query.goal);
    assert.deepEqual(
      sampled.map((c) => c.query.goal[1]).sort((x, y) => x - y),
      [0.005, 5.005],
    );
    assert.deepEqual(sampled.map((c) => workload.strata[c.id].direction).sort(), ['down', 'up']);
  }
  const fixed = scenarios[1].cases.filter((c) => workload.strata[c.id].sample === 'long-range');
  assert.deepEqual(
    fixed,
    longRange.map(({ id, query }) => ({ id, query })),
  );

  // Only one map has independently checked evidence for the descending direction.
  const up = scenarios[0].cases.find((c) => c.query.goal[1] === 5.005)!;
  const down = scenarios[0].cases.find((c) => c.query.goal[1] === 0.005)!;
  const groups = await groupNavigation(workload, {
    candidates: new Map(
      [up, down].map(({ id }) => [id, [{ source: 'manual', reference: 'drop', plan: 'drop' }]]),
    ),
    verify: ({ scene }, q) =>
      scene === 'map01' && q.goal[1] < q.starts[0].position[1]
        ? { status: 'valid', cost: 1 }
        : { status: 'rejected' },
  });
  assert.deepEqual(groups.knownReachable, [down.id]);
  assert.equal(groups.openWorld.length, 4);
  assert.ok(groups.openWorld.includes(up.id));
  assert.ok(groups.openWorld.includes(down.id));
  assert.equal(groups.assessments[fixed[0].id].status, 'unknown');
});
