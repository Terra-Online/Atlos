import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { cpus, totalmem, release } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { prepare } from '3d-data-builder/ganglia/prepare';

import { bytes, digest, root, sourceHash } from '#@/bench/io.ts';
import { message } from '#@/bench/ipc.ts';
import { adjudicate, type RecordOfTrial, referee } from '#@/bench/judge.ts';
import { type Participant, start, type Session } from '#@/bench/runner.ts';
import { population, tasksFor, type Selection } from '#@/bench/tasks/suite.ts';
import type { Task, Workload } from '#@/bench/tasks/types.ts';
import { type MapOptions, openWorld } from '#@/src/data/world.ts';
import { nativeLibrary } from '#@/src/kernel/binary.ts';
import type { Plan, Rules } from '#@/src/kernel/types.ts';
import { pinIndex, sceneInputs, type Inputs } from '#@/src/runtime.ts';

const indexed = import.meta.resolve('#@/src/indexed/index.ts');
const local = import.meta.resolve('#@/src/local/index.ts');

// Follow workspace links once. A later worker loads the registered target
// even if a participant was specified through a dependency symlink.
function identify(p: Participant): Participant {
  const module = import.meta.resolve(p.module);
  const native = module === indexed || module === local ? nativeLibrary().sha256 : undefined;
  return { ...p, module, native };
}

export type Environment = Awaited<ReturnType<typeof environment>>;
export async function experimentInputs(options: Inputs, rules: Rules) {
  const { map, report, release } = await sceneInputs(options);
  try {
    if (report) console.error('Scene preparation', JSON.stringify(report));
    return await environment(map, rules, report);
  } finally {
    release();
  }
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
        '../3d-data-builder/src/ganglia/model',
        '../3d-data-builder/src/ganglia/world.ts',
        '../3d-data-builder/src/ganglia/loader.ts',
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
// A directory can gain optional indexes between loads. Freeze the resources
// per entrant, outside the settings shared by competing solvers.
export async function pin(participant: Participant): Promise<Participant> {
  if (participant.config.indexId !== undefined) return participant;
  const p = identify(participant);
  if (p.module !== indexed) return p;
  return { ...p, config: await pinIndex(p.config) };
}

export async function build(participant: Participant, timeoutMs: number) {
  const path = participant.config.directory;
  await mkdir(path, { recursive: true });
  const builder = await start(identify(participant), 'build', timeoutMs);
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
export function sameRun(
  report: Pick<Series, 'revision' | 'solver' | 'indexId' | 'options' | 'settings'>,
  env: Environment,
  participant: Participant,
  experiment: Experiment,
  tasks: Task[],
  warmup?: Task,
) {
  return (
    report.revision === env.revision &&
    report.solver === participant.module &&
    report.indexId === participant.config.indexId &&
    digest(report.options ?? {}) === digest(participant.config.options ?? {}) &&
    digest(report.settings) === digest(settingsFor(env, participant, experiment, tasks, warmup))
  );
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
            participant = await pin(participant);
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
    ...(participant.config.indexId && { indexId: participant.config.indexId }),
    options: participant.config.options,
    loads,
    rows,
    wallMs: performance.now() - began,
  };
}
