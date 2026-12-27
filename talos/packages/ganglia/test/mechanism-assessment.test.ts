import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assessMechanism } from '#@/bench/mechanisms/assessment.ts';
import { readDiagnosticSuite, readSuite, type Case } from '#@/bench/mechanisms/suite.ts';
import type { RouteResult } from '#@/src/solver/contract.ts';

const bypass: Case = {
  id: 'walk-around',
  scene: 'map01',
  group: 'launch',
  query: {
    starts: [{ id: 'player', position: [0, 0, 0], state: 'available', cost: 0 }],
    goal: [3, 0, 0],
  },
  assertions: ['exercise:launch', 'no-unsupported-landing', 'resolve-authored-launch-aim'],
  setup: { requiredDevice: 'launcher' },
  tags: [],
  evidence: [],
};
const walk: RouteResult = {
  route: {
    status: 'complete',
    start: 'player',
    points: [
      [0, 0, 0],
      [3, 0, 0],
    ],
    arrivalCost: 0,
    length: 3,
    cost: 0.1,
    segments: [
      {
        mode: 'walk',
        points: [
          [0, 0, 0],
          [3, 0, 0],
        ],
        times: [0, 1],
      },
    ],
  },
  connections: [],
  diagnostics: { truncated: false },
};

test('a verified bypass keeps both costs, missed device and undecided constraints visible', () => {
  const row = assessMechanism(bypass, walk, {
    population: 'suite',
    execution: { status: 'valid', cost: 1 },
    constraints: { 'no-unsupported-landing': 'met' },
  });
  assert.equal(row.search, 'success');
  assert.equal(row.matchesExpectation, true);
  assert.equal(row.cost, 0.1);
  assert.deepEqual(row.execution, { status: 'valid', cost: 1 });
  assert.deepEqual(row.exercise, [{ assertion: 'exercise:launch', status: 'not-exercised' }]);
  assert.deepEqual(row.constraints, [
    { assertion: 'no-unsupported-landing', status: 'met' },
    { assertion: 'resolve-authored-launch-aim', status: 'unassessed' },
  ]);
});

test('a target-side fragment has no whole-route cost or mechanism credit', () => {
  const fragment = assessMechanism(
    bypass,
    { ...walk, partial: true },
    {
      population: 'suite',
      execution: { status: 'valid', cost: 1 },
    },
  );
  assert.equal(fragment.search, 'no-route');
  assert.equal(fragment.partial, true);
  assert.equal(fragment.cost, undefined);
  assert.equal(fragment.execution.status, 'unassessed');
  assert.equal(fragment.exercise[0].status, 'unassessed');
  assert.deepEqual(fragment.unassessed, { exercise: 1, constraints: 2 });
});

const manifest = (name: string) =>
  fileURLToPath(new URL(`../bench/scenes/mechanisms/${name}.json`, import.meta.url));
const unavailable: RouteResult = {
  route: { status: 'no-verified-route' },
  connections: [],
  diagnostics: { truncated: false },
};
const control = { population: 'negative-control' } as const;

test('a locked origin is a constraint rejection, while missing input cannot pass the control', async () => {
  const { cases } = await readDiagnosticSuite(manifest('negative-controls'));
  const locked = cases.find((c) => c.query.starts.every((s) => s.state === 'locked'))!;
  const rejected = assessMechanism(
    locked,
    { ...unavailable, reason: 'no-available-arrival' },
    control,
  );
  assert.equal(rejected.matchesExpectation, true);
  assert.equal(rejected.constraints[0].status, 'met');
  assert.equal(rejected.execution.status, 'unassessed');
  const failed = assessMechanism(
    locked,
    { ...unavailable, reason: 'input-unavailable:pack' },
    control,
  );
  assert.equal(failed.matchesExpectation, false);
  assert.equal(failed.constraints[0].status, 'unassessed');
  assert.equal(failed.execution.status, 'missing-input');
  const invalid = assessMechanism(locked, walk, control);
  assert.equal(invalid.search, 'success');
  assert.equal(invalid.constraints[0].status, 'violated');
});

test('capped out-of-window controls and expanded requests with the same ID stay distinct', async () => {
  const controls = await readDiagnosticSuite(manifest('negative-controls'));
  const suite = await readSuite(manifest('suite'));
  const capped = controls.cases.find((c) =>
    c.assertions.includes('uncovered-target-cannot-be-complete'),
  )!;
  const expanded = suite.cases.find((c) => c.id === capped.id)!;
  const gap = assessMechanism(
    capped,
    {
      ...unavailable,
      reason: 'input-unavailable:requested physical coverage is absent',
      diagnostics: { truncated: false, mechanism: { missingCoverage: true } },
    },
    control,
  );
  assert.equal(gap.comparison, 'historical-window');
  assert.equal(gap.search, 'error');
  assert.equal(gap.matchesExpectation, false);
  assert.equal(gap.execution.status, 'missing-input');
  assert.equal(
    gap.constraints.find((c) => c.assertion === 'report-coverage-gap-separately-from-blocked')
      ?.status,
    'met',
  );
  assert.equal(assessMechanism(capped, walk, control).constraints[0].status, 'violated');
  const current = assessMechanism(expanded, unavailable, { population: 'suite' });
  assert.equal(current.comparison, 'suite');
  assert.equal(current.matchesExpectation, true);
  assert.equal(current.unassessed.constraints, 3);
});

test('worker contact evidence survives release of the geometry used to check placements', () => {
  const assertion = 'exercise:box-placement';
  const placement = { ...bypass, assertions: [assertion], setup: { requiredSupport: 'box' } };
  const observation = { assertion, status: 'exercised' } as const;
  assert.equal(walk.route.status, 'complete');
  const route: RouteResult = {
    ...walk,
    route: { ...walk.route, placements: [{ device: 'box', position: [0, 0, 0] }] },
  };
  const result = {
    ...route,
    diagnostics: { truncated: false, mechanism: { exercise: [observation] } },
  };
  const row = assessMechanism(placement, result, { population: 'suite' });
  assert.deepEqual(row.exercise, [observation]);
  assert.equal(row.execution.status, 'unassessed');
  const noGeometry = assessMechanism(placement, route, { population: 'suite' });
  assert.equal(noGeometry.exercise[0].status, 'unassessed');
});

test('choosing a locked start fails the resource assertion despite raw completion', async () => {
  const suite = await readSuite(manifest('suite'));
  const item = suite.cases.find((c) => c.assertions.includes('choose-only-available-arrival'))!;
  const locked = item.query.starts.find((s) => s.state === 'locked')!;
  assert.equal(walk.route.status, 'complete');
  const row = assessMechanism(
    item,
    { ...walk, route: { ...walk.route, start: locked.id } },
    { population: 'suite' },
  );
  assert.equal(row.search, 'success');
  assert.equal(
    row.constraints.find((o) => o.assertion === 'choose-only-available-arrival')?.status,
    'violated',
  );
  assert.equal(row.execution.status, 'rejected');
});

test('a missing route leaves an independently checked source diagnostic decidable', async () => {
  const suite = await readSuite(manifest('suite'));
  const diagnostic = 'report-unsupported-source-reason';
  const item = suite.cases.find((c) => c.assertions.includes(diagnostic))!;
  for (const status of ['met', 'violated'] as const) {
    const row = assessMechanism(
      item,
      {
        ...unavailable,
        reason: status === 'met' ? 'unresolved-moving-support' : undefined,
      },
      { population: 'suite', constraints: { [diagnostic]: status } },
    );
    assert.equal(row.search, 'no-route');
    assert.equal(row.constraints.find((o) => o.assertion === diagnostic)?.status, status);
    assert.equal(row.unassessed.constraints, 1);
  }
});
