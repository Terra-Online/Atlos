import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Route, Vec3 } from '#@/src/index.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import type { Plan } from '#@/src/model/plan.ts';
import {
  createGroundPlanner,
  createPhysicalPreparation,
  physicalWork,
} from '#@/src/solver/host.ts';
import { prepareRouteSolver, gangliaV1Defaults, type RouteQuery } from '#@/src/solver/index.ts';
import type {
  Corridor,
  SceneResources,
  PhysicalSnapshot,
  WindowSolveOptions,
} from '#@/src/solver/resources.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const policy = { ...gangliaV1Defaults, maxCandidates: 0, maxShortcutCandidates: 0 };
const query: RouteQuery = {
  starts: [{ id: 'player', state: 'available', cost: 2, position: [-3, 0, 0] }],
  goal: [3, 0, 0],
};

async function sceneSolver(
  snapshot?: PhysicalSnapshot | 'corridor',
  split = snapshot === 'corridor',
  firstProposal?: Route,
  observe?: (options?: WindowSolveOptions) => void,
) {
  const { ground, locomotion } = physical;
  const planner = createGroundPlanner(ground.surfaces, { ...ground.options, locomotion });
  const resources: SceneResources<null, { status: 'ready'; corridor: Corridor; route?: Route }> = {
    query: async (_scene, _source, _start, _goal, { corridor }) => ({ status: 'ready', corridor }),
    key: () => 'floor',
    ground: async () => ground,
    async solve(job, request, _start, _work, options) {
      observe?.(options);
      const route = firstProposal ?? planner.plan([request.arrival], request.target);
      firstProposal = undefined;
      if (route.status === 'complete') route.cost = 0;
      return { ...job, route };
    },
    route: (job) => ({
      route: job.route,
      supportBoxes: [
        {
          device: 'unused',
          family: 'conveyor',
          role: 'use',
          min: [0, 0, 0],
          max: [1, 1, 1],
        },
      ],
    }),
    wait: async () => {},
    ...(snapshot && {
      physical: async ({ corridor: { tiles, bounds } }: { corridor: Corridor }) =>
        snapshot === 'corridor'
          ? {
              input: physical,
              coverage: { tiles, bounds, tileSpan: 2 },
              revision: JSON.stringify(tiles),
            }
          : snapshot,
    }),
  };
  const config = split ? { ...policy, tileSpan: 2, gridSpan: 2, maxTiles: 6, margin: 0.5 } : policy;
  return prepareRouteSolver(config, {
    kind: 'scene',
    scene: { scene: 'square', source: null, walls: [], navigation: ground },
    resources,
    locomotion,
    motion: prepareMotion,
  });
}

test('a v1 scene with no physical snapshot cannot publish a complete plan', async () => {
  const solver = await sceneSolver();
  try {
    const events: Route[] = [];
    const result = await solver.solve(query, {
      onEvent(event) {
        if (event.type === 'candidate') events.push(event.result.route);
      },
    });
    assert.equal(result.route.status, 'no-verified-route');
    assert.equal(result.reason, 'missing-physical-snapshot');
    assert.deepEqual(events, []);
  } finally {
    await solver.close();
  }
});

const sparse: PhysicalSnapshot = {
  revision: 'sparse',
  input: physical,
  coverage: {
    bounds: { min: [-4, -2], max: [4, 2] },
    tileSpan: 2,
    tiles: [-2, 0, 1].flatMap((x) => [-1, 0].map((z) => ({ x, z }))),
  },
};

test('a projected whole-window walk can be delivered before a later search is cancelled', async () => {
  const solver = await sceneSolver({ revision: 'floor', input: physical, coverage: 'complete' });
  const controller = new AbortController();
  const trip = structuredClone(query);
  trip.starts[0].position[1] = 0.15;
  try {
    const result = await solver.solve(trip, {
      signal: controller.signal,
      onEvent(event) {
        if (event.type === 'candidate') {
          assert.equal(event.optimizing, true);
          controller.abort();
        }
      },
    });
    assert.equal(result.partial, false, result.reason);
    assert.equal(result.route.status, 'complete');
    assert.ok(result.plan);
    const [proof] = prepareMotion(physical).execute([{ query: trip, plan: result.plan }]);
    assert.equal(proof.status, 'valid');
    assert.equal(result.route.cost, proof.cost);
    assert.deepEqual(result.route.points[0], [-3, 0.005, 0]);
  } finally {
    await solver.close();
  }
});

test('the forward window can still improve a verified projected approach', async () => {
  const trip = structuredClone(query);
  trip.starts[0].position[1] = 0.15;
  const points: Vec3[] = [
    [-3, 0, 0],
    [0, 0, 1],
    [3, 0, 0],
  ];
  const solver = await sceneSolver(
    { revision: 'floor', input: physical, coverage: 'complete' },
    false,
    {
      status: 'complete',
      start: 'player',
      arrivalCost: 2,
      cost: 4,
      length: 2 * Math.sqrt(10),
      points,
      segments: [{ mode: 'walk', points, times: [0, 1, 2] }],
    },
  );
  try {
    const delivered: number[] = [];
    const result = await solver.solve(trip, {
      onEvent(event) {
        if (
          event.type === 'candidate' &&
          event.result.plan &&
          event.result.route.status === 'complete'
        )
          delivered.push(event.result.route.cost);
      },
    });
    assert.equal(result.route.status, 'complete');
    assert.equal(delivered.length, 2);
    assert.ok(delivered[1] < delivered[0]);
    assert.equal(result.route.cost, delivered[1]);
  } finally {
    await solver.close();
  }
});

test('only a whole-window plan verified against the original trip survives cancellation during refinement', async () => {
  const snapshot: PhysicalSnapshot = { revision: 'floor', input: physical, coverage: 'complete' };
  const trip = structuredClone(query);
  trip.starts.push({ ...trip.starts[0], id: 'other', cost: 20 });
  const plan: Plan = {
    start: 'player',
    actions: [{ mode: 'walk', from: [-3, 0.005, 0], to: [3, 0, 0], sprint: false, dash: false }],
  };
  const delivered: Plan[] = [];
  const controller = new AbortController();
  const solver = await sceneSolver(snapshot, false, undefined, (options) => {
    options?.onPlan?.({ ...plan, start: 'other' }, snapshot);
    options?.onPlan?.({ ...plan, actions: [] }, snapshot);
    options?.onPlan?.(plan, sparse);
    assert.deepEqual(delivered, []);
    options?.onPlan?.(plan, snapshot);
    controller.abort();
    controller.signal.throwIfAborted();
  });
  try {
    const result = await solver.solve(trip, {
      signal: controller.signal,
      onEvent(event) {
        if (event.type !== 'candidate') return;
        assert.ok(event.optimizing);
        assert.equal(event.result.partial, false);
        assert.ok(event.result.plan);
        delivered.push(structuredClone(event.result.plan));
        // The caller owns its event. Editing it must not corrupt the verified
        // controls and price retained for a concurrent cancellation.
        event.result.plan.actions.length = 0;
        if (event.result.route.status === 'complete') event.result.route.cost = 0;
      },
    });
    assert.deepEqual(delivered, [plan]);
    assert.deepEqual(result.plan, plan);
    assert.equal(result.route.status, 'complete');
    assert.equal(result.route.arrivalCost, 2);
    const [proof] = prepareMotion(physical).execute([{ query: trip, plan }]);
    assert.equal(proof.status, 'valid');
    assert.equal(result.route.cost, proof.cost);
  } finally {
    await solver.close();
  }
});

test('a target approach and intermediate windows cannot publish a local plan as a complete trip', async () => {
  const snapshot: PhysicalSnapshot = { revision: 'floor', input: physical, coverage: 'complete' };
  const trip = structuredClone(query);
  // An authored ID can coincide with a synthetic approach ID.
  trip.starts[0].id = 'target-approach';
  const solver = await sceneSolver(snapshot, true, undefined, (options) => {
    assert.equal(options?.onPlan, undefined);
  });
  try {
    const result = await solver.solve(trip);
    assert.equal(result.route.status, 'complete', result.reason);
    assert.ok(result.plan);
    assert.equal(result.route.arrivalCost, trip.starts[0].cost);
  } finally {
    await solver.close();
  }
});

test('scene replay cannot use coarse ground across an unloaded tile', async () => {
  const solver = await sceneSolver(sparse);
  try {
    const result = await solver.solve(query);
    assert.equal(result.route.status, 'no-verified-route');
    assert.equal(result.reason, 'missing/unloaded');
  } finally {
    await solver.close();
  }
});

test('scene replay submits only the executed prefix when the first window already reaches the interaction', async () => {
  const solver = await sceneSolver(
    { revision: 'floor', input: physical, coverage: 'complete' },
    true,
  );
  const target = { ...query, interaction: { radius: 2.5 } };
  try {
    const result = await solver.solve(target);
    assert.equal(result.partial, false, result.reason);
    assert.equal(result.route.status, 'complete');
    assert.ok(result.plan);
    assert.ok(Math.abs(result.route.points.at(-1)![0] - 0.5) < 1e-4);
    const [execution] = prepareMotion(physical).execute([{ query: target, plan: result.plan }]);
    assert.equal(execution.status, 'valid');
    assert.equal(execution.cost, result.route.cost);
  } finally {
    await solver.close();
  }
});

test('a missing tile in the prefix retains the target approach without scoring it', async () => {
  const solver = await sceneSolver(sparse, true);
  try {
    const result = await solver.solve(query);
    assert.equal(result.partial, true);
    assert.equal(result.plan, undefined);
    assert.equal(result.diagnostics.motionFailure?.status, 'missing');
  } finally {
    await solver.close();
  }
});

test('a native preparation failure still propagates after a target preview', async () => {
  const input = structuredClone(physical);
  input.ground.build = { bounds: { min: [-5, -5], max: [5, 5] }, cellSize: 0.125, tileCells: 64 };
  const solver = await sceneSolver({ ...sparse, input }, true);
  try {
    await assert.rejects(solver.solve(query), /Inconsistent physical tile span/);
  } finally {
    await solver.close();
  }
});

test('v1 replays the full window union and replaces the proposed cost and samples before publication', async () => {
  // The walk spans eight tiles, while each search window is limited to six.
  const solver = await sceneSolver('corridor');
  try {
    const published: number[] = [];
    const result = await solver.solve(query, {
      onEvent(event) {
        if (
          event.type === 'candidate' &&
          !event.result.partial &&
          event.result.route.status === 'complete'
        )
          published.push(event.result.route.cost);
      },
    });
    assert.equal(result.route.status, 'complete');
    assert.equal(result.partial, false);
    assert.equal(result.route.arrivalCost, 2);
    assert.deepEqual(result.route.points[0], [-3, 0.005, 0]);
    assert.deepEqual(result.route.points.at(-1), [3, 0.005, 0]);
    assert.ok(result.plan);
    assert.deepEqual(published, [result.route.cost]);
    const [outcome] = prepareMotion(physical).execute([{ query, plan: result.plan }]);
    assert.equal(outcome.status, 'valid');
    assert.equal(result.route.cost, outcome.cost);
    assert.deepEqual(result.route.segments, outcome.segments);
    assert.deepEqual(result.supportBoxes, []);
  } finally {
    await solver.close();
  }
});

test('a rejected navigation chord can supply a short jump across a trench absent from navigation', async () => {
  const input = structuredClone(physical);
  input.collision = {
    positions: [-5, -0.6, 0.6, 5].flatMap((x) => [x, 0, -5, x, 0, 5]),
    indices: [0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7],
  };
  const trip = structuredClone(query);
  trip.starts[0].position = [-1.5, 0, 0];
  trip.goal = [1.5, 0, 0];
  const host = createPhysicalPreparation(prepareMotion);
  const options = { binding: 'trench', config: { ...policy, maxCandidates: 1 } };
  try {
    const walk = await host.solve(input, trip, { ...options, work: physicalWork(0) });
    assert.notEqual(walk.route.status, 'complete');
    const answer = await host.solve(input, trip, { ...options, work: physicalWork(2) });
    assert.equal(answer.route.status, 'complete', answer.reason);
    assert.ok(answer.plan);
    assert.ok(answer.plan.actions.some((action) => action.mode === 'jump'));
    const [proof] = prepareMotion(input).execute([{ query: trip, plan: answer.plan }]);
    assert.equal(proof.status, 'valid');
    assert.equal(proof.cost, answer.route.cost);
    const controller = new AbortController();
    const received: Plan[] = [];
    await assert.rejects(
      host.solve(input, trip, {
        ...options,
        config: { ...options.config, maxShortcutCandidates: 16 },
        work: physicalWork(2),
        signal: controller.signal,
        onPlan(plan) {
          received.push(plan);
          controller.abort();
        },
      }),
      { name: 'AbortError' },
    );
    assert.deepEqual(received, [answer.plan]);
  } finally {
    host.clear();
  }
});

test('the physical host can report a verified jump before refinement without changing its final plan', async () => {
  const input = structuredClone(physical);
  input.ground.surfaces = [
    [-5, -1],
    [1, 5],
  ].map(([a, b], i) => ({
    id: String(i),
    vertices: [
      [a, 0, -5],
      [b, 0, -5],
      [b, 0, 5],
      [a, 0, 5],
    ],
  }));
  input.collision = {
    positions: input.ground.surfaces.flatMap((s) => s.vertices.flat()),
    indices: [0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6],
  };
  const host = createPhysicalPreparation(prepareMotion);
  const options = {
    binding: 'gap',
    work: physicalWork(2),
    config: { ...gangliaV1Defaults, maxCandidates: 256, maxShortcutCandidates: 64 },
  };
  const trip = { ...query, waypoints: [[2, 0, 1] as Vec3] };
  try {
    const baseline = await host.solve(input, trip, options);
    assert.equal(baseline.route.status, 'complete', baseline.reason);
    assert.ok(baseline.plan);
    const early: Plan[] = [];
    const optimized = await host.solve(input, trip, {
      ...options,
      onPlan(plan) {
        early.push(plan);
      },
    });
    assert.ok(early.length);
    const model = prepareMotion(input);
    for (const plan of early) {
      const [proof] = model.execute([{ query: trip, plan }]);
      assert.equal(proof.status, 'valid');
      assert.equal(proof.arrival.cost, trip.starts[0].cost);
      assert.ok(plan.actions.some((a) => a.mode === 'jump'));
      assert.ok(
        proof.cost > baseline.route.cost,
        'refinement must improve the first verified jump',
      );
    }
    assert.deepEqual(optimized.plan, baseline.plan);
    assert.deepEqual(optimized.route, baseline.route);
  } finally {
    host.clear();
  }
});

test('a window interrupted during graph preparation can be retried on the same host', async () => {
  const host = createPhysicalPreparation(prepareMotion);
  const options = { config: policy, work: physicalWork(0), binding: 'floor' };
  const controller = new AbortController();
  try {
    await assert.rejects(
      host.solve(physical, query, {
        ...options,
        signal: controller.signal,
        onProgress({ phase }) {
          if (phase === 'checkpoint') controller.abort();
        },
      }),
      { name: 'AbortError' },
    );
    const retry = await host.solve(physical, query, {
      ...options,
      onProgress({ phase }) {
        assert.notEqual(
          phase,
          'checkpoint',
          'hosts without cancellation only receive phase progress',
        );
      },
    });
    assert.equal(retry.route.status, 'complete', retry.reason);
    assert.ok(retry.plan);
  } finally {
    host.clear();
  }
});

test('the v1 window host invalidates native admission when the collision revision changes', async () => {
  const host = createPhysicalPreparation(prepareMotion);
  const options = { config: policy, work: physicalWork(0), binding: 'floor' };
  try {
    assert.equal((await host.solve(physical, query, options)).route.status, 'complete');
    const missing = {
      ...physical,
      collision: {
        positions: [0, 0, -5, 5, 0, -5, 5, 0, 5, 0, 0, 5],
        indices: physical.collision.indices,
      },
    };
    const result = await host.solve(missing, query, { ...options, binding: 'different-collision' });
    assert.notEqual(result.route.status, 'complete');
    assert.equal(result.reason, 'rejected/support');
    assert.deepEqual(result.diagnostics.motionFailure, {
      status: 'rejected',
      reason: 'support',
      index: 0,
    });
    host.clear();
    assert.equal((await host.solve(physical, query, options)).route.status, 'complete');
  } finally {
    host.clear();
  }
});

test('v1 admits each arrival against the prepared collision snapshot before searching', async () => {
  const input = structuredClone(physical);
  // The coarse navigation floor covers the full square. Only its right half
  // has a supporting collision face.
  input.collision.positions = [0, 0, -5, 5, 0, -5, 5, 0, 5, 0, 0, 5];
  const solver = await prepareRouteSolver(policy, {
    kind: 'physical',
    input,
    motion: prepareMotion,
  });
  try {
    const starts: RouteQuery['starts'] = [
      ...query.starts,
      { id: 'supported', state: 'available', cost: 20, position: [1, 0, 0] },
    ];
    const offered: string[] = [];
    const result = await solver.solve(
      { ...query, starts },
      {
        onEvent(event) {
          if (event.type === 'candidate' && event.result.route.status === 'complete')
            offered.push(event.result.route.start);
        },
      },
    );
    assert.equal(result.route.status, 'complete');
    assert.equal(result.route.start, 'supported');
    assert.ok(offered.length && offered.every((id) => id === 'supported'));
  } finally {
    await solver.close();
  }
});

function blockedFloor() {
  const input = structuredClone(physical);
  // The navigation mesh spans the wall. Only the collision snapshot includes it.
  input.collision = {
    positions: [...input.collision.positions, 0, 0, -0.6, 0, 2, -0.6, 0, 2, 0.6, 0, 0, 0.6],
    indices: [...input.collision.indices, 4, 5, 6, 4, 6, 7],
  };
  return input;
}

function blockedLaunch() {
  const input = blockedFloor();
  for (const vertex of input.ground.surfaces[0].vertices) vertex[1] = 0.01;
  const trip = structuredClone(query);
  trip.starts[0].position[1] = trip.goal[1] = 0.01;
  input.devices = {
    ropes: [],
    devices: [
      {
        id: 'pad',
        kind: 'launch',
        position: [-3, 0, 0],
        goal: { position: [-3, 0.005, 0], interaction: { radius: 0.5 } },
        seeds: [[-3, 0, 0]],
        unitScale: true,
        resolved: true,
        speed: 1,
        overhead: 0,
        duration: 0,
        fixedLaunch: true,
        aim: trip.goal,
        height: 3,
        aimClearance: 0,
        boostMultiplier: 1,
      },
    ],
  };
  return { input, trip };
}

test('a cheaper rejected walk cannot hide a valid launch over the obstruction', async () => {
  const { input, trip } = blockedLaunch();
  const host = createPhysicalPreparation(prepareMotion);
  try {
    const result = await host.solve(input, trip, {
      config: policy,
      binding: 'launch',
      work: physicalWork(1),
    });
    assert.equal(result.route.status, 'complete', result.reason);
    assert.ok(result.plan);
    assert.ok(result.plan.actions.some((a) => a.mode === 'launch'));
    const [proof] = prepareMotion(input).execute([{ query: trip, plan: result.plan }]);
    assert.equal(proof.status, 'valid');
    // A start on the physical floor settles 5 mm below the pad's proposed
    // entry. The launcher must fire from those feet without a vertical walk.
    trip.starts[0].position[1] = 0;
    const settled = await host.solve(input, trip, {
      config: policy,
      binding: 'launch',
      work: physicalWork(1),
    });
    assert.equal(settled.route.status, 'complete', settled.reason);
    assert.ok(settled.plan);
    assert.equal(settled.plan.actions[0].mode, 'launch');
    const [flight] = prepareMotion(input).execute([{ query: trip, plan: settled.plan }]);
    assert.equal(flight.status, 'valid');
    assert.deepEqual(flight.arrival.position, [-3, 0.005, 0]);
    assert.deepEqual(flight.segments[0].points[0], flight.arrival.position);
    const lower = structuredClone(input);
    for (const vertex of lower.ground.surfaces[0].vertices)
      vertex[1] = 0.005 + ((vertex[0] + 3) * 0.005) / 6;
    const joined = await host.solve(lower, trip, {
      config: policy,
      binding: 'lower-entry',
      work: physicalWork(1),
    });
    assert.equal(joined.route.status, 'complete', joined.reason);
    assert.equal(joined.plan?.actions[0].mode, 'launch');
    // A fixed launch can aim at a marker above the support. Its actual end
    // has to use the same contact as the model, including after settling.
    const raised = structuredClone(input);
    raised.devices!.devices[0].aim = [3, 0.4, 0];
    const collect = { ...trip, interaction: { radius: 0.25 } };
    const landing = await host.solve(raised, collect, {
      config: policy,
      binding: 'raised-aim',
      work: physicalWork(1),
    });
    assert.equal(landing.route.status, 'complete', landing.reason);
    assert.ok(landing.plan);
    assert.equal(landing.plan.actions[0].mode, 'launch');
    const [hit] = prepareMotion(raised).execute([{ query: collect, plan: landing.plan }]);
    assert.equal(hit.status, 'valid');
    assert.equal(hit.cost, landing.route.cost);
    assert.deepEqual(landing.plan.actions[0].to, [3, 0.005, 0]);
  } finally {
    host.clear();
  }
});

test('a verified jump over a blocked walk leaves a faster launcher in contention', async () => {
  const { input, trip } = blockedLaunch();
  trip.starts[0].position[1] = 0;
  input.movement.model.maxJumpHeight = 5;
  const host = createPhysicalPreparation(prepareMotion);
  try {
    const first: Plan[] = [];
    const better = await host.solve(input, trip, {
      config: { ...policy, maxCandidates: 1 },
      binding: 'higher-jump',
      work: physicalWork(2),
      onPlan: (plan) => first.push(plan),
    });
    assert.equal(first[0]?.actions[0].mode, 'jump');
    assert.equal(better.route.status, 'complete', better.reason);
    assert.equal(better.plan?.actions[0].mode, 'launch');
    const [jump] = prepareMotion(input).execute([{ query: trip, plan: first[0] }]);
    assert.equal(jump.status, 'valid');
    assert.ok(better.route.cost < jump.cost);
  } finally {
    host.clear();
  }
});

test('walking retries use the same navigation mesh around a collision missed by straightening', async () => {
  const input = blockedFloor();
  const grid = [-4, -1, 1, 4];
  input.ground.surfaces = grid.slice(1).flatMap((x, i) =>
    grid.slice(1).map((z, j) => ({
      id: `${i}/${j}`,
      vertices: [
        [grid[i], 0, grid[j]],
        [x, 0, grid[j]],
        [x, 0, z],
        [grid[i], 0, z],
      ] as Vec3[],
    })),
  );
  const host = createPhysicalPreparation(prepareMotion);
  try {
    const result = await host.solve(input, query, {
      config: policy,
      binding: 'wall',
      work: physicalWork(0),
    });
    assert.equal(result.route.status, 'complete', result.reason);
    assert.ok(result.plan);
    assert.ok(result.route.points.some((p) => Math.abs(p[2]) > 0.9));
    const [proof] = prepareMotion(input).execute([{ query, plan: result.plan }]);
    assert.equal(proof.status, 'valid');
    assert.equal(result.route.cost, proof.cost);
  } finally {
    host.clear();
  }
});

test('a navigation walk is projected to capsule feet before checking its explicit seams', async () => {
  const input = structuredClone(physical);
  for (const vertex of input.ground.surfaces[0].vertices) vertex[1] = 0.08;
  const solver = await prepareRouteSolver(policy, {
    kind: 'physical',
    input,
    motion: prepareMotion,
  });
  try {
    const result = await solver.solve(query);
    assert.equal(result.route.status, 'complete', result.reason);
    assert.deepEqual(result.plan?.actions[0].from, [-3, 0.005, 0]);
    assert.deepEqual(result.route.points.at(-1), [3, 0.005, 0]);
  } finally {
    await solver.close();
  }
});

test('an off-mesh arrival uses model feet when proposing a walk on the supporting triangle', async () => {
  const input = structuredClone(physical);
  input.ground.surfaces = [];
  input.ground.build = { bounds: { min: [-5, -5], max: [5, 5] }, cellSize: 0.125, tileCells: 64 };
  input.ground.tiles = [-1, 0].flatMap((x) => [-1, 0].map((z) => ({ x, z })));
  const solver = await prepareRouteSolver(policy, {
    kind: 'physical',
    input,
    motion: prepareMotion,
  });
  try {
    const result = await solver.solve({ ...query, goal: [-2, 0, 0] });
    assert.equal(result.route.status, 'complete', result.reason);
    assert.deepEqual(result.route.points[0], [-3, 0.005, 0]);
    assert.deepEqual(result.route.points.at(-1), [-2, 0.005, 0]);
  } finally {
    await solver.close();
  }
});

test('an already grounded start in an airborne-enabled goal needs no navigation polygon', async () => {
  const input = structuredClone(physical);
  input.ground.surfaces = [];
  const solver = await prepareRouteSolver(policy, {
    kind: 'physical',
    input,
    motion: prepareMotion,
  });
  try {
    const result = await solver.solve({
      ...query,
      goal: [-3, 0.005, 0],
      interaction: { radius: 0.1, airborne: true },
    });
    assert.equal(result.route.status, 'complete', result.reason);
    assert.deepEqual(result.plan?.actions, []);
    assert.equal(result.route.cost, 2);
    assert.deepEqual(result.route.points, [[-3, 0.005, 0]]);
  } finally {
    await solver.close();
  }
});

test('physical close drains an accepted batch and rejects new submissions', async () => {
  const solver = await prepareRouteSolver(policy, {
    kind: 'physical',
    input: physical,
    motion: prepareMotion,
  });
  const batch = solver.solveBatch([query, query]);
  const closed = solver.close();
  await assert.rejects(solver.solve(query), /closed/);
  const results = await batch;
  await closed;
  assert.ok(results.every((r) => r.route.status === 'complete' && r.plan));
});
