import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createKernel } from '#@/bench/kernel.ts';
import { classify } from '#@/bench/outcome.ts';
import { createScenario } from '#@/bench/scenario.ts';
import { prepareWorkerSolver, type WorkerResult } from '#@/bench/workers.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import type { V2Result } from '#@/src/solver/ganglia-v2-rust.ts';
import { gangliaV2Defaults } from '#@/src/solver/ganglia-v2.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

test('a v2 worker retains only an on-time incumbent at cutoff and remains reusable', async () => {
  const config = { ...gangliaV2Defaults, attemptsPerRound: 1_000_000 };
  const input = await prepareWorkerSolver({
    count: 1,
    config,
    dataRoot: '',
    extractor: '',
    timeoutMs: 250,
    entry: new URL('../fixtures/v2-worker.ts', import.meta.url),
  });
  const query: RouteQuery = {
    starts: [{ id: 'p', position: [-2, 0, 0], cost: 0, state: 'available' }],
    goal: [2, 0, 0],
  };
  try {
    const costs: number[] = [];
    const expired = (await input.solver.solve(query, {
      onEvent(event) {
        if (event.type === 'candidate' && event.result.route.status === 'complete')
          costs.push(event.result.route.cost);
      },
    })) as WorkerResult;
    assert.equal(classify(expired), 'timeout');
    assert.equal(expired.diagnostics.truncated, true);
    assert.equal(expired.route.status, 'complete');
    assert.equal(expired.route.cost, costs.at(-1));
    assert.ok(expired.plan);
    const [proof] = prepareMotion(physical).execute([{ query, plan: expired.plan }]);
    assert.equal(proof.status, 'valid');
    assert.equal(proof.cost, expired.route.cost);
    assert.ok(expired.diagnostics.delivery!.firstMs < 250);
    const next = await input.solver.solve({ ...query, starts: [] });
    assert.equal(classify(next), 'no-route');
    assert.equal(next.plan, undefined);
    assert.equal(input.recoveryCount, 0);
  } finally {
    await input.solver.close();
  }
});

test('v2 benchmark preserves build and per-round measurements across deferred worker preparation', async () => {
  const input = await prepareWorkerSolver({
    count: 1,
    config: gangliaV2Defaults,
    dataRoot: '',
    extractor: '',
    entry: new URL('../fixtures/v2-worker.ts', import.meta.url),
    deferKernel: true,
  });
  const query: RouteQuery = {
    starts: [{ id: 'player', position: [-2, 0, 0], cost: 0, state: 'available' }],
    goal: [2, 0, 0],
  };
  const kernel = createKernel(createScenario('flat', input, [{ id: 'walk', query }], []));
  try {
    await assert.rejects(input.solver.solve(query), /not initialized/);
    const trained = await kernel.train();
    const preparation = input.metadata.execution.preparation[0].diagnostics!;
    assert.ok(Number(preparation.backboneBuildMs) >= 0);
    assert.ok(Number(preparation.nodeCount) > 0);
    assert.equal(input.catalogs()[0], undefined);
    const result = (await trained.query(query)) as V2Result;
    assert.equal(result.route.status, 'complete');
    assert.equal(result.diagnostics.v2.backboneBuildMs, preparation.backboneBuildMs);
    assert.ok(result.diagnostics.v2.rounds.length >= 3);
    assert.ok(result.diagnostics.v2.rounds.every((round) => round.elapsedMs >= 0));
    assert.deepEqual(input.metadata.execution.preparation[0].diagnostics, preparation);
  } finally {
    await kernel.close();
  }
});
