import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import {
  experimentInputs,
  pin,
  run,
  sameRun,
  type Experiment,
  type Series,
} from '#@/bench/experiment.ts';
import { digest, read, save } from '#@/bench/io.ts';
import {
  freeze,
  generate,
  revalidate,
  type Candidate,
  type Library,
  type Stratum,
} from '#@/bench/reference.ts';
import { cacheStudy } from '#@/bench/research/cache.ts';
import { sampling } from '#@/bench/research/discovery.ts';
import { generateWitnesses } from '#@/bench/research/witness.ts';
import { failed, score, compare } from '#@/bench/score.ts';
import type { Task } from '#@/bench/tasks/types.ts';

const quantity = z.int().positive();
const registration = z.strictObject({
  seed: z.string().min(1),
  rules: z.enum(['standard', 'approach-speed']),
  memoryMiB: quantity,
  witnesses: quantity,
  offline: z.strictObject({
    maxTasks: quantity,
    perTaskMs: quantity.max(60000),
    perSourceMs: quantity,
  }),
  generatedMs: quantity,
  solvers: z.record(
    z.string().regex(/^[a-z][a-z0-9-]*$/),
    z.strictObject({
      module: z.string(),
      directory: z.string(),
      options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    }),
  ),
});
const { values: v } = parseArgs({
  options: {
    game: { type: 'string' },
    config: { type: 'string' },
    scene: { type: 'string' },
    stage: { type: 'string' },
    solver: { type: 'string' },
    set: { type: 'string' },
    extra: { type: 'string' },
    help: { type: 'boolean' },
  },
});
if (v.help) {
  console.log(`pnpm study --config FILE --scene map01|map02 --stage prepare|freeze|measure|compare|research
 Set GANGLIA_RUNS and use --game BUILD or explicit GANGLIA_PACK, GANGLIA_TRAVEL and GANGLIA_EXTRACTOR.
 Put each solver's built indexes under directory/scene before prepare.
 prepare fixes the registration, creates fresh witnesses and records input counts.
 freeze uses all configured sources and optional --extra candidate evidence.
 measure supports --solver NAME and --set NAME. Completed sets are reported as skipped when resuming a study.
 compare pairs the first two solvers. research measures cache and discovery.
 Use a fresh runs directory for a new registration. See the input schema in bench/study.ts.`);
  process.exit(0);
}
const positiveText = z.string().min(1);
const config = registration.parse(await read(positiveText.parse(v.config)));
const scene = z.enum(['map01', 'map02']).parse(v.scene);
const stage = z.enum(['prepare', 'freeze', 'measure', 'compare', 'research']).parse(v.stage);
const path = (name: string) => resolve(positiveText.parse(process.env['GANGLIA_' + name]));
const dir = join(path('RUNS'), 'study', scene);
const env = await experimentInputs(
  { scene, game: v.game, memoryBytes: config.memoryMiB * 1024 ** 2 },
  config.rules,
);
const log = (item: unknown) => console.log(JSON.stringify(item));
try {
  const { seed } = config;
  const registryFile = join(dir, 'registration.json'),
    witnessFile = join(dir, 'witnesses.json'),
    pool = join(dir, 'library.json');
  const participants = Object.fromEntries(
    Object.entries(config.solvers).map(([name, s]) => [
      name,
      env.participant(s.module, join(s.directory, scene), s.options),
    ]),
  );
  if (!Object.keys(participants).length || (v.solver && !Object.hasOwn(participants, v.solver)))
    throw new Error('Missing solver');
  const indexes: Record<string, string> = {};
  for (const [name, participant] of Object.entries(participants)) {
    const solver = await pin(participant);
    participants[name] = solver;
    if (solver.config.indexId) indexes[name] = solver.config.indexId;
  }
  const registry = {
    config,
    indexes,
    protocol: env.protocol,
    binding: env.binding,
    catalog: env.catalog,
    revision: env.revision,
  };
  if (existsSync(registryFile)) {
    if (digest(await read(registryFile)) !== digest(registry))
      throw new Error('Different registration in this directory');
  } else if (stage === 'prepare') await save(registryFile, registry);
  else throw new Error('Prepare the study first');
  const census = await env.tasks('collection', { group: 'census', seed });
  const nav = await env.tasks('navigation', { seed });
  if (stage === 'prepare' && !existsSync(witnessFile)) {
    await save(witnessFile, await generateWitnesses(env, nav, census, seed, config.witnesses));
  }
  const witnesses = await read<Awaited<ReturnType<typeof generateWitnesses>>>(witnessFile);
  if (
    digest(witnesses.binding) !== digest(env.binding) ||
    witnesses.catalog !== env.catalog ||
    witnesses.seed !== seed
  )
    throw new Error('Invalid witness binding');
  const sets: { name: string; tasks: Task[]; settings: Experiment }[] = [];
  function add(
    name: string,
    kind: Experiment['kind'],
    tasks: Task[],
    budgetMs: number,
    selection?: Experiment['selection'],
  ) {
    if (tasks.length) sets.push({ name, tasks, settings: { kind, budgetMs, seed, selection } });
  }
  const development = census.filter((t) => t.group.pilot);
  add('census', 'collection', census, 1000, { group: 'census', variant: 'all', seed });
  for (const variant of ['bases', 'partial', 'few', 'single', 'nearest-disabled'] as const) {
    const selection = { variant, group: 'pilot' as const, seed };
    const trials = await env.tasks('collection', selection);
    if (trials.some((t, i) => t.id !== development[i]?.id) || trials.length !== development.length)
      throw new Error('Unlock groups differ');
    add(variant, 'collection', trials, 1000, selection);
  }
  add('development-long', 'collection', development, 60000, {
    variant: 'all',
    group: 'pilot',
    seed,
  });
  for (const ms of [1000, 60000]) add('navigation-' + ms, 'navigation', nav, ms);
  for (const kind of ['generated', 'unseen-region', 'unseen-state'] as const)
    add(kind, kind, witnesses.groups[kind], config.generatedMs);
  const tasks = sets.flatMap((s) => s.tasks);
  const manifest = {
    groups: sets.map((s) => ({
      name: s.name,
      settings: s.settings,
      count: s.tasks.length,
      identity: digest(s.tasks),
    })),
    inputs: env.data.summary,
    excluded: witnesses.excluded,
    unavailable: tasks.flatMap((t) => (t.unavailable ? [{ id: t.id, ...t.unavailable }] : [])),
  };
  const manifestPath = join(dir, 'tasks.json');
  if (stage === 'prepare' && !existsSync(manifestPath)) await save(manifestPath, manifest);
  if (digest(await read(manifestPath)) !== digest(manifest))
    throw new Error('Task population changed');
  const selected = sets.filter((s) => !v.set || s.name === v.set);
  if (!selected.length) throw new Error('No such workload on ' + scene);
  if (stage === 'prepare') log(manifest);
  else if (stage === 'freeze') {
    if (existsSync(pool)) throw new Error('A library has already been frozen in this study');
    const groups: Stratum[] = [];
    for (const s of sets.filter((s) => s.name !== 'navigation-60000')) {
      const strata = Map.groupBy(s.tasks, (t) =>
        s.name === 'census'
          ? String(t.group.airborne) + '/' + t.group.band
          : s.name === 'navigation-1000'
            ? String(t.group.sample)
            : 'all',
      );
      for (const [key, items] of strata) groups.push({ name: s.name + '/' + key, tasks: items });
    }
    const generation = await generate(
      env,
      participants,
      groups,
      { seed, ...config.offline },
      join(dir, 'generation'),
      (source, attempt) => log({ source, ...attempt }),
    );
    const extras = v.extra ? await read<Candidate[]>(v.extra) : [];
    const { library, ...summary } = await freeze(env, tasks, [
      ...witnesses.candidates,
      ...extras,
      ...generation.candidates,
    ]);
    await revalidate(env, tasks, library);
    const result = {
      id: library.id,
      registration: generation.registration,
      coverage: generation.coverage,
      ...summary,
    };
    await save(join(dir, 'sources.json'), result);
    await save(pool, library);
    log(result);
  } else if (stage === 'research') {
    if (!existsSync(pool)) throw new Error('Freeze before diagnostics');
    const discovery = join(dir, 'sampling.json');
    if (!existsSync(discovery)) await save(discovery, await sampling(env, nav, seed));
    const [warmup, a, b, c] = development;
    // Deliberately revisit the same target after changing the unlock set.
    // Request identity includes the starts, while a trial ID names a row.
    const single = sets.find((s) => s.name === 'single')!.tasks[1];
    const sample = [a, b, { ...single, id: 'single/' + single.id }, c];
    const library = await read<Library>(pool);
    await revalidate(env, sample, library);
    for (const [name, solver] of Object.entries(participants)) {
      if (v.solver && name !== v.solver) continue;
      const file = join(dir, name, 'cache.json');
      const existing = existsSync(file)
        ? await read<Awaited<ReturnType<typeof cacheStudy>>>(file)
        : undefined;
      const results = await cacheStudy(env, solver, sample, warmup, 1000, seed, library, existing);
      if (!existing) await save(file, results);
      if (results.some(failed)) throw new Error('Review experiment failures for ' + file);
    }
  } else {
    const library = await read<Library>(pool);
    if (stage === 'measure')
      await revalidate(
        env,
        selected.flatMap((s) => s.tasks),
        library,
      );
    for (const s of selected) {
      const completed = async (name: string) => {
        const solver = participants[name];
        const file = join(dir, name, s.name + '.json');
        const report = await read<Series>(file);
        if (report.frozen !== library.id || !sameRun(report, env, solver, s.settings, s.tasks))
          throw new Error('Different completed run in ' + file);
        // compare validates both reports together. A resumed measurement
        // must check its own report before skipping the set.
        if (stage === 'measure' && failed(score(report, library)))
          throw new Error('Review experiment failures for ' + file);
        return report;
      };
      if (stage === 'compare') {
        const [a, b] = Object.keys(participants);
        const paired = compare(await completed(a), await completed(b), library);
        await save(join(dir, 'pairs', s.name + '.json'), paired);
        log({
          name: s.name,
          common: paired.common,
          gained: paired.gained.length,
          lost: paired.lost.length,
        });
        continue;
      }
      for (const [name, solver] of Object.entries(participants)) {
        if (v.solver && name !== v.solver) continue;
        const file = join(dir, name, s.name + '.json');
        let report: Series;
        if (existsSync(file)) {
          await completed(name);
          log({ name, set: s.name, skipped: 'already measured', file });
          continue;
        } else {
          const plans: Candidate[] = [];
          const began = performance.now();
          report = await run(env, solver, s.settings, s.tasks, {
            frozen: library.id,
            onPlan(task, plan) {
              plans.push({ source: name, key: env.key(task), budgetMs: s.settings.budgetMs, plan });
            },
            progress(row, i) {
              if ((i + 1) % 100 === 0 || row.status === 'error')
                log({
                  name,
                  set: s.name,
                  through: i + 1,
                  elapsed: performance.now() - began,
                  reason: row.reason,
                });
            },
          });
          await save(join(dir, name, s.name + '.plans.json'), plans);
          await save(file, report);
        }
        const summary = score(report, library);
        await save(join(dir, name, s.name + '.summary.json'), summary);
        const last = summary.curve.at(-1)!;
        log({
          name,
          set: s.name,
          n: last.total,
          solved: last.solved,
          covered: last.covered,
          qualified: last.qualified,
          status: summary.terminal,
          invalid: summary.rulings,
          ms: report.wallMs,
        });
        if (failed(summary)) throw new Error('Review experiment failures for ' + file);
      }
    }
  }
} finally {
  await env.world.close();
}
