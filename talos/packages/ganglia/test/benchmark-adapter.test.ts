import assert from 'node:assert/strict';
import { test } from 'node:test';

import { qualityGate } from '#@/bench/quality.ts';
import { runBenchmark } from '#@/bench/run.ts';
import { prepareWorkerSolver } from '#@/bench/workers.ts';
test('a custom adapter reports solver completion and modeled cost', async () => {
  const prepared = await prepareWorkerSolver({
    count: 1,
    config: { algorithm: 'independent', batchConcurrency: 1 },
    dataRoot: '',
    extractor: '',
    entry: new URL('./fixtures/independent-worker.ts', import.meta.url),
  });
  const report = await runBenchmark(
    prepared.solver,
    [
      {
        id: 'one',
        query: {
          starts: [{ id: 'start', position: [0, 0, 0], cost: 0, state: 'available' }],
          goal: [1, 0, 0],
        },
      },
    ],
    prepared.setBenchmarkPhase,
  );
  assert.equal(qualityGate(report.batch.results, undefined).passed, true);
  assert.equal(report.batch.results[0].status, 'success');
  assert.equal(report.batch.results[0].cost, 1);
});
