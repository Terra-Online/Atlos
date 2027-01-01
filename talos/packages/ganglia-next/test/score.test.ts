import assert from 'node:assert/strict';
import test from 'node:test';

import { type Series, type TrialRow } from '#@/bench/experiment.ts';
import { digest } from '#@/bench/io.ts';
import { adjudicate, checked } from '#@/bench/judge.ts';
import { freeze, revalidate, stratify } from '#@/bench/reference.ts';
import { score, compare, failed } from '#@/bench/score.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { trial } from '#@/scripts/summary.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { Plan, Vec3 } from '#@/src/kernel/types.ts';
import { physical } from '#@/test/scene.ts';

const model = prepareMotion(physical);
const binding = {
  world: 'tiny',
  rules: 'standard' as const,
  kernel: 'paired',
  native: model.binding.implementation,
};
const env = {
  binding,
  key: (t: Task) => digest([binding, t.query, t.conditions]),
  judge: checked(async ({ query }, plan) => model.execute([{ query, plan }])[0]),
};
function task(id: string, x: number, cost = 0): Task {
  return {
    id,
    query: {
      starts: [{ id: 's', position: [0, 0.005, 0], state: 'available', cost }],
      goal: [x, 0.005, 0],
    },
    group: {},
  };
}
function walk(...xs: number[]): Plan {
  return {
    start: 's',
    actions: xs.map((x) => ({
      mode: 'walk',
      sprint: false,
      dash: false,
      to: [x, 0.005, 0] as Vec3,
    })),
  };
}
const a = task('a', 2),
  b = task('b', 0),
  c = task('c', 3);
const tasks = [a, b, c];

async function references() {
  return freeze(env, tasks, [
    { key: env.key(a), source: 'detour', plan: walk(-1, 2) },
    { key: env.key(a), source: 'short', plan: walk(2) },
    { key: env.key(a), source: 'fragment', plan: walk(0.1) },
    { key: env.key(a), source: 'repeated', plan: walk(2) },
    { key: env.key(task('a', 2, 1)), source: 'altered origin cost', plan: walk(2) },
    { key: env.key(b), source: 'zero', plan: walk() },
  ]);
}
test('freezing selects the cheapest reproducible controls with exact input bindings', async () => {
  const { library, rejected } = await references();
  assert.equal(library.entries[env.key(a)].cost, 0.4);
  assert.equal(library.entries[env.key(b)].cost, 0);
  assert.deepEqual(rejected, { 'rejected/goal': 1, duplicate: 1, unbound: 1 });
  await revalidate(env, tasks, library);
  await assert.rejects(
    revalidate({ ...env, binding: { ...binding, rules: 'approach-speed' } }, tasks, library),
    /incompatible/,
  );
  const entry = library.entries[env.key(a)];
  entry.cost = 0;
  await assert.rejects(revalidate(env, tasks, library), /incompatible/);
  const forged = { ...walk(2), cost: 0 };
  assert.equal((await env.judge(a, forged)).status, 'rejected');
  assert.equal((await env.judge(a, { ...walk(2), start: 'missing' })).status, 'rejected');
});
async function series(id: string) {
  const rows: TrialRow[] = [];
  for (const t of tasks) {
    const { record } = await adjudicate(
      t,
      {
        status: 'timeout',
        elapsedMs: 1010,
        tailMs: 10,
        deliveries:
          t === a
            ? [
                { ms: 40, plan: walk(0.1) },
                { ms: 100, plan: walk(-1, 2) },
                { ms: 500, plan: walk(2) },
                { ms: 990, plan: walk(-2, 2) },
              ]
            : t === b
              ? [{ ms: 1001, plan: walk() }]
              : [{ ms: 1000, plan: walk(3) }],
      },
      1000,
      env.judge,
    );
    rows.push({ ...record, id: t.id, key: env.key(t), group: t.group });
  }
  const order = digest(rows.map((t) => [t.id, t.key, t.group, t.mechanism, t.unavailable]));
  const report: Series = {
    rows,
    loads: [],
    wallMs: 3030,
    preparation: undefined,
    unsupported: { moving: 0, structures: 0 },
    revision: 'test',
    options: undefined,
    frozen: id,
    solver: 'fixture',
    settings: {
      order,
      kind: 'navigation',
      seed: 'test',
      budgetMs: 1000,
      cache: 'prepared',
      binding,
      protocol: 'test',
      catalog: 'test',
      scene: 'flat',
      memoryBytes: 1,
      warmup: null,
      workers: 1,
      host: {
        os: process.platform,
        release: 'test',
        arch: process.arch,
        cpu: 'test',
        cores: 1,
        memory: 1,
        node: process.version,
      },
    },
  };
  return report;
}
test('a timeout keeps on-time delivery and replay information in the terminal', async () => {
  const { rows } = await series('test');
  const accepted = trial(rows[0]);
  assert.match(accepted, /First valid\s+100 ms/);
  assert.match(accepted, /Best delivery\s+500 ms/);
  assert.match(accepted, /Game time\s+0\.400 s/);
  assert.match(accepted, /timeout/);
  assert.doesNotMatch(trial(rows[1]), /VALID|Game time/);
});

test('deadlines use all requests and a fixed reference denominator, including misses', async () => {
  const { library } = await references();
  const report = await series(library.id);
  const { curve, late } = score(report, library);
  assert.deepEqual(
    curve.map((t) => [t.ms, t.solved, t.covered, t.qualified]),
    [
      [100, 1, 2, 0],
      [500, 1, 2, 1],
      [1000, 2, 2, 1],
    ],
  );
  assert.equal(curve[2].completion, 2 / 3);
  assert.equal(curve[2].quality, 1 / 2);
  assert.equal(curve[2].unreferencedSolved, 1);
  assert.equal(curve[2].qualifiedMs?.median, 500);
  assert.equal(late, 1);
  assert.equal(score(report).curve[2].quality, null);
  const stronger = await freeze(env, tasks, [
    ...Object.values(library.entries),
    { source: 'new', key: env.key(c), plan: walk(3) },
  ]);
  assert.equal(score(report, stronger.library).curve[2].quality, 2 / 3);
  assert.equal(score(report, library).curve[2].quality, 1 / 2);
  const other = structuredClone(report);
  assert.equal(compare(report, other, library).common, 2);
  other.settings.protocol = 'changed strictness';
  assert.throws(() => compare(report, other, library), /Incompatible/);
  assert.throws(() => compare(report, report, stronger.library), /Incompatible/);
  assert.throws(() => score({ ...report, rows: report.rows.slice(0, -1) }), /Incomplete/);
});

test('an adjudication error invalidates a study even with a valid delivery', async () => {
  const { library } = await references();
  const report = await series(library.id);
  assert.equal(failed(score(report, library)), false);
  const first = report.rows[0];
  assert.ok('deliveries' in first && first.best);
  const clean = structuredClone(report);
  first.deliveries.push({ ms: 999, status: 'error', index: 0, reason: 'unstable-hit' });
  assert.equal(failed(score(report, library)), true);
  assert.throws(() => compare(report, clean, library), /failed experiments/);
  assert.throws(() => compare(clean, report, library), /failed experiments/);
});

test('a scarce reference budget alternates strata without repeating overlapping tasks', () => {
  const sample = stratify(
    [
      { name: 'local', tasks: [a, b] },
      { name: 'navigation', tasks: [c, a] },
    ],
    env.key,
    'one',
    3,
  );
  assert.equal(new Set(sample.map(env.key)).size, 3);
  assert.equal(sample[0].id.split('/')[0], 'local');
});
