import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Route } from '#@/src/index.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import {
  createGroundPlanner,
  createPhysicalPreparation,
  physicalWork,
} from '#@/src/solver/host.ts';
import { prepareRouteSolver, gangliaV1Defaults, type RouteQuery } from '#@/src/solver/index.ts';
import type { Corridor, SceneResources, PhysicalSnapshot } from '#@/src/solver/resources.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const policy = { ...gangliaV1Defaults, maxCandidates: 0, maxShortcutCandidates: 0 };
const query: RouteQuery = {
  starts: [{ id: 'player', state: 'available', cost: 2, position: [-3, 0, 0] }],
  goal: [3, 0, 0],
};

async function sceneSolver(
  snapshot?: PhysicalSnapshot | 'corridor',
  split = snapshot === 'corridor',
) {
  const { ground, locomotion } = physical;
  const planner = createGroundPlanner(ground.surfaces, { ...ground.options, locomotion });
  const resources: SceneResources<null, { status: 'ready'; corridor: Corridor; route?: Route }> = {
    query: async (_scene, _source, _start, _goal, { corridor }) => ({ status: 'ready', corridor }),
    key: () => 'floor',
    ground: async () => ground,
    async solve(job, request) {
      const route = planner.plan([request.arrival], request.target);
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
