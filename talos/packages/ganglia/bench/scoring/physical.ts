import { dirname } from 'node:path';

import { z } from 'zod';

import { adapter as v1 } from '#@/bench/adapters/ganglia-v1-ts/index.ts';
import { routeQuerySchema } from '#@/bench/query-schema.ts';
import { createScenario } from '#@/bench/scenario.ts';
import { scoreScenario } from '#@/bench/scoring/run.ts';
import { readWorld } from '#@/bench/scoring/world.ts';
import { prepareWorkerSolver } from '#@/bench/workers.ts';
import { readWorkload, sceneSuite } from '#@/bench/workload.ts';
import { prepareMotion, type Rules } from '#@/src/model/native.ts';
import { gangliaV2Defaults } from '#@/src/solver/ganglia-v2.ts';

export async function scorePhysical(options: {
  file: string;
  workload: string;
  adapter: 'ganglia-v1-ts' | 'ganglia-v2';
  rules?: Rules;
  reference?: unknown;
  epsilon?: number;
  signal?: AbortSignal;
}) {
  const { file, workload, adapter } = options;
  const { scene, digest, physical } = await readWorld(file);
  const { cases, suiteId } = await readWorkload(workload);
  const requests = z
    .array(z.object({ id: z.string().min(1), query: routeQuerySchema }))
    .min(1)
    .parse(cases);
  if (new Set(requests.map((item) => item.id)).size !== requests.length)
    throw new Error('Duplicate scoring request');
  const [spec] = sceneSuite(scene, requests, []).scenarios;
  const motion = prepareMotion(physical, options.rules);
  const worker = await prepareWorkerSolver({
    count: 1,
    config: {
      ...(adapter === 'ganglia-v2' ? gangliaV2Defaults : v1.defaults),
      rules: motion.binding.rules,
    },
    entry: new URL('./worker.ts', import.meta.url),
    deferKernel: true,
    dataRoot: file,
    scene,
    extractor: '',
  });
  if (
    worker.metadata.hashes.physical !== digest ||
    (worker.metadata.native && worker.metadata.native.sha256 !== motion.binding.implementation)
  ) {
    await worker.solver.close();
    throw new Error('Worker and verifier inputs differ');
  }
  return scoreScenario(createScenario(spec.id, worker, spec.cases, []), motion, {
    suiteId,
    dataRoot: dirname(file),
    epsilon: options.epsilon,
    reference: options.reference,
    signal: options.signal,
    indexBytes: 0,
  });
}
