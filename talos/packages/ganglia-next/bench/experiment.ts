import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { cpus, totalmem, release } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { prepare } from '@opendfieldmap/ganglia-data/prepare';

import { bytes, digest, root, sourceHash } from '#@/bench/io.ts';
import { message } from '#@/bench/ipc.ts';
import { adjudicate, type RecordOfTrial, referee } from '#@/bench/judge.ts';
import { type Participant, start, type Session } from '#@/bench/runner.ts';
import { population, tasksFor, type Selection } from '#@/bench/tasks/suite.ts';
import type { Task, Workload } from '#@/bench/tasks/types.ts';
import { type MapOptions, openWorld } from '#@/src/data/world.ts';
import { nativeLibrary } from '#@/src/kernel/binary.ts';
import type { Plan, Rules } from '#@/src/kernel/types.ts';

export type Environment = Awaited<ReturnType<typeof environment>>;
export async function experimentInputs(
  options: {
    scene: string;
    game?: string;
    pack?: string;
    extractor?: string;
    travel?: string;
    memoryBytes: number;
  },
  rules: Rules,
) {
  const { game, scene, memoryBytes } = options;
  const pack = options.pack ?? process.env.GANGLIA_PACK;
  const extractor = options.extractor ?? process.env.GANGLIA_EXTRACTOR;
  const travel = options.travel ?? process.env.GANGLIA_TRAVEL;
  if (game !== undefined) {
    if (pack || extractor || travel)
      throw Error(
        'Choose --game or explicit pack, extractor and travel paths. Unset GANGLIA_PACK, GANGLIA_EXTRACTOR and GANGLIA_TRAVEL before using --game.',
      );
    const ready = await prepare({ game, scene });
    try {
      console.error('Scene preparation', JSON.stringify(ready.report));
      return await environment(
        { scene, snapshot: ready.snapshot, memoryBytes },
        rules,
        ready.report,
      );
    } finally {
      ready.release();
    }
  }
  if (!pack || !extractor || !travel)
    throw Error('Choose --game <registered build> or provide pack, extractor and travel paths');
  return environment(
    {
      scene,
      dataRoot: resolve(pack),
      extractor: resolve(extractor),
      travelPoints: resolve(travel),
      memoryBytes,
    },
    rules,
  );
}

export async function environment(
  map: MapOptions,
  rules: Rules,
  preparation?: Awaited<ReturnType<typeof prepare>>['report'],
) {
  const world = await openWorld(map);
  try {
    const data = population(world);
    const binding = {
      world: world.binding,
      rules,
      native: nativeLibrary().sha256,
      kernel: await sourceHash(
        'src/kernel',
        'src/data',
        '../ganglia-data/src/model',
        '../ganglia-data/src/world.ts',
        '../ganglia-data/src/loader.ts',
        'src/solver.ts',
        'crates/kernel/src',
        'crates/node/src',
      ),
    };
    const protocol = await sourceHash('bench');
    const revision =
      spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout?.trim() ||
      'unversioned';
    const catalog = digest(data.offline);
    const judge = await referee(world, rules);
    const key = (task: Task) =>
      digest({ binding, query: task.query, conditions: task.conditions ?? {} });
    const tasks = (kind: Workload, selection: Selection = {}) =>
      tasksFor(world, data, kind, selection);
    return {
      world,
      preparation,
      data,
      binding,
      protocol,
      revision,
      judge,
      catalog,
      key,
      tasks,
      participant(
        solver: string,
        directory: string,
        options?: Participant['config']['options'],
      ): Participant {
        const file = ['indexed', 'local'].includes(solver)
          ? join(root, 'src', solver, 'index.ts')
          : resolve(solver);
        return {
          module: pathToFileURL(file).href,
          config: {
            map: { ...map, source: world.source },
            catalog: data.offline,
            rules,
            directory: resolve(directory),
            options,
          },
        };
      },
    };
  } catch (e) {
    await world.close();
    throw e;
  }
}
export async function build(participant: Participant, timeoutMs: number) {
  const path = participant.config.directory;
  await mkdir(path, { recursive: true });
  const builder = await start(participant, 'build', timeoutMs);
  try {
    return { ...builder.startup, bytes: await bytes(path) };
  } finally {
    await builder.close();
  }
}

export interface Experiment {
  kind: Workload | 'reference';
  seed: string;
  selection?: Selection;
  budgetMs: number;
  cache?: 'prepared' | 'cold' | 'hot' | 'adjacent' | 'shuffled' | 'limited';
}
export type TrialRow = {
  id: string;
  key: string;
  group: Task['group'];
  mechanism?: Task['mechanism'];
  unavailable?: Task['unavailable'];
} & (
  | RecordOfTrial
  | { status: 'unavailable' | 'not-dispatched' | 'preparation-failed'; reason: string }
);
export function dispatched(row: TrialRow): row is TrialRow & RecordOfTrial {
  return 'deliveries' in row;
}
export type Series = Awaited<ReturnType<typeof run>>;
export function settingsFor(
  env: Environment,
  participant: Participant,
  experiment: Experiment,
  tasks: Task[],
  warmup?: Task,
) {
  return {
    ...experiment,
    cache: experiment.cache ?? 'prepared',
    binding: env.binding,
    protocol: env.protocol,
    catalog: env.catalog,
    scene: env.world.scene,
    memoryBytes: participant.config.map.memoryBytes ?? 512 * 1024 ** 2,
    warmup: warmup ? env.key(warmup) : null,
    workers: 1,
    order: digest(tasks.map((t) => [t.id, env.key(t), t.group, t.mechanism, t.unavailable])),
    host: {
      os: process.platform,
      release: release(),
      arch: process.arch,
      cpu: cpus()[0].model,
      cores: cpus().length,
      memory: totalmem(),
      node: process.version,
    },
  };
}
export async function run(
  env: Environment,
  participant: Participant,
  experiment: Experiment,
  tasks: Task[],
  opts: {
    onPlan?: (task: Task, plan: Plan, cost: number) => void;
    warmup?: Task;
    frozen?: string;
    progress?: (row: TrialRow, index: number) => void | Promise<void>;
    until?: number;
  } = {},
) {
  const { budgetMs, cache = 'prepared' } = experiment;
  const settings = settingsFor(env, participant, experiment, tasks, opts.warmup);
  if (!tasks.length || new Set(tasks.map((t) => t.id)).size !== tasks.length)
    throw new Error('Expected unique, nonempty task set');
  const rows: TrialRow[] = [];
  const loads: Session['startup'][] = [];
  let worker: Session | undefined;
  let preparationError: string | undefined;
  const began = performance.now();
  try {
    for (const [index, task] of tasks.entries()) {
      const base = {
        id: task.id,
        key: env.key(task),
        group: task.group,
        mechanism: task.mechanism,
        unavailable: task.unavailable,
      };
      let row: TrialRow;
      if (task.unavailable)
        row = {
          ...base,
          status: 'unavailable',
          reason: task.unavailable.status + ' ' + task.unavailable.reason,
        };
      else if (opts.until !== undefined && performance.now() + budgetMs > opts.until)
        row = { ...base, status: 'not-dispatched', reason: 'batch deadline' };
      else {
        if (!preparationError && (!worker || worker.closed)) {
          try {
            worker = await start(participant);
            loads.push(worker.startup);
            if (opts.warmup) await worker.query(opts.warmup, budgetMs);
          } catch (e) {
            preparationError = message(e);
          }
        }
        if (preparationError || !worker || worker.closed)
          row = {
            ...base,
            status: 'preparation-failed',
            reason: preparationError ?? 'worker stopped during warmup',
          };
        else if (opts.until !== undefined && performance.now() + budgetMs > opts.until)
          row = { ...base, status: 'not-dispatched', reason: 'batch deadline' };
        else {
          const trial = await worker.query(task, budgetMs);
          const { record, bestPlan } = await adjudicate(task, trial, budgetMs, env.judge);
          if (bestPlan) opts.onPlan?.(task, bestPlan, record.best!.cost);
          row = { ...base, ...record };
        }
        if (cache === 'cold') await worker?.close();
      }
      rows.push(row);
      await opts.progress?.(row, index);
    }
  } finally {
    await worker?.close();
  }
  return {
    settings,
    frozen: opts.frozen,
    revision: env.revision,
    preparation: env.preparation,
    unsupported: env.world.unsupported,
    solver: participant.module,
    options: participant.config.options,
    loads,
    rows,
    wallMs: performance.now() - began,
  };
}
