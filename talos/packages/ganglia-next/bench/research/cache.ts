import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import {
  type Environment,
  type Series,
  type Experiment,
  run,
  dispatched,
  pin,
  sameRun,
} from '#@/bench/experiment.ts';
import type { Library } from '#@/bench/reference.ts';
import { shuffle, random } from '#@/bench/research/sample.ts';
import type { Participant } from '#@/bench/runner.ts';
import { at, failed, score } from '#@/bench/score.ts';
import type { Task } from '#@/bench/tasks/types.ts';

function adjacent(tasks: Task[]) {
  const pending = tasks.slice();
  const result = [pending.shift()!];
  while (pending.length) {
    const at = result.at(-1)!.query.goal;
    pending.sort((a, b) => distance(a.query.goal, at) - distance(b.query.goal, at));
    result.push(pending.shift()!);
  }
  return result;
}
const modes = ['cold', 'prepared', 'hot', 'adjacent', 'shuffled', 'limited'] as const;

function summarize(report: Series, library?: Library) {
  const { resources, terminal, rulings, controls, late, curve, frozen } = score(report, library);
  const { settings, solver, revision, options, indexId } = report;
  const cases = report.rows.map((row, i) => {
    const { first, best } = at(row, settings.budgetMs);
    const loadMs = settings.cache === 'cold' ? report.loads[i]?.ms : undefined;
    return {
      id: row.id,
      key: row.key,
      status: row.status,
      reason: row.reason,
      replayFailures: dispatched(row)
        ? row.deliveries.filter((d) => d.status !== 'valid')
        : undefined,
      firstMs: first?.ms,
      firstIncludingLoad: first && loadMs !== undefined ? loadMs + first.ms : undefined,
      cost: best?.cost,
      elapsedMs: dispatched(row) ? row.elapsedMs : undefined,
      diagnostics: dispatched(row) ? row.diagnostics : undefined,
    };
  });
  return {
    frozen,
    indexId,
    solver,
    revision,
    options,
    settings,
    resources,
    terminal,
    rulings,
    controls,
    late,
    cases,
    final: curve.at(-1),
  };
}

export async function cacheStudy(
  env: Environment,
  participant: Participant,
  tasks: Task[],
  warmup: Task,
  budgetMs: number,
  seed: string,
  library?: Library,
  previous?: ReturnType<typeof summarize>[],
) {
  if (!tasks.length || tasks.some((t) => env.key(t) === env.key(warmup)))
    throw new Error('Use an independent warmup query');
  participant = await pin(participant);
  if (previous !== undefined && (!Array.isArray(previous) || previous.length !== modes.length))
    throw new Error('Incomplete cache study');
  const results = [];
  for (const [i, cache] of modes.entries()) {
    const ordered =
      cache === 'adjacent'
        ? adjacent(tasks)
        : cache === 'shuffled'
          ? shuffle(tasks, random(seed))
          : tasks;
    const solver = structuredClone(participant);
    if (cache === 'limited')
      solver.config.map.memoryBytes = Math.min(
        256 * 1024 ** 2,
        (solver.config.map.memoryBytes ?? 512 * 1024 ** 2) / 2,
      );
    const experiment: Experiment = { kind: 'collection', cache, seed, budgetMs };
    const preheat = cache === 'hot' ? warmup : undefined;
    let result: ReturnType<typeof summarize>;
    if (previous) {
      result = previous[i];
      if (
        !result.rulings ||
        !Array.isArray(result.controls) ||
        failed(result) ||
        result.frozen !== (library?.id ?? null) ||
        !sameRun(result, env, solver, experiment, ordered, preheat) ||
        result.cases.length !== ordered.length ||
        result.cases.some(
          (row, j) =>
            row.id !== ordered[j].id ||
            row.key !== env.key(ordered[j]) ||
            !result.terminal[row.status],
        )
      )
        throw new Error('Different or failed cache study for ' + cache);
    } else {
      const report = await run(env, solver, experiment, ordered, {
        frozen: library?.id,
        warmup: preheat,
      });
      result = summarize(report, library);
    }
    // A new run must retain failure evidence for the caller to print or
    // save. Only successfully completed measurements can be resumed.
    results.push(result);
  }
  return results;
}
