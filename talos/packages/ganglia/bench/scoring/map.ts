import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { adapter as v1 } from '#@/bench/adapters/ganglia-v1-ts/index.ts';
import { sourceSchema } from '#@/bench/gameplay/catalog.ts';
import { routeQuerySchema } from '#@/bench/query-schema.ts';
import { openMap, type MapFiles } from '#@/bench/regions/world.ts';
import { createScenario } from '#@/bench/scenario.ts';
import { scoreScenario, type ScoreOptions } from '#@/bench/scoring/run.ts';
import { prepareWorkerSolver } from '#@/bench/workers.ts';
import type { Rules } from '#@/src/model/plan.ts';
import { manifestName } from '#@/src/scene-pack.ts';
import { createExecution } from '#@/src/solver/regions/execution.ts';
import { regionalDefaults, type RegionalLimits } from '#@/src/solver/regions/solver.ts';

type Region = Awaited<ReturnType<typeof openMap>>;
export const strategy = z.enum([
  'direct',
  'expand',
  'repair',
  'placement',
  'shortcuts',
  'joins',
  'gaits',
  'improve',
]);

function limitsFor(name?: z.infer<typeof strategy>): RegionalLimits {
  if (!name) return {};
  const off = { shortcuts: 0, joins: 0, gaits: 0 };
  if (name === 'direct') return { ...off, detourRegions: 0, repairPatches: 0, layoutTrials: 0 };
  if (name === 'expand') return { ...off, repairPatches: 0, layoutTrials: 0 };
  if (name === 'repair') return { ...off, layoutTrials: 0 };
  if (name === 'placement') return off;
  // Freeze per-strategy budgets for comparisons even if the default changes.
  const trials = { shortcuts: 256, joins: 128, gaits: 8 };
  return name === 'improve' ? trials : { ...off, [name]: trials[name] };
}

const text = z.string().min(1);
const requests = z.array(z.object({ id: text, query: routeQuerySchema })).min(1);
const navigation = z.object({
  source: sourceSchema,
  suite: z.object({
    id: z.literal('navigation'),
    scenarios: z.array(
      z.object({ id: text, setup: z.object({ scene: text, manifest: text }), cases: requests }),
    ),
  }),
});

function population(document: unknown, map: Region) {
  const { scene, source } = map.packed.metadata;
  if (!Array.isArray(document)) {
    const { source: game, suite } = navigation.parse(document);
    const item = suite.scenarios.find((s) => s.id === scene);
    if (
      !item ||
      item.setup.scene !== scene ||
      !isDeepStrictEqual(source, game) ||
      item.setup.manifest !== map.world.inputs[manifestName]
    )
      throw new Error('Navigation source or coverage mismatch');
    return { suiteId: suite.id, cases: item.cases };
  }
  const goals = new Map(map.targets.map((t) => [t.id, t]));
  const anchors = new Map(map.world.anchors.map((a) => [a.id, a]));
  const cases = requests.parse(document);
  for (const { id, query } of cases) {
    const target = goals.get(id);
    if (
      !target ||
      !isDeepStrictEqual(target.goal, query.goal) ||
      !isDeepStrictEqual(target.interaction, query.interaction)
    )
      throw new Error('Unknown collection interaction: ' + id);
    const seen = new Set<string>();
    for (const a of query.starts) {
      const anchor = anchors.get(a.id);
      if (
        !anchor ||
        seen.has(a.id) ||
        !isDeepStrictEqual(anchor.position, a.position) ||
        !isDeepStrictEqual(anchor.groundRange, a.groundRange)
      )
        throw new Error('Unknown or duplicate arrival: ' + a.id);
      seen.add(a.id);
    }
  }
  return { suiteId: 'gameplay', cases };
}

export async function scoreMap(
  options: MapFiles & {
    workload: string;
    index?: string;
    adapter: 'ganglia-v1-ts' | 'ganglia-v2';
    strategy?: z.infer<typeof strategy>;
    rules?: Rules;
    ids?: readonly string[];
  } & Pick<ScoreOptions, 'epsilon' | 'reference' | 'onProgress' | 'signal'>,
) {
  const { dataRoot, extractor, catalog, memoryBudget, adapter, rules } = options;
  if (adapter === 'ganglia-v2' && !options.index) throw new Error('Provide --index for v2');
  if (adapter !== 'ganglia-v2' && options.strategy)
    throw new Error('Strategies require a regional index');
  const limits = adapter === 'ganglia-v2' ? limitsFor(options.strategy) : undefined;
  const map = await openMap(options, rules);
  const model = createExecution(map.world, rules, map.facts.devices?.followingSupports);
  try {
    const { suiteId, cases } = population(
      JSON.parse(await readFile(options.workload, 'utf8')),
      map,
    );
    const { scene } = map.packed.metadata;
    const ids = options.ids && new Set(options.ids);
    const measured = ids ? cases.filter((c) => ids.has(c.id)) : cases;
    if (
      !measured.length ||
      (ids && measured.length !== ids.size) ||
      new Set(measured.map((c) => c.id)).size !== measured.length
    )
      throw new Error('Unknown or duplicate scoring request');
    // The worker sees only the world and its preparation. Measurement order,
    // expected reachability and frozen witnesses stay in the client process.
    const worker = await prepareWorkerSolver({
      count: 1,
      config: {
        ...(adapter === 'ganglia-v2' ? regionalDefaults : v1.defaults),
        ...limits,
        rules: map.motionBinding.rules,
      },
      dataRoot,
      extractor,
      scene,
      deferKernel: true,
      map: {
        catalog,
        memoryBudget,
        limits,
        index: adapter === 'ganglia-v2' ? options.index : undefined,
      },
      entry: new URL('../regions/worker.ts', import.meta.url),
    });
    return await scoreScenario(
      createScenario(scene, worker, measured, []),
      { binding: map.motionBinding, execute: model.execute },
      {
        suiteId,
        dataRoot,
        epsilon: options.epsilon,
        reference: options.reference,
        navigation: suiteId === 'navigation' ? { candidates: new Map() } : undefined,
        signal: options.signal,
        onProgress: options.onProgress,
        indexBytes: 0,
      },
    );
  } finally {
    model.clear();
    await map.close();
  }
}
