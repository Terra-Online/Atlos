import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { renderBenchmarkReport } from '#@/bench/reporting/query.ts';
import { parseBenchmarkRun } from '#@/bench/reporting/run.ts';
import { createScenario } from '#@/bench/scenario.ts';
import { compareAtDeadline } from '#@/bench/scoring/comparison.ts';
import { scorePhysical } from '#@/bench/scoring/physical.ts';
import { prepareScoring } from '#@/bench/scoring/replay.ts';
import { scoreScenario } from '#@/bench/scoring/run.ts';
import { scoreAttempt, summarizeScores } from '#@/bench/scoring/score.ts';
import { prepareWorkerSolver } from '#@/bench/workers.ts';
import { prepareMotion, type Plan } from '#@/src/model/native.ts';
import { encode } from '#@/src/native.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';
import { gangliaV2Defaults } from '#@/src/solver/ganglia-v2.ts';
import { scenarios } from '#@/test/conformance/cases.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const budget = { cutoffMs: 60_000, epsilon: 0.1 };
const valid = (atMs: number, cost: number) => ({
  atMs,
  execution: { status: 'valid' as const, cost },
});
const query: RouteQuery = {
  starts: [{ id: 'player', position: [-2, 0.005, 0], cost: 0.25, state: 'available' }],
  goal: [2, 0.005, 0],
  interaction: { radius: 0.01 },
};
const cases = [{ id: 'walk', query }];
const world = { scene: 'flat', source: { build: 'sample' } };

test('equal verified totals can still have a lost solution, a gain and a cost regression', () => {
  const row = (id: string, cost?: number) => ({
    id,
    improvements: cost === undefined ? [] : [{ atMs: 200, cost }],
  });
  const paired = compareAtDeadline(
    [row('a', 5), row('b'), row('c', 2)],
    [row('a'), row('b', 5), row('c', 3)],
    1000,
  );
  assert.deepEqual(paired.lostSolutions, ['a']);
  assert.deepEqual(paired.gainedSolutions, ['b']);
  assert.equal(paired.pairs[0].id, 'c');
  assert.equal(paired.worstCostRatio, 1.5);
});
const motion = prepareMotion(physical);
const walk = (sprint: boolean): Plan => ({
  start: 'player',
  actions: [{ mode: 'walk', to: query.goal, sprint, dash: false }],
});
const candidate = (atMs: number, plan?: Plan) => ({
  atMs,
  result: {
    route: {
      status: 'complete',
      start: 'player',
      cost: 0,
      arrivalCost: 0,
      length: 0,
      points: [],
      segments: [],
    },
    connections: [],
    diagnostics: { truncated: false },
    plan,
  } satisfies RouteResult,
});

// Interaction begins 1 cm before the centre. A sprint ramps from 5 to
// 7 m/s in 0.2 s, covering 1.2 m before reaching its steady speed.
function walkingCost(cost: number | undefined, sprint: boolean) {
  const distance = 4 - query.interaction!.radius;
  const movement = sprint ? 0.2 + (distance - 1.2) / 7 : distance / 5;
  assert.ok(cost !== undefined && Math.abs(cost - (0.25 + movement)) < 1e-8);
}

test('frozen evidence replays steering and boost controls across the JSON boundary', async () => {
  const sample = scenarios.find((c) => c.id === 'early-boost-hit')!;
  const model = prepareMotion(sample.physical);
  const population = [{ id: sample.id, query: sample.query }];
  const session = await prepareScoring(world, population, model, budget);
  const plan = { start: sample.query.starts[0].id, actions: sample.actions };
  const attempt = { id: sample.id, search: 'success' as const, wallMs: 500 };
  const first = await session.evaluate(attempt, [candidate(10, plan)]);
  assert.equal(first.terminal?.status, 'valid');
  const frozen = session.nextReference();
  const repeat = await prepareScoring(world, population, model, budget, JSON.parse(encode(frozen)));
  const measured = await repeat.evaluate(attempt, [candidate(40, plan)]);
  assert.equal(measured.firstQualityMs, 40);
  const jump = frozen.entries[0].plan.actions.at(-1)!;
  assert.equal(jump.mode, 'jump');
  jump.boost = 'not-active';
  await assert.rejects(prepareScoring(world, population, model, budget, frozen), /evidence/);
});

test('real v1 and v2 workers deliver independently playable walks against one frozen reference', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scores-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, 'world.json');
  await writeFile(file, encode({ ...world, physical }));
  const workload = join(dir, 'cases.json');
  await writeFile(workload, encode(cases));
  const first = await scorePhysical({ file, workload, adapter: 'ganglia-v1-ts' });
  assert.equal(first.report.scores.rows[0].firstQualityMs, null);
  assert.equal(first.nextReference.entries.length, 1);
  const second = await scorePhysical({
    file,
    workload,
    adapter: 'ganglia-v2',
    reference: first.nextReference,
  });
  const { scores } = second.report;
  assert.equal(scores.summary.curve.at(-1)?.quality, 1);
  walkingCost(scores.rows[0].improvements[0].cost, true);
  assert.equal(scores.rows[0].firstQualityMs, scores.rows[0].firstValidMs);
  const [walkScore] = scores.rows;
  assert.ok(
    walkScore.firstValidMs !== null &&
      walkScore.wallMs !== null &&
      walkScore.firstValidMs <= walkScore.wallMs,
  );
  assert.ok(scores.resources.offline.cpuMs !== null);
  assert.equal(
    parseBenchmarkRun(second.report).scenarios[0].cases[0].attempts[0].status,
    'success',
  );
  const paired = await scorePhysical({
    file,
    workload,
    adapter: 'ganglia-v1-ts',
    reference: first.nextReference,
  });
  await assert.rejects(
    scorePhysical({
      file,
      workload,
      adapter: 'ganglia-v1-ts',
      rules: 'approach-speed',
      reference: first.nextReference,
    }),
    /Reference world or model binding mismatch/,
  );
  assert.match(renderBenchmarkReport(paired.report, second.report), /1\/1 → 1\/1/);
  assert.throws(() => renderBenchmarkReport(first.report, second.report), /incompatible/);
  const drift = structuredClone(paired.report);
  const bound = drift.benchmarkRun.scenarios[0].setup.world;
  assert.ok(bound && typeof bound === 'object' && !Array.isArray(bound));
  bound.model = prepareMotion(physical, 'approach-speed').binding;
  assert.throws(() => renderBenchmarkReport(paired.report, drift), /differs in setup/);
  const other = structuredClone(second.report);
  other.benchmarkRun.scenarios[0].cases[0].query!.goal[0] = 42;
  assert.throws(() => renderBenchmarkReport(paired.report, other), /differs in definition/);
});

test('reference costs are re-executed and improved plans only affect the next round', async () => {
  const session = await prepareScoring(world, cases, motion, budget);
  const attempt = { id: 'walk', search: 'success' as const, wallMs: 500 };
  const row = await session.evaluate(attempt, [candidate(15, walk(false))]);
  assert.equal(row.firstQualityMs, null);
  walkingCost(row.improvements[0].cost, false);
  const frozen = session.nextReference();
  const measured = await prepareScoring(
    world,
    cases,
    motion,
    budget,
    JSON.parse(JSON.stringify(frozen)),
  );
  // A frozen plan already replayed before dispatch is a reachability
  // witness even when no additional navigation candidates are supplied.
  const group = await measured.assess('walk', []);
  assert.equal(group.status, 'known-reachable');
  walkingCost(group.reference.cost, false);
  await assert.rejects(
    measured.assess('walk', [], () => 'blocked'),
    /contradicts/,
  );
  const better = await measured.evaluate(attempt, [candidate(30, walk(true))]);
  walkingCost(better.reference, false);
  assert.equal(better.firstQualityMs, 30);
  walkingCost(measured.nextReference().entries[0].cost, true);
  walkingCost(frozen.entries[0].cost, false);
  const changed = structuredClone(cases);
  changed[0].query.starts[0].cost = 1;
  await assert.rejects(prepareScoring(world, changed, motion, budget, frozen), /request/i);
  await assert.rejects(
    prepareScoring(world, cases, prepareMotion(physical, 'approach-speed'), budget, frozen),
    /binding/i,
  );
  frozen.entries[0].cost = 0;
  await assert.rejects(prepareScoring(world, cases, motion, budget, frozen), /evidence/i);
});

test('only delivered improvements count, including a valid incumbent before cooperative timeout', () => {
  const row = scoreAttempt(
    budget,
    { id: 'a', search: 'timeout', wallMs: 60_125, cancellationMs: 125, reference: 10 },
    [
      { atMs: 30, execution: { status: 'rejected' } },
      valid(101, 15),
      valid(500, 11),
      valid(3_000, 14),
      valid(59_999, 9),
      valid(60_001, 1),
    ],
  );
  assert.deepEqual(row.improvements, [
    { atMs: 101, cost: 15 },
    { atMs: 500, cost: 11 },
    { atMs: 59_999, cost: 9 },
  ]);
  assert.equal(row.firstValidMs, 101);
  assert.equal(row.firstQualityMs, 500);
  assert.equal(row.cancellationMs, 125);
  assert.equal(row.search, 'timeout');
  assert.equal(row.verdicts.rejected, 1);
  assert.equal(row.late, 1);
});

test('prefixes retain the fixed reference population, missing inputs and zero-cost cases', () => {
  const rows = [
    scoreAttempt(budget, { id: 'a', search: 'success', wallMs: 1100, reference: 0 }, [
      valid(10, 0.01),
      valid(1000, 0),
    ]),
    scoreAttempt(budget, { id: 'b', search: 'no-route', wallMs: 700, reference: 2 }, []),
    scoreAttempt(budget, { id: 'c', search: 'error', wallMs: 5, missingInput: true }, []),
    scoreAttempt(budget, { id: 'd', search: 'success', wallMs: 250 }, [valid(200, 1)]),
    scoreAttempt(
      budget,
      {
        id: 'e',
        search: 'success',
        wallMs: 900,
        reachability: { status: 'proven-unreachable', proof: 'closed world cut' },
      },
      [
        { atMs: 1, execution: { status: 'rejected' } },
        { atMs: 50, execution: { status: 'unsupported' } },
      ],
    ),
  ];
  const report = summarizeScores(budget, rows);
  assert.deepEqual(
    report.curve.map((p) => p.deadlineMs),
    [100, 500, 1000, 5000, 30000, 60000],
  );
  assert.equal(report.curve[0].completion, 1 / 5);
  assert.equal(report.curve[1].quality, 0);
  assert.equal(report.curve[2].quality, 1 / 2);
  assert.equal(report.curve[2].completion, 2 / 5);
  assert.equal(report.curve[2].reachableCompletion, 1 / 2);
  assert.equal(report.referenceCoverage, 2 / 5);
  assert.equal(report.curve[2].falseAcceptance, 0);
  assert.equal(report.invalid, 1);
  assert.equal(report.missingInput, 1);
  assert.equal(report.undecided, 1);
  assert.equal(report.firstValidMs.p95, 200);
  const short = { ...budget, cutoffMs: 350 };
  const trial = summarizeScores(short, [
    scoreAttempt(short, { id: 'x', search: 'timeout', wallMs: 390 }, [valid(352, 1)]),
  ]);
  assert.deepEqual(
    trial.curve.map((p) => p.deadlineMs),
    [100, 350],
  );
  assert.equal(trial.curve[1].quality, null);
  assert.equal(trial.curve[1].completion, 0);
});

test('unsupported, rejected, partial and late publications cannot supply reference evidence', async () => {
  const scorer = await prepareScoring(world, cases, motion, budget);
  const partial = candidate(8, walk(true));
  const row = await scorer.evaluate({ id: 'walk', search: 'timeout', wallMs: 60_100 }, [
    candidate(1),
    candidate(2, { ...walk(false), start: 'locked' }),
    { ...partial, result: { ...partial.result, partial: true } },
    candidate(9, {
      start: 'player',
      actions: [
        {
          mode: 'rope',
          to: query.goal,
          sprint: false,
          dash: false,
          connection: 'rope/lower/upper',
        },
      ],
    }),
    candidate(60_050, walk(true)),
  ]);
  assert.equal(row.verdicts.unsupported, 1);
  assert.equal(row.verdicts['missing-input'], 1);
  assert.equal(row.verdicts.rejected, 1);
  assert.equal(row.late, 1);
  assert.equal(row.firstValidMs, null);
  assert.deepEqual(scorer.nextReference().entries, []);
});

test('an independently verified bypass, missed mechanism and unresolved input keep separate outcomes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scoring-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, 'snapshot.json');
  await writeFile(file, encode({ ...world, physical }));
  const worker = await prepareWorkerSolver({
    count: 1,
    config: gangliaV2Defaults,
    entry: new URL('../bench/scoring/worker.ts', import.meta.url),
    scene: world.scene,
    dataRoot: file,
    extractor: '',
    deferKernel: true,
  });
  const item = {
    ...cases[0],
    scene: 'flat',
    group: 'launch',
    assertions: ['exercise:launch'],
    setup: { requiredDevice: 'launcher' },
    tags: [],
    evidence: [],
  };
  const scenario = createScenario('flat', worker, [item], []);
  const { report } = await scoreScenario(scenario, motion, {
    suiteId: 'test',
    dataRoot: dir,
    unavailable: [
      { item: { id: 'missing', query: { ...query, goal: [9, 0, 0] } }, reason: 'missing tile' },
    ],
    navigation: {
      candidates: new Map([
        ['walk', [{ source: 'analytic', reference: 'across-floor', plan: walk(true) }]],
      ]),
    },
  });
  const { rows, summary, mechanisms } = report.scores;
  assert.equal(summary.requested, 2);
  assert.equal(summary.missingInput, 1);
  assert.equal(summary.curve.at(-1)?.completion, 0.5);
  assert.equal(summary.curve.at(-1)?.reachableCompletion, 1);
  assert.equal(summary.curve.at(-1)?.quality, null);
  assert.equal(rows[1].search, 'not-run');
  assert.equal(mechanisms[0].execution.status, 'valid');
  assert.equal(mechanisms[0].exercise[0].status, 'not-exercised');
});

test('a worker timeout preserves an earlier published plan and cannot backfill a final reply', async () => {
  const worker = await prepareWorkerSolver({
    count: 1,
    config: gangliaV2Defaults,
    entry: new URL('./fixtures/scene-worker.ts', import.meta.url),
    dataRoot: 'timed-candidate',
    extractor: '',
    timeoutMs: 250,
  });
  const scenario = createScenario('flat', worker, cases, []);
  const { report, nextReference } = await scoreScenario(scenario, motion, {
    suiteId: 'test',
    dataRoot: '',
    navigation: {
      candidates: new Map([
        ['walk', [{ source: 'independent', reference: 'sprint', plan: walk(true) }]],
      ]),
    },
  });
  const [row] = report.scores.rows;
  assert.equal(row.search, 'timeout');
  assert.ok(row.cancellationMs !== undefined && row.cancellationMs >= 0);
  assert.equal(row.improvements.length, 1);
  walkingCost(row.improvements[0].cost, false);
  assert.equal(report.scores.summary.curve.at(-1)?.completion, 1);
  assert.equal(row.firstQualityMs, null);
  walkingCost(nextReference.entries[0].cost, true);
});

test('prepared workers reject verification against a different physical snapshot before dispatch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'binding-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, 'world.json');
  await writeFile(file, encode({ ...world, physical }));
  const worker = await prepareWorkerSolver({
    count: 1,
    config: gangliaV2Defaults,
    entry: new URL('../bench/scoring/worker.ts', import.meta.url),
    dataRoot: file,
    extractor: '',
    deferKernel: true,
  });
  const changed = prepareMotion({
    ...physical,
    locomotion: { ...physical.locomotion, sprintSpeed: 6 },
  });
  await assert.rejects(
    scoreScenario(createScenario('flat', worker, cases, []), changed, {
      suiteId: 'test',
      dataRoot: dir,
    }),
    /binding/,
  );
});

test('client cancellation preserves delivered candidates, marks the run interrupted and leaves the rest unattempted', async () => {
  const controller = new AbortController();
  const input = await prepareWorkerSolver({
    count: 1,
    config: gangliaV2Defaults,
    dataRoot: 'timed-candidate',
    extractor: '',
    entry: new URL('./fixtures/scene-worker.ts', import.meta.url),
    onEvent(_query, event) {
      if (event.type === 'candidate' && !event.result.partial) controller.abort();
    },
  });
  const scenario = createScenario('flat', input, [...cases, { id: 'second', query }], []);
  const { report } = await scoreScenario(scenario, motion, {
    suiteId: 'test',
    dataRoot: '',
    signal: controller.signal,
  });
  assert.equal(report.benchmarkRun.state.kind, 'interrupted');
  assert.equal(report.scores.rows[0].reason, 'aborted');
  walkingCost(report.scores.rows[0].improvements[0].cost, false);
  assert.equal(report.scores.rows[1].search, 'not-run');
  assert.equal(report.scores.summary.missingInput, 0);
  assert.throws(() => renderBenchmarkReport(report, report), /interrupted/);
});

test('an entirely unavailable selection keeps its denominator without dispatch', async () => {
  const input = await prepareWorkerSolver({
    count: 1,
    config: gangliaV2Defaults,
    dataRoot: 'timed-candidate',
    extractor: '',
    entry: new URL('./fixtures/scene-worker.ts', import.meta.url),
  });
  const { report } = await scoreScenario(createScenario('flat', input, [], []), motion, {
    suiteId: 'test',
    dataRoot: '',
    unavailable: [{ item: cases[0], reason: 'missing ground' }],
  });
  assert.equal(report.scores.summary.missingInput, 1);
  assert.equal(report.scores.summary.curve.at(-1)?.completion, 0);
  assert.equal(report.scores.resources.firstRequestMs, null);
  assert.deepEqual(parseBenchmarkRun(report).scenarios[0].cases[0].attempts, []);
});
