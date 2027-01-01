import { run, dispatched, pin, type Environment, type TrialRow } from '#@/bench/experiment.ts';
import { near } from '#@/bench/research/sample.ts';
import type { Participant } from '#@/bench/runner.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { WindowLimit } from '#@/src/data/world.ts';
import type { Vec3 } from '#@/src/kernel/index.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import { snapshot } from '#@/src/solver.ts';

/** Optional local graph facts for diagnosis. Reachability here is conditional
 * on the supplied directed edges. It does not establish physical feasibility. */
export interface Graph {
  points: Vec3[];
  edges: [number, number, string, boolean][];
  start: number[];
  goal: number[];
}
export function components(graph: Graph) {
  const { points, edges, start, goal } = graph;
  const outgoing = points.map(() => [] as number[]),
    incoming = points.map(() => [] as number[]);
  for (const [from, to] of edges) {
    outgoing[from].push(to);
    incoming[to].push(from);
  }
  function reach(seeds: number[], links: number[][]) {
    const found = new Set(seeds);
    for (const id of found) for (const next of links[id]) found.add(next);
    return found;
  }
  const forward = reach(start, outgoing),
    backward = reach(goal, incoming);
  // The viewer colors strongly connected components. A one-way drop
  // must separate floors even when both can reach the same destination.
  const visited = new Set<number>(),
    order: number[] = [];
  for (let i = 0; i < points.length; i++) {
    if (visited.has(i)) continue;
    const stack = [i];
    while (stack.length) {
      const v = stack.pop()!;
      if (v < 0) {
        order.push(~v);
        continue;
      }
      if (visited.has(v)) continue;
      visited.add(v);
      stack.push(~v);
      for (const next of outgoing[v]) if (!visited.has(next)) stack.push(next);
    }
  }
  const groups = new Map<number, number>();
  let count = 0;
  for (const v of order.reverse()) {
    if (groups.has(v)) continue;
    const visit = new Set([v]);
    for (const id of visit) {
      groups.set(id, count);
      for (const next of incoming[id]) if (!groups.has(next)) visit.add(next);
    }
    count++;
  }
  return {
    connected: goal.some((i) => forward.has(i)),
    count,
    nodes: points.map((p, i) => [p, forward.has(i), backward.has(i), groups.get(i)] as const),
  };
}
export function diagnose(row: TrialRow) {
  if (!dispatched(row)) return { terminal: row.status, reason: row.reason };
  const d = row.diagnostics;
  const failure = row.deliveries.find((v) => v.status !== 'valid');
  const stage = row.best
    ? 'delivered'
    : row.status === 'timeout'
      ? 'deadline'
      : row.status === 'error'
        ? 'error'
        : failure?.status === 'missing'
          ? failure.reason
          : failure?.status === 'rejected'
            ? 'physical'
            : d?.entryAttached === false
              ? 'entry'
              : d?.exitAttached === false
                ? 'exit'
                : d?.connected === false
                  ? 'graph'
                  : (row.reason ?? 'unknown');
  return {
    terminal: row.status,
    stage,
    entry: d?.entryAttached ?? null,
    exit: d?.exitAttached ?? null,
    connected: d?.connected ?? null,
    control: failure && { index: failure.index, reason: failure.reason },
    reason: row.reason,
    partial: row.partial,
    diagnostics: d,
    cost: row.best?.cost,
    proof: row.best?.proof,
  };
}

/** Change only permission to leave the historical window. Both queries get
 * a fresh solver and the same catalog and physical source. */
export async function expand(
  env: Environment,
  participant: Participant,
  task: Task,
  budgetMs: number,
) {
  if (!task.conditions?.bounds) throw new Error('Need a bounded scenario');
  participant = await pin(participant);
  const { bounds, ...rest } = task.conditions;
  const runs = [];
  for (const variant of [task, { ...task, conditions: rest }]) {
    const report = await run(env, participant, { kind: 'coverage', budgetMs, seed: 'coverage' }, [
      variant,
    ]);
    const positions = [...variant.query.starts.map((s) => s.position), variant.query.goal];
    const contacts = [];
    for (const [i, p] of positions.entries()) {
      try {
        contacts.push(
          await env.world.withWindow(
            near(p, 2),
            (physical) =>
              prepareMotion(snapshot(physical, variant.conditions!), env.binding.rules).contacts([
                variant.query.starts[i] ?? p,
              ])[0],
          ),
        );
      } catch (e) {
        if (!(e instanceof WindowLimit)) throw e;
        contacts.push({ reason: e.message });
      }
    }
    runs.push({
      scope: variant === task ? bounds : null,
      contacts,
      diagnosis: diagnose(report.rows[0]),
    });
  }
  return { id: task.id, binding: env.binding, indexId: participant.config.indexId, budgetMs, runs };
}
