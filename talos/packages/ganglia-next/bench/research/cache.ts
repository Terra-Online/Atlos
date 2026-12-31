import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import { type Environment, run, dispatched } from '#@/bench/experiment.ts';
import type { Library } from '#@/bench/reference.ts';
import { shuffle, random } from '#@/bench/research/sample.ts';
import type { Participant } from '#@/bench/runner.ts';
import { at, score } from '#@/bench/score.ts';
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
export async function cacheStudy(
  env: Environment,
  participant: Participant,
  tasks: Task[],
  warmup: Task,
  budgetMs: number,
  seed: string,
  library?: Library,
) {
  if (!tasks.length || tasks.some((t) => env.key(t) === env.key(warmup)))
    throw new Error('Use an independent warmup query');
  const results = [];
  for (const cache of ['cold', 'prepared', 'hot', 'adjacent', 'shuffled', 'limited'] as const) {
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
    const report = await run(env, solver, { kind: 'collection', cache, seed, budgetMs }, ordered, {
      frozen: library?.id,
      warmup: cache === 'hot' ? warmup : undefined,
    });
    const { resources, terminal, curve, frozen } = score(report, library);
    const cases = report.rows.map((row, i) => {
      const { first, best } = at(row, budgetMs);
      const loadMs = cache === 'cold' ? report.loads[i]?.ms : undefined;
      return {
        id: row.id,
        key: row.key,
        status: row.status,
        reason: row.reason,
        firstMs: first?.ms,
        firstIncludingLoad: first && loadMs !== undefined ? loadMs + first.ms : undefined,
        cost: best?.cost,
        elapsedMs: dispatched(row) ? row.elapsedMs : undefined,
        diagnostics: dispatched(row) ? row.diagnostics : undefined,
      };
    });
    results.push({
      frozen,
      settings: report.settings,
      resources,
      terminal,
      cases,
      final: curve.at(-1),
    });
  }
  return results;
}
