import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { gameplayCatalog } from '#@/bench/gameplay/catalog.ts';
import { generateGameplay } from '#@/bench/gameplay/generate.ts';
import { gameplayWorkload } from '#@/bench/gameplay/workload.ts';
import { readWorkload } from '#@/bench/workload.ts';
import { routeFrom, type Graph } from '#@/src/v1/route/routes.ts';

const scene = 'map01';
const source = { buildGuid: 'build', contentHash: 'content' };
const rules = { source: { ...source, path: 'coin.json' } };
const coin = {
  level: 'lower',
  id: '42',
  template: 'int_collection_coin_puzzle',
  baseTemplate: 'int_collection_coin',
  source: 'lower.json',
  templatePath: 'coin.json',
  rules,
  position: [0, 5, 0],
  navigationGoal: {
    model: 'normal-trigger-probe-v1',
    source: rules.source,
    position: [0, 4.6, 0],
    interaction: { radius: 2 },
  },
  navigationUnresolved: [],
};
const points = [
  { scene, level: 'upper', id: 'far', kind: 'teleport', position: [10, 4.6, 0] },
  { scene, level: 'lower', id: 'near', kind: 'teleport', position: [3, 4.6, 0] },
  { scene: 'map02', level: 'other', id: 'foreign', kind: 'teleport', position: [0, 4.6, 0] },
];
const travel = { source, points };
const interactions = { scene, source, points: [coin] };
const catalogFor = (points: unknown[]) =>
  gameplayCatalog(scene, source, { ...interactions, points }, travel);

test('a longer straight-line approach can win when the nearest teleport requires a detour', () => {
  const { catalog } = gameplayCatalog(scene, source, interactions, travel);
  const { cases } = gameplayWorkload(catalog, { group: 'census' });
  const { query } = cases[0];
  assert.deepEqual(query.goal, [0, 4.6, 0]);
  assert.deepEqual(query.interaction, { radius: 2, airborne: true });
  assert.deepEqual(
    query.starts.map((s) => s.id),
    ['near', 'far'],
  );

  const graph: Graph = {
    nodes: [...query.starts, { id: 'goal', position: query.goal }],
    edges: query.starts.map(({ id, position }) => ({
      from: id,
      to: 'goal',
      state: 'open',
      cost: id === 'near' ? 30 : 10,
      points: [position, query.goal],
    })),
  };
  const result = routeFrom(
    graph,
    query.starts.map((start) => ({ ...start, node: start.id })),
    'goal',
  );
  assert.equal(result.status, 'complete');
  assert.equal(result.start, 'far');
  assert.equal(result.cost, 10);
});

test('disabling the nearest teleport keeps every other scene teleport available on the same catalog', () => {
  const high = { ...points[0], id: 'above', position: [0, 20, 0] };
  const base = {
    ...points[0],
    id: 'base',
    kind: 'base',
    position: [1, 5, 0],
    requiresGroundProjection: true,
    groundRange: [-1, 8],
  };
  const { catalog } = gameplayCatalog(scene, source, interactions, {
    source,
    points: [...points, high, base],
  });
  const starts = (variant: 'nearest-disabled' | 'all' | 'bases') =>
    gameplayWorkload(catalog, { group: 'census', variant }).cases[0].query.starts;
  assert.deepEqual(
    starts('nearest-disabled').map(({ id, state }) => [id, state]),
    [
      ['near', 'locked'],
      ['far', 'available'],
      ['above', 'available'],
    ],
  );
  assert.deepEqual(
    starts('all').map((s) => s.state),
    ['available', 'available', 'available'],
  );
  assert.deepEqual(starts('bases')[0], {
    id: 'base',
    position: [1, 5, 0],
    cost: 0,
    state: 'available',
    groundRange: [-1, 8],
  });
});

test('mixed builds or mismatched rule bindings cannot produce requests', () => {
  const stale = { ...source, contentHash: 'other' };
  assert.throws(
    () => gameplayCatalog(scene, source, interactions, { ...travel, source: stale }),
    /source/i,
  );
  assert.throws(
    () => gameplayCatalog(scene, source, { ...interactions, scene: 'map02' }, travel),
    /scene/i,
  );
  const goal = { ...coin.navigationGoal, source: { ...rules.source, ...stale } };
  assert.throws(() => catalogFor([{ ...coin, navigationGoal: goal }]), /source/i);
  assert.throws(() => catalogFor([{ ...coin, templatePath: 'mismatch.json' }]), /source/i);
});

test('the same source ID on two floors keeps two distinct interaction volumes', () => {
  const interaction = { radius: 1.25, maxVertical: 0.6, facing: [1, 0, 0], halfAngle: 45 };
  const chest = {
    ...coin,
    level: 'upper',
    template: 'int_trchest_common',
    baseTemplate: 'int_trchest_common',
    position: [0, 20, 0],
    navigationGoal: { ...coin.navigationGoal, position: [0, 19.6, 0], interaction },
  };
  const { catalog, excluded } = catalogFor([
    coin,
    chest,
    coin,
    { ...coin, id: '5', baseTemplate: 'int_lifter_v2' },
    {
      ...coin,
      id: '6',
      navigationGoal: null,
      navigationUnresolved: ['tilted-direction-gate-unresolved'],
    },
  ]);
  const { cases } = gameplayWorkload(catalog, { group: 'census' });
  assert.deepEqual(cases.map((c) => c.id).sort(), ['map01/lower/42', 'map01/upper/42']);
  assert.deepEqual(cases.find((c) => c.id === 'map01/upper/42')?.query.interaction, interaction);
  assert.deepEqual(excluded, {
    duplicate: 1,
    'other-template': 1,
    'tilted-direction-gate-unresolved': 1,
  });
  assert.throws(() => catalogFor([coin, { ...coin, position: [0, 15, 0] }]), /conflict/i);
});

test('moving coins retain the authored trajectory and first knot, unresolved motion never becomes a static goal', () => {
  const motion = {
    source: { ...source, path: coin.source },
    model: 'source-coin-spline-v1',
    activation: 'loaded-entity-tick',
    placedPosition: coin.position,
    startPosition: [10, 5, 0],
    splineId: 1,
    closed: false,
    repeatFrom: null,
    nearbyWaitRadius: 6,
    camouflaged: false,
    timeLimited: false,
    countdownDuration: null,
    segments: [
      {
        curve: [
          [10, 5, 0],
          [11, 5, 0],
          [12, 5, 0],
          [13, 5, 0],
        ],
        speed: 2,
        waitSeconds: 0,
        requiresNearby: false,
        smoothSpeed: false,
      },
    ],
  };
  const build = (navigationMotion: unknown) =>
    catalogFor([
      { ...coin, navigationMotion },
      { ...coin, id: '43', navigationMotionUnresolved: 'missing spline' },
    ]);
  const { catalog, excluded } = build(motion);
  assert.equal(catalog.targets.length, 0);
  assert.deepEqual(
    catalog.moving.map((m) => m.motion),
    [motion],
  );
  assert.deepEqual(excluded, { 'unresolved-motion': 1 });
  assert.throws(() => build({ ...motion, startPosition: coin.position }), /motion/i);
  assert.throws(() => build({ ...motion, source: rules.source }), /source/i);
});

test('the fixed development sample stratifies in 3D and holdout excludes pilot and mechanism targets', () => {
  const targets = [10, 75, 125, 180].flatMap((height, band) =>
    Array.from({ length: 17 }, (_, i) => ({
      ...coin,
      id: `${band}-${i}`,
      position: [0, height + 0.4, 0],
      navigationGoal: { ...coin.navigationGoal, position: [0, height, 0] },
    })),
  );
  const { catalog } = catalogFor(targets);
  const pilot = gameplayWorkload(catalog, { group: 'pilot' }).cases;
  assert.equal(pilot.length, 64);
  assert.deepEqual(
    [10, 75, 125, 180].map((y) => pilot.filter((c) => c.query.goal[1] === y).length),
    [16, 16, 16, 16],
  );
  const sample = new Set(pilot.map((c) => c.id));
  const nonPilot = catalog.targets.filter((t) => !sample.has(t.id));
  const holdout = gameplayWorkload(catalog, { group: 'holdout' }, new Set([nonPilot[0].id]));
  assert.deepEqual(
    holdout.cases.map((c) => c.id).sort(),
    nonPilot
      .slice(1)
      .map((t) => t.id)
      .sort(),
  );
  assert.equal(holdout.summary.overlap.pilot, 0);
  assert.throws(() => gameplayWorkload(catalog, { group: 'holdout' }), /mechanism/i);
  const incomplete = catalogFor(targets.slice(1, -2)).catalog;
  assert.throws(() => gameplayWorkload(incomplete, { group: 'pilot' }), /band/i);
});

test('seeded unlocks describe the same player across goals without selecting by distance', () => {
  const anchors = Array.from({ length: 10 }, (_, i) => ({
    ...points[0],
    id: String(i),
    position: [i * 40, 0, 0],
  }));
  const farCoin = {
    ...coin,
    id: '99',
    position: [360, 0.4, 0],
    navigationGoal: { ...coin.navigationGoal, position: [360, 0, 0] },
  };
  const { catalog } = gameplayCatalog(
    scene,
    source,
    { ...interactions, points: [coin, farCoin] },
    { source, points: anchors },
  );
  const available = (variant: 'partial' | 'few' | 'single', seed: string) =>
    gameplayWorkload(catalog, { group: 'census', variant, seed }).cases.map(({ query }) =>
      query.starts
        .filter((s) => s.state === 'available')
        .map((s) => s.id)
        .sort(),
    );
  const [first, second] = available('partial', 'a');
  assert.equal(first.length, 5);
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, available('partial', 'b')[0]);
  assert.equal(available('few', 'a')[0].length, 3);
  assert.equal(available('single', 'a')[0].length, 1);
  const run = () =>
    gameplayWorkload(catalog, { group: 'census', variant: 'partial', seed: 'a' }).cases;
  const baseline = structuredClone(run());
  const request = run()[0].query;
  request.starts[0].position[1] += 10;
  request.goal[1] += 10;
  assert.deepEqual(run(), baseline);
});

test('the CLI and callable generator reproduce one source-bound workload accepted by the scene reader', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gameplay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const save = (file: string, data: unknown) => writeFile(join(root, file), JSON.stringify(data));
  await mkdir(join(root, 'routing'));
  await mkdir(join(root, 'pack'));
  await save('input-index.json', { inputs: { map01: { directory: 'pack' } } });
  await save('pack/physical.json', { scene, source });
  await save('routing/movement-settings-current.json', {
    source,
    sustainedSprint: { stamina: { initial: 8, capacity: 8 } },
  });
  await save('routing/map01-interaction-points.json', interactions);
  await save('travel.json', travel);
  const output = join(root, 'out'),
    travelPoints = join(root, 'travel.json');
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../bench/gameplay/cli.ts', import.meta.url)),
    '--scene',
    scene,
    '--data-root',
    root,
    '--travel-points',
    travelPoints,
    '--output',
    output,
    '--group',
    'census',
    '--variant',
    'single',
    '--seed',
    '42',
  ]);
  const workload = await readWorkload(join(output, 'online/map01.json'));
  const input = { scene, dataRoot: root, travelPoints };
  const rebuilt = await generateGameplay(input, { group: 'census', variant: 'single', seed: '42' });
  assert.deepEqual(workload.cases, rebuilt.cases);
  assert.equal(rebuilt.summary.initialStamina, 8);
  const offline = JSON.parse(await readFile(join(output, 'offline/map01.json'), 'utf8'));
  assert.deepEqual(offline, (await generateGameplay(input, { group: 'census' })).catalog);
  assert.equal(offline.anchors.length, 2);
  await save('pack/physical.json', { scene, source: { ...source, buildGuid: 'stale' } });
  await assert.rejects(generateGameplay(input, { group: 'census' }), /source/i);
});
