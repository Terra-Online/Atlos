import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { build, experimentInputs, run, dispatched, type Experiment } from '#@/bench/experiment.ts';
import { digest, read, save } from '#@/bench/io.ts';
import { revalidate, freeze, type Candidate, type Library } from '#@/bench/reference.ts';
import { cacheStudy } from '#@/bench/research/cache.ts';
import { expand } from '#@/bench/research/connectivity.ts';
import { sampling } from '#@/bench/research/discovery.ts';
import { inspect } from '#@/bench/research/inspect.ts';
import { generateWitnesses } from '#@/bench/research/witness.ts';
import { score, compare } from '#@/bench/score.ts';
import { validate } from '#@/bench/tasks/suite.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { selection } from '#@/bench/tasks/workload.ts';
import { indexDirectory } from '#@/src/indexed/directory.ts';
import { openMap } from '#@/src/indexed/world.ts';

const string = { type: 'string' } as const;
const { values: v } = parseArgs({
  options: {
    help: { type: 'boolean', short: 'h' },
    scene: string,
    game: string,
    pack: string,
    extractor: string,
    travel: string,
    runs: string,
    rules: string,
    solver: string,
    workload: string,
    variant: string,
    sample: string,
    seed: string,
    'budget-ms': string,
    'memory-mib': string,
    index: string,
    reference: string,
    freeze: string,
    compare: string,
    evidence: string,
    output: string,
    inspect: string,
    plan: string,
    study: string,
    witnesses: string,
    limit: string,
    case: string,
    options: string,
    build: { type: 'boolean' },
    list: { type: 'boolean' },
  },
});
if (v.help) {
  console.log(`Run in the package directory after pnpm native. Choose --game or supply all three explicit file paths.
  --game BUILD        registered PC build, prepares a shared snapshot before timing
  --pack PATH         GANGLIA_PACK (root containing input-index.json and routing)
  --extractor PATH    GANGLIA_EXTRACTOR (noclip checkout)
  --travel PATH       GANGLIA_TRAVEL (travel-points.json)
  --runs PATH         GANGLIA_RUNS or .local/runs
  --scene NAME        map01 or map02 (default)
  --rules NAME        standard (default) or approach-speed
  --memory-mib N      map reader budget per process (default 2048)
  --solver NAME       local, indexed or a path to an adapter module
  --index PATH        prepared directory, defaults to RUNS/solver/scene (managed Indexed uses the index binding)
  --options JSON      scalar adapter settings
  --build             run only offline preparation (up to two hours)
  --list              generate a task inventory without starting a solver
  --workload NAME     collection (default), navigation, generated, unseen-region or unseen-state
  --sample NAME       development (default) or census
  --variant NAME      all (default), bases, partial, few, single or nearest-disabled
  --seed TEXT         unlock seed (default gameplay)
  --budget-ms N       per-query budget, default 1000
  --case ID           a single query, with no future queries in the solver process
  --limit N           first N cases
  --study NAME        witnesses, discovery, cache or expand (requires a bounded case)
  --witnesses FILE    use generated, unseen-region or unseen-state tasks from a study
  --inspect PATH      view one case (.html or .png), optionally with --plan FILE
  --plan FILE         candidate array from --evidence
  --reference FILE    revalidate frozen references before the run
  --freeze FILE       replay a candidate array and freeze the valid minima into --output
  --compare FILE      compare this experiment to an earlier compatible run
  --evidence FILE     write successful controls for independent inspection
  --output FILE       compact JSON, always written outside the index`);
  process.exit(0);
}
const positive = z.coerce.number().int().positive();
const scene = z.enum(['map01', 'map02']).parse(v.scene ?? 'map02');
const rules = z.enum(['standard', 'approach-speed']).parse(v.rules ?? 'standard');
const runs = resolve(v.runs ?? process.env.GANGLIA_RUNS ?? '.local/runs');
const solver = v.solver ?? 'local';
const name = ['indexed', 'local'].includes(solver) ? solver : 'external';
const kind = z
  .enum(['collection', 'navigation', 'generated', 'unseen-region', 'unseen-state'])
  .parse(v.workload ?? 'collection');
const settings: Experiment = {
  kind,
  seed: v.seed ?? 'gameplay',
  budgetMs: positive.parse(v['budget-ms'] ?? 1000),
};
if (kind === 'collection')
  settings.selection = selection.parse({
    group: v.sample === 'development' ? 'pilot' : v.sample,
    variant: v.variant,
    seed: v.seed,
  });
const env = await experimentInputs(
  { ...v, scene, memoryBytes: positive.parse(v['memory-mib'] ?? 2048) * 1024 ** 2 },
  rules,
);
try {
  const base = join(runs, name, scene);
  let index = resolve(
    v.index ?? join(base, env.preparation?.stages.find((s) => s.kind === 'physics')?.key ?? ''),
  );
  if (name === 'indexed' && env.preparation && v.index === undefined) {
    const world = await openMap(env.participant(solver, base).config);
    try {
      index = await indexDirectory(base, world, rules);
    } finally {
      await world.close();
    }
  }
  const output = v.output && resolve(v.output);
  if (
    [output, v.inspect && resolve(v.inspect), v.evidence && resolve(v.evidence)].some(
      (f) => f && (f === index || f.startsWith(index + '/')),
    )
  )
    throw new Error('Keep harness outputs outside the solver index');
  const emit = async (result: unknown, summary: unknown = result) => {
    if (output) await save(output, result);
    console.log(JSON.stringify(summary, null, 2));
  };
  const participant = env.participant(
    solver,
    index,
    v.options
      ? z
          .record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
          .parse(JSON.parse(v.options))
      : undefined,
  );
  const study = z.enum(['witnesses', 'discovery', 'cache', 'expand']).optional().parse(v.study);
  if (v.build)
    await emit({ ...(await build(participant, 2 * 60 * 60 * 1000)), preparation: env.preparation });
  else if (study === 'witnesses') {
    if (!output) throw new Error('Specify a witness file with --output');
    const result = await generateWitnesses(
      env,
      await env.tasks('navigation'),
      await env.tasks('collection', { group: 'census' }),
      v.seed ?? 'witnesses',
      positive.parse(v.limit ?? 8),
    );
    await emit(result, {
      groups: Object.fromEntries(
        Object.entries(result.groups).map(([k, list]) => [k, list.length]),
      ),
      excluded: result.excluded,
    });
  } else if (study === 'discovery')
    await emit(await sampling(env, await env.tasks('navigation'), v.seed ?? 'discovery'));
  else if (study === 'cache') {
    const [warmup, ...tasks] = await env.tasks('collection');
    await emit(
      await cacheStudy(
        env,
        participant,
        tasks.slice(0, positive.parse(v.limit ?? 4)),
        warmup,
        positive.parse(v['budget-ms'] ?? 1000),
        v.seed ?? 'cache',
      ),
    );
  } else {
    let tasks: Task[];
    if (kind === 'generated' || kind === 'unseen-region' || kind === 'unseen-state') {
      if (!v.witnesses) throw new Error('Choose a saved --witnesses file');
      const generated = await read<Awaited<ReturnType<typeof generateWitnesses>>>(v.witnesses);
      if (digest(generated.binding) !== digest(env.binding) || generated.catalog !== env.catalog)
        throw new Error('Incompatible witness data');
      settings.seed = generated.seed;
      tasks = validate(generated.groups[kind]);
    } else tasks = await env.tasks(kind, settings.selection);
    if (v.case) tasks = tasks.filter((t) => t.id === v.case);
    if (v.limit) tasks = tasks.slice(0, positive.parse(v.limit));
    if (!tasks.length) throw new Error('No matching cases on ' + scene);
    if (study === 'expand') {
      if (tasks.length !== 1) throw new Error('Select one --case');
      await emit(await expand(env, participant, tasks[0], settings.budgetMs));
    } else if (v.inspect) {
      if (tasks.length !== 1) throw new Error('Select one --case');
      const task = tasks[0],
        key = env.key(task);
      const candidate = v.plan
        ? (await read<Candidate[]>(v.plan)).find((c) => c.key === key)
        : undefined;
      if (v.plan && !candidate) throw new Error('No matching controls in this world');
      await emit(await inspect(env, task, [resolve(v.inspect)], { candidate }));
    } else if (v.freeze) {
      if (!output) throw new Error('Choose a frozen library path with --output');
      const { library, ...summary } = await freeze(env, tasks, await read<Candidate[]>(v.freeze));
      await emit(library, { ...summary, id: library.id });
    } else if (v.list) {
      const summary = {
        scene,
        kind,
        inputs: env.data.summary,
        preparation: env.preparation,
        count: tasks.length,
        unavailable: tasks
          .filter((t) => t.unavailable)
          .map(({ id, unavailable }) => ({ id, ...unavailable })),
      };
      await emit(
        {
          ...summary,
          tasks: tasks.map((t: Task) => ({
            id: t.id,
            key: env.key(t),
            group: t.group,
            mechanism: t.mechanism,
          })),
        },
        summary,
      );
    } else {
      const library = v.reference ? await read<Library>(v.reference) : undefined;
      if (library) await revalidate(env, tasks, library);
      const plans: Candidate[] = [];
      const report = await run(env, participant, settings, tasks, {
        frozen: library?.id,
        onPlan(task, plan) {
          if (v.evidence)
            plans.push({ source: solver, budgetMs: settings.budgetMs, key: env.key(task), plan });
        },
      });
      if (v.evidence) await save(v.evidence, plans);
      const { curve, controls } = score(report, library);
      const trials = report.rows.filter(dispatched);
      await emit(report, {
        scene,
        kind,
        requests: tasks.length,
        curve,
        controls,
        comparison: v.compare ? compare(await read(v.compare), report, library) : undefined,
        dispatched: trials.length,
        unavailable: report.rows.filter(
          (t) => t.status === 'unavailable' || t.status === 'input-unavailable',
        ).length,
        unsupported: trials.filter((t) => t.status === 'unsupported').length,
        valid: trials.filter((t) => t.best).length,
        errors: report.rows.filter((t) => t.status === 'error' || t.status === 'preparation-failed')
          .length,
        wallMs: report.wallMs,
      });
      if (report.rows.some((t) => t.status === 'preparation-failed' || t.status === 'error'))
        process.exitCode = 1;
    }
  }
} finally {
  await env.world.close();
}
