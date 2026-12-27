import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion, type Plan, type Rules } from '#@/src/model/native.ts';
import { encode, nativeInput, nativeLibrary } from '#@/src/native.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

interface Report {
  plans: Plan[];
  attached: number;
  rejectedStarts: number;
  missingStarts: number;
  unattachedStarts: number;
  limited: boolean;
  ordinaryPath: boolean | null;
  gaps: unknown[];
  truncated: boolean;
}

const start = (position: Vec3, id = 'player') => ({
  id,
  position,
  cost: 0,
  state: 'available' as const,
});

function createNetwork(input: PhysicalInput, rules: Rules = 'v1-reference') {
  const { library } = nativeLibrary();
  return new library.NativeNetwork(
    encode({
      rules,
      locomotion: input.locomotion,
      devices: input.devices?.devices ?? [],
    }),
  );
}

async function search(
  input: PhysicalInput,
  query: RouteQuery,
  ports: Vec3[],
  {
    count = 4,
    online = false,
    rules = 'v1-reference',
  }: { count?: number; online?: boolean; rules?: Rules } = {},
) {
  const { library } = nativeLibrary();
  const network = createNetwork(input, rules);
  const compiled = await new library.DistrictBuilder().compile(
    ...nativeInput(input, {
      core: { min: [-50, -50], max: [50, 50] },
      arrivals: [...query.starts, ...ports.map((p, i) => start(p, 'port' + i))],
      marks: online ? [] : [{ position: query.goal, interaction: query.interaction }],
    }),
  );
  network.install('local', compiled.data);
  const model = prepareMotion(input, rules);
  const report = JSON.parse(
    await network.search(
      ['local'],
      encode({ query, limit: 4000, count, probe: 8 }),
      online ? model.native : undefined,
    ),
  ) as Report;
  const outcomes = model.execute(report.plans.map((plan) => ({ query, plan })));
  const valid = report.plans.filter((_, i) => outcomes[i].status === 'valid');
  return { report, plan: valid[0], valid };
}

function course(floors: [number, number, number][], energy: number): PhysicalInput {
  const surfaces = floors.map(([a, b, y], i) => ({
    id: String(i),
    vertices: [
      [a, y, -0.1],
      [a, y, 0.1],
      [b, y, 0.1],
      [b, y, -0.1],
    ] as Vec3[],
  }));
  const triangles = surfaces.flatMap(({ vertices: [a, b, c, d] }) => [a, b, c, a, c, d]);
  return {
    ...physical,
    ground: { ...physical.ground, surfaces },
    collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
    movement: {
      ...physical.movement,
      model: { ...physical.movement.model, maxHorizontalSpeed: 6.5, startHorizontalSpeed: 9 },
    },
    locomotion: {
      ...physical.locomotion,
      stamina: {
        capacity: 8,
        initial: energy,
        activationCost: 1,
        sprintDrain: 0,
        recoveryRate: 0,
        recoveryDelay: 0,
        reserve: 0,
        recoveryDuringSprint: false,
        recoveryDuringNonWalk: false,
      },
    },
  };
}
function device(id: string, position: Vec3, kind = 'accelerate') {
  return {
    id,
    kind,
    position,
    goal: { position, interaction: { radius: 0.2 } },
    seeds: [],
    unitScale: true,
    resolved: true,
    speed: 2,
    overhead: 0,
    duration: 2.5,
    fixedLaunch: false,
    aim: null,
    height: NaN,
    aimClearance: NaN,
    boostMultiplier: 2,
  };
}

// All landing pairs fit an unboosted sprint. A short pickup expires in flight.
function boostedGap(energy: number, duration: number) {
  const input = course(
    [
      [-0.2, 0, 0],
      [9, 9.2, 0],
    ],
    energy,
  );
  input.devices = { devices: [{ ...device('approach', [-0.1, 0, 0]), duration }], ropes: [] };
  const query = {
    starts: [start([-0.15, 0, 0])],
    goal: [9.15, 0.005, 0] as Vec3,
    interaction: { radius: 0.2 },
  };
  return search(input, query, [
    [0, 0, 0],
    [9, 0, 0],
  ]);
}
for (const duration of [2.5, 0.9])
  test(`regional search retains a boosted run at zero stamina with a ${duration}s pickup`, async () => {
    const { plan } = await boostedGap(0, duration);
    assert.ok(
      plan?.actions.some((a) => a.mode === 'jump' && a.takeoff === 'run' && a.boost === 'approach'),
    );
  });

test('a pickup halfway up a bent rope climb can power the following gap', async () => {
  const input = course(
    [
      [8, 12, 0],
      [-2, 0, 20],
      [-14, -12, 20],
    ],
    0,
  );
  const bottom: Vec3 = [9, 0.005, 0],
    top: Vec3 = [0, 20.005, 0];
  input.devices = {
    devices: [
      device('bottom', bottom, 'rope'),
      device('top', top, 'rope'),
      { ...device('midway', [9, 10.005, 0]), duration: 15 },
    ],
    ropes: [{ bottom: 'bottom', top: 'top' }],
  };
  const query = {
    starts: [start(bottom)],
    goal: [-13, 20.005, 0] as Vec3,
    interaction: { radius: 0.2 },
  };
  const { plan } = await search(input, query, [top, [-2, 20, 0], [-12, 20, 0]]);
  assert.ok(plan?.actions.some((a) => a.mode === 'rope'));
  assert.ok(plan.actions.some((a) => a.mode === 'jump' && a.boost === 'midway'));
});

test('two carriers at the same seam retain their own pose and source identity', async () => {
  const point = (x: number): Vec3 => [x, 1, 0];
  const carrier = (id: string, speed: number, centers: number[]) => ({
    id,
    family: 'platform' as const,
    level: 'test',
    model: 'platform',
    assumption: 'phase-free-swept-support' as const,
    poses: centers.map((x) => ({ min: [x - 1, 0, -1] as Vec3, max: [x + 1, 1, 1] as Vec3 })),
    surfaces: centers.map((x, i) => ({
      id: id + i,
      vertices: [
        [x - 1, 1, -1],
        [x - 1, 1, 1],
        [x + 1, 1, 1],
        [x + 1, 1, -1],
      ] as Vec3[],
    })),
    surfacePoses: centers.map((_, i) => [{ fromPose: i, toPose: i, body: 0 }]),
    transfers: centers.slice(1).map((x, i) => ({
      from: point(centers[i]),
      to: point(x),
      fromPose: i,
      toPose: i + 1,
      speed,
      body: 0,
    })),
  });
  const decoy = carrier('fast', 4, [-8, 0]),
    through = carrier('through', 2, [-8, 0, 8]);
  function moving(...movingSupports: (typeof through)[]): PhysicalInput {
    return {
      ...physical,
      ground: { ...physical.ground, surfaces: [] },
      collision: { positions: [], indices: [] },
      movement: { ...physical.movement, model: { ...physical.movement.model, maxJumpHeight: 0 } },
      devices: { devices: [], ropes: [], movingSupports },
    };
  }
  const input = moving(decoy, through);
  const query = { starts: [start(point(-8))], goal: point(8), interaction: { radius: 0.2 } };
  const { library } = nativeLibrary();
  const network = createNetwork(input);
  for (const west of [true, false]) {
    const part = {
      ...through,
      transfers: through.transfers.map((t, i) => ({
        ...t,
        speed: (i === 0) === west ? t.speed : 0,
      })),
    };
    const district = west ? moving(decoy, part) : moving(part);
    const { data } = await new library.DistrictBuilder().compile(
      ...nativeInput(district, {
        core: { min: [west ? -20 : 0, -10], max: [west ? 0 : 20, 10] },
        arrivals: west ? query.starts : [],
        marks: west ? [] : [{ position: query.goal, interaction: query.interaction }],
      }),
    );
    network.install(west ? 'west' : 'east', data);
  }
  const report = JSON.parse(
    await network.search(['west', 'east'], encode({ query, count: 1, limit: 500 })),
  ) as Report;
  assert.equal(report.plans.length, 1);
  const plan = report.plans[0];
  const [proof] = prepareMotion(input).execute([{ query, plan }]);
  assert.equal(proof.status, 'valid', JSON.stringify(plan));
  assert.deepEqual(
    plan.actions.flatMap((a) => (a.mode === 'ride' ? [a.connection] : [])),
    ['moving-ride/through/0', 'moving-ride/through/1'],
  );
});

for (const online of [false, true])
  test(
    'a sprint-only airborne terminal allows a run-up away and back (online ' + online + ')',
    async () => {
      const input = course([[-10, 0, 0]], 8);
      const query = {
        starts: [start([0, 0, 0])],
        goal: [7, 1.2, 0] as Vec3,
        interaction: { radius: 0.2, airborne: true },
      };
      const { plan, report } = await search(input, query, [[-2, 0, 0]], { count: 1, online });
      assert.ok(plan?.actions.some((a) => a.mode === 'walk' && a.to[0] < 0));
      const jump = plan.actions.at(-1);
      assert.ok(jump?.mode === 'jump' && jump.takeoff === 'sprint');
      assert.equal(report.limited, true);
      assert.equal(report.truncated, false);
    },
  );

test('a sprint-only terminal cannot serve as ordinary reachability evidence', async () => {
  const input = course([[-10, 0, 0]], 0);
  const query = {
    starts: [start([0, 0, 0])],
    goal: [7, 1.2, 0] as Vec3,
    interaction: { radius: 0.2, airborne: true },
  };
  const { plan, report } = await search(input, query, [[-2, 0, 0]]);
  assert.equal(plan, undefined);
  assert.equal(report.ordinaryPath, false);
});

test('lack of stamina on a nominal sprint edge still allows ordinary gap discovery', async () => {
  const input = course(
    [
      [-10, 0, 0],
      [9, 10, 0],
    ],
    0,
  );
  const query = {
    starts: [start([-5, 0, 0])],
    goal: [9.5, 0.005, 0] as Vec3,
    interaction: { radius: 0.2 },
  };
  const { plan, report } = await search(input, query, [
    [0, 0, 0],
    [9, 0, 0],
  ]);
  assert.equal(plan, undefined);
  assert.equal(report.ordinaryPath, false);
  assert.ok(report.gaps.length);
});

test('a later arrival can save its stamina for a sprint-only jump', async () => {
  const input = course(
    [
      [-20, 0, 0],
      [9, 10, 0],
    ],
    2,
  );
  input.locomotion.stamina = { ...input.locomotion.stamina!, sprintDrain: 2 };
  const query = {
    starts: [start([-18, 0, 0])],
    goal: [9.5, 0.005, 0] as Vec3,
    interaction: { radius: 0.2 },
  };
  const { plan } = await search(input, query, [
    [-2, 0, 0],
    [0, 0, 0],
    [9, 0, 0],
  ]);
  assert.ok(plan?.actions.some((a) => a.mode === 'walk' && !a.sprint));
  assert.ok(plan.actions.some((a) => a.mode === 'jump' && a.takeoff === 'sprint'));
});

test('nearly coincident ports cannot consume the budget on tiny stamina recovery loops', async () => {
  const input = course(
    [
      [-12, 0, 0],
      [9, 10, 0],
    ],
    0,
  );
  input.locomotion.stamina = { ...input.locomotion.stamina!, recoveryRate: 1 };
  const query = {
    starts: [start([-0.25, 0, 0])],
    goal: [9.5, 0.005, 0] as Vec3,
    interaction: { radius: 0.2 },
  };
  const { plan } = await search(input, query, [
    [-0.2499, 0, 0],
    [-0.2498, 0, 0],
    [-0.2497, 0, 0],
    [-6, 0, 0],
    [0, 0, 0],
    [9, 0, 0],
  ]);
  assert.ok(plan?.actions.some((a) => a.mode === 'jump' && a.takeoff === 'sprint'));
});

test('regional start reports separate missing tiles, physical rejection and unlinked support', async () => {
  const local = course([[1, 10, 0]], 8);
  const access = course(
    [
      [1, 10, 0],
      [50, 55, 0],
    ],
    8,
  );
  access.ground.tiles = [
    { x: 0, z: 0 },
    { x: 0, z: -1 },
    { x: 1, z: 0 },
    { x: 1, z: -1 },
  ];
  access.ground.build = {
    tileCells: 256,
    cellSize: 0.15,
    cellHeight: 0.01,
    bounds: { min: [0, -38.4], max: [76.8, 38.4] },
  };
  const query = {
    starts: [
      start([2, 0, 0]),
      start([50, 0, 0], 'isolated'),
      start([7, 20, 0], 'floating'),
      start([150, 0, 0], 'outside'),
      { ...start([180, 0, 0], 'locked'), state: 'locked' },
    ],
    goal: [8, 0.005, 0],
    interaction: { radius: 0.2 },
  };
  const { library } = nativeLibrary();
  const network = createNetwork(local);
  const { data } = await new library.DistrictBuilder().compile(
    ...nativeInput(local, {
      core: { min: [0, 0], max: [38.4, 38.4] },
      arrivals: [query.starts[0]],
      marks: [{ position: query.goal, interaction: query.interaction }],
    }),
  );
  network.install('local', data);
  const report = JSON.parse(
    await network.search(
      ['local'],
      encode({ query, count: 4, limit: 1 }),
      prepareMotion(access).native,
    ),
  ) as Report;
  assert.deepEqual(
    [report.attached, report.missingStarts, report.rejectedStarts, report.unattachedStarts],
    [1, 1, 1, 1],
  );
  assert.equal(report.truncated, true);
});

test('equal landing clocks keep both a powered run and an ordinary sprint for replay', async () => {
  const { valid } = await boostedGap(8, 2.5);
  const powered = valid.find(({ actions }) => {
    const jump = actions.at(-1);
    return (
      actions.length > 1 &&
      actions[0].sprint &&
      jump?.mode === 'jump' &&
      jump.boost === 'approach' &&
      jump.takeoff === 'run'
    );
  });
  assert.ok(powered);
  const jump = powered.actions.at(-1);
  assert.ok(jump?.mode === 'jump');

  assert.ok(
    valid.some(({ actions }) => {
      const last = actions.at(-1);
      return (
        last?.mode === 'jump' &&
        !last.boost &&
        last.takeoff === 'sprint' &&
        isDeepStrictEqual(actions.slice(0, -1), powered.actions.slice(0, -1)) &&
        isDeepStrictEqual([last.from, last.to], [jump.from, jump.to])
      );
    }),
  );
});

test('a boost that expires just after launch can require sprint takeoff', async () => {
  const input = course(
    [
      [-0.3, 0, 0],
      [12, 12.2, 0],
    ],
    8,
  );
  const source = device('short', [-0.2, 0.005, 0]);
  const destination = device('landing', [12, 0.005, 0]);
  input.devices = {
    devices: [
      { ...source, duration: 0.12 },
      { ...destination, duration: 3 },
    ],
    ropes: [],
  };
  const query = {
    starts: [start(source.position)],
    goal: destination.position,
    interaction: { radius: 0.2 },
  };
  const { plan } = await search(input, query, [
    [0, 0, 0],
    [12, 0, 0],
  ]);
  assert.ok(
    plan?.actions.some((a) => a.mode === 'jump' && a.boost === 'short' && a.takeoff === 'sprint'),
  );
});

test('a sprint impulse can exceed the sustained air cap after an aligned approach', async () => {
  const input = course(
    [
      [-10, 0, 0],
      [10, 10.2, 0],
    ],
    8,
  );
  input.locomotion = { speed: 5, sprintSpeed: 6.5, sprintAcceleration: 10 };
  const query = {
    starts: [start([-8, 0, 0])],
    goal: [10, 0.005, 0] as Vec3,
    interaction: { radius: 0.2 },
  };
  const { plan } = await search(
    input,
    query,
    [
      [0, 0, 0],
      [10, 0, 0],
    ],
    { rules: 'approach-speed' },
  );
  assert.ok(plan?.actions.some((a) => a.mode === 'jump' && a.takeoff === 'sprint'));
});

test('direct access and indexed starts compete for the same proposal quota', async () => {
  const position: Vec3 = [0, 0.005, 0];
  const free = start(position),
    costly = { ...start(position, 'costly'), cost: 100 };
  const query = { starts: [costly, free], goal: position };
  const { library } = nativeLibrary();
  const network = createNetwork(physical);
  const { data } = await new library.DistrictBuilder().compile(
    ...nativeInput(physical, { core: { min: [-5, -5], max: [5, 5] }, arrivals: [free], marks: [] }),
  );
  network.install('local', data);
  const report = JSON.parse(
    await network.search(
      ['local'],
      encode({ query, count: 1, limit: 100 }),
      prepareMotion(physical).native,
    ),
  ) as Report;
  assert.deepEqual(
    report.plans.map((p) => p.start),
    [free.id],
  );
});
