import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { run, dispatched, pin, type Environment, type Series } from '#@/bench/experiment.ts';
import { digest, save, read } from '#@/bench/io.ts';
import type { Participant } from '#@/bench/runner.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import type { Plan } from '#@/src/kernel/types.ts';

export interface Candidate {
  key: string;
  source: string;
  budgetMs?: number;
  plan: Plan;
}
type Reference = Candidate & { cost: number };
export interface Library {
  id: string;
  binding: Environment['binding'];
  entries: Record<string, Reference>;
}
type Authority = Pick<Environment, 'key' | 'judge' | 'binding'>;

/** A candidate can come from a solver, a recorded witness or an author.
 * Imported costs, including costs from earlier freezes, have no authority. */
export async function freeze(env: Authority, tasks: Task[], candidates: Iterable<Candidate>) {
  const available = new Map(
    tasks.filter((t) => !t.unavailable && !t.mechanism?.negative).map((t) => [env.key(t), t]),
  );
  const entries: Library['entries'] = {};
  const seen = new Set<string>();
  const rejected: Record<string, number> = {};
  function reject(reason: string) {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  }
  for (const { key, source, budgetMs, plan } of candidates) {
    const task = available.get(key);
    if (!task) {
      reject('unbound');
      continue;
    }
    if (!source?.trim() || (budgetMs !== undefined && !(Number.isFinite(budgetMs) && budgetMs > 0)))
      throw new Error('Missing reference provenance');
    const signature = digest([key, plan]);
    if (seen.has(signature)) {
      reject('duplicate');
      continue;
    }
    seen.add(signature);
    const verdict = await env.judge(task, plan);
    if (verdict.status === 'error') throw new Error('Reference execution failed ' + verdict.reason);
    if (verdict.status !== 'valid') {
      reject(verdict.status + '/' + verdict.reason);
      continue;
    }
    if (!entries[key] || verdict.cost < entries[key].cost)
      entries[key] = { key, source, budgetMs, plan: structuredClone(plan), cost: verdict.cost };
  }
  const payload = { binding: env.binding, entries };
  const library: Library = { ...payload, id: digest(payload) };
  const counts = new Map<string, number>();
  for (const { source } of Object.values(entries))
    counts.set(source, (counts.get(source) ?? 0) + 1);
  return { library, eligible: available.size, rejected, contributions: Object.fromEntries(counts) };
}

export function checkBinding(binding: Library['binding'], library: Library) {
  if (
    digest(library.binding) !== digest(binding) ||
    library.id !== digest({ binding: library.binding, entries: library.entries })
  )
    throw new Error('Invalid or incompatible frozen library');
  for (const [key, value] of Object.entries(library.entries))
    if (key !== value.key || !Number.isFinite(value.cost) || value.cost < 0)
      throw new Error('Broken reference entry');
}

/** Check every reference used by the run, before warmup or dispatch. */
export async function revalidate(env: Authority, tasks: Task[], library: Library) {
  checkBinding(env.binding, library);
  const keys = new Map(tasks.filter((t) => !t.mechanism?.negative).map((t) => [env.key(t), t]));
  for (const [key, task] of keys)
    if (library.entries[key]) {
      const entry = library.entries[key];
      const result = await env.judge(task, entry.plan);
      if (result.status !== 'valid' || result.cost !== entry.cost)
        throw new Error('Stale reference for ' + task.id);
    }
}

export interface Stratum {
  name: string;
  tasks: Task[];
}
export function stratify(groups: Stratum[], key: (t: Task) => string, seed: string, limit: number) {
  const seen = new Set<string>();
  const tasks: Task[] = [];
  const bins = groups.map(({ name, tasks }) =>
    tasks
      .filter((t) => !t.unavailable && !t.mechanism?.negative)
      .map((task) => ({ task, rank: digest([seed, name, task.id]), name }))
      .sort((a, b) => a.rank.localeCompare(b.rank)),
  );
  for (let i = 0; bins.some((b) => b.length > i) && tasks.length < limit; i++) {
    for (const bin of bins) {
      const next = bin[i];
      if (!next) continue;
      const k = key(next.task);
      if (seen.has(k)) continue;
      seen.add(k);
      tasks.push({ ...next.task, id: next.name + '/' + next.task.id });
      if (tasks.length === limit) break;
    }
  }
  return tasks;
}

export interface Generation {
  seed: string;
  perTaskMs: number;
  perSourceMs: number;
  maxTasks: number;
}
type Attempt = {
  id: string;
  key: string;
  status: string;
  reason?: string;
  ms: number;
  cost?: number;
};
interface Checkpoint {
  registration: string;
  usedMs: number;
  attempts: Attempt[];
  candidates: Candidate[];
  finished: boolean;
}
export async function generate(
  env: Environment,
  participants: Record<string, Participant>,
  groups: Stratum[],
  policy: Generation,
  directory: string,
  onProgress?: (source: string, attempt: Attempt) => void,
) {
  if (
    !Object.keys(participants).length ||
    !Number.isInteger(policy.maxTasks) ||
    policy.maxTasks < 1 ||
    policy.perTaskMs <= 1000 ||
    policy.perTaskMs > 60000 ||
    policy.perSourceMs < policy.perTaskMs
  )
    throw new Error(
      'Register positive source quotas and a high per-query budget of up to 60 seconds',
    );
  const tasks = stratify(groups, env.key, policy.seed, policy.maxTasks);
  if (!tasks.length) throw new Error('No eligible reference tasks');
  const names = Object.keys(participants);
  const sources: Record<string, Participant> = {};
  for (const name of names) sources[name] = await pin(participants[name]);
  const identity = {
    policy,
    revision: env.revision,
    protocol: env.protocol,
    binding: env.binding,
    catalog: env.catalog,
    sources: names.map((name) => ({
      name,
      module: sources[name].module,
      options: sources[name].config.options,
      index: sources[name].config.directory,
      indexId: sources[name].config.indexId,
    })),
    order: tasks.map((t) => [t.id, env.key(t)]),
  };
  const registration = digest(identity);
  const file = join(directory, 'registration.json');
  if (existsSync(file)) {
    if (digest(await read(file)) !== registration)
      throw new Error('Reference generation already registered with different inputs');
  } else await save(file, identity);
  const results: Record<string, Checkpoint> = {};
  for (const [i, source] of names.entries()) {
    const path = join(directory, 'attempts-' + i + '.json');
    const state: Checkpoint = existsSync(path)
      ? await read(path)
      : { registration, usedMs: 0, attempts: [], candidates: [], finished: false };
    if (
      state.registration !== registration ||
      state.attempts.some((a, i) => !tasks[i] || env.key(tasks[i]) !== a.key)
    )
      throw new Error('Incompatible checkpoint');
    results[source] = state;
    if (state.finished) continue;
    const began = performance.now();
    const already = state.usedMs;
    const pending = tasks.slice(state.attempts.length);
    const until = began + policy.perSourceMs - already;
    if (pending.length) {
      const savePoint = () => {
        state.usedMs = already + performance.now() - began;
        return save(path, state);
      };
      await run(
        env,
        sources[source],
        { kind: 'reference', budgetMs: policy.perTaskMs, seed: policy.seed },
        pending,
        {
          until,
          onPlan(task, plan) {
            state.candidates.push({ source, key: env.key(task), budgetMs: policy.perTaskMs, plan });
          },
          async progress(row) {
            if (row.status === 'not-dispatched') return;
            const attempt = describe(row);
            state.attempts.push(attempt);
            onProgress?.(source, attempt);
            await savePoint();
          },
        },
      );
    }
    state.usedMs = already + performance.now() - began;
    state.finished = true;
    await save(path, state);
  }
  const candidates = Object.values(results).flatMap((r) => r.candidates);
  const coverage = Object.fromEntries(
    names.map((name) => {
      const r = results[name];
      return [
        name,
        {
          attempted: r.attempts.length,
          unattempted: tasks.length - r.attempts.length,
          delivered: r.candidates.length,
          terminal: Object.fromEntries(
            [...Map.groupBy(r.attempts, (a) => a.status)].map(([status, rows]) => [
              status,
              rows.length,
            ]),
          ),
          usedMs: r.usedMs,
        },
      ];
    }),
  );
  return { registration, candidates, coverage };
}
function describe(row: Series['rows'][number]): Attempt {
  return {
    id: row.id,
    key: row.key,
    status: row.status,
    reason: row.reason,
    ms: dispatched(row) ? row.elapsedMs : 0,
    cost: dispatched(row) ? row.best?.cost : undefined,
  };
}
