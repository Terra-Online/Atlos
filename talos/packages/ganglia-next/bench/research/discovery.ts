import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import type { Environment } from '#@/bench/experiment.ts';
import { near, nearby, random, shuffle } from '#@/bench/research/sample.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { Action, PhysicalInput, Vec3, Rules } from '#@/src/kernel/types.ts';

type Budget = { calls: number } | { ms: number };
type Scene = { input: PhysicalInput; origin: Vec3; next: () => number };
export type Sampler = (world: Scene) => Iterable<Action>;
const jump = (to: Vec3) => ({ mode: 'jump' as const, to, sprint: false, dash: false });
const actions = (to: Vec3, from: Vec3): Action[] =>
  to[1] < from[1] - 0.2
    ? [{ ...jump(to), mode: 'drop' }, { mode: 'run-off', sprint: false, dash: false, to }, jump(to)]
    : [jump(to)];
export const samplers: Record<string, Sampler> = {
  random: function* ({ origin, next }) {
    for (;;) {
      const angle = next() * 2 * Math.PI,
        r = 1 + next() * 7;
      const to: Vec3 = [
        origin[0] + r * Math.cos(angle),
        origin[1] - (next() < 0.6 ? 0 : next() * 5),
        origin[2] + r * Math.sin(angle),
      ];
      const options = actions(to, origin);
      yield options[Math.floor(next() * options.length)];
    }
  },
  geometry: function* ({ input, origin, next }) {
    // Aim back from actual landing surfaces. The remaining randomized probes
    // cover narrow obstacles absent from the navigation mesh.
    const sites = shuffle(
      nearby(input, origin, 10).filter((p) => distance(origin, p) >= 1),
      next,
    );
    sites.sort((a, b) => Math.abs(distance(a, origin) - 5) - Math.abs(distance(b, origin) - 5));
    for (const p of sites) yield* actions(p, origin);
    yield* samplers.random({ input, origin, next });
  },
};
export function discover(
  input: PhysicalInput,
  origin: Vec3,
  rules: Rules,
  seed: string,
  source: Sampler,
  budget: Budget,
) {
  const motion = prepareMotion(input, rules);
  const start = { id: 'player', state: 'available' as const, cost: 0, position: origin };
  const [anchor] = motion.contacts([start]);
  if (!('feet' in anchor)) throw new Error('No standable sampler origin ' + anchor.reason);
  const begin = performance.now(),
    elapsed = () => performance.now() - begin;
  const regions = new Set<string>();
  const reasons: Record<string, number> = {};
  let calls = 0,
    trials = 0,
    valid = 0,
    walkable = 0,
    checked = 0,
    firstMs: number | undefined;
  const hasBudget = () => ('calls' in budget ? calls < budget.calls : elapsed() < budget.ms);
  const candidates = source({ input, origin: anchor.feet, next: random(seed) })[Symbol.iterator]();
  function execute(action: Action) {
    calls++;
    return motion.advance([
      { query: { starts: [start], goal: action.to }, plan: { start: 'player', actions: [action] } },
    ])[0];
  }
  while (hasBudget()) {
    const next = candidates.next();
    if (next.done || !hasBudget()) break;
    trials++;
    const [landing] = motion.contacts([next.value.to]);
    calls++;
    if (!('feet' in landing)) {
      const name = 'target/' + landing.reason;
      reasons[name] = (reasons[name] ?? 0) + 1;
      continue;
    }
    if (!hasBudget()) break;
    const result = execute({ ...next.value, to: landing.feet });
    if ('ms' in budget && elapsed() > budget.ms) break;
    if (result.status !== 'valid') {
      reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
      continue;
    }
    const to = result.steps[0].position;
    if (distance(anchor.feet, to) < 0.5) {
      reasons.stationary = (reasons.stationary ?? 0) + 1;
      continue;
    }
    firstMs ??= elapsed();
    valid++;
    regions.add(to.map((v) => Math.floor(v / 0.5)).join(','));
    if (!hasBudget()) break;
    const walk = execute({ mode: 'walk', sprint: true, dash: false, to });
    if ('ms' in budget && elapsed() > budget.ms) break;
    checked++;
    if (walk.status === 'valid' && walk.cost <= result.cost) walkable++;
  }
  return {
    budget,
    trials,
    calls,
    valid,
    firstMs,
    checked,
    walkable,
    elapsedMs: elapsed(),
    duplicates: valid - regions.size,
    perThousand: calls ? (valid * 1000) / calls : null,
    reasons,
    regions: [...regions],
  };
}
export async function sampling(env: Environment, navigation: Task[], seed: string) {
  const regions = new Map(
    navigation.filter((t) => t.group.sample === 'open-world').map((t) => [t.group.fromRegion, t]),
  );
  const windows = shuffle([...regions.values()], random(seed)).slice(0, 4);
  const results: (
    | { id: string; rejected: string }
    | {
        id: string;
        region: Task['group'][string];
        split: string;
        observedCells: number;
        cellMetres: number;
        trials: (Omit<ReturnType<typeof discover>, 'regions'> & {
          unique: number;
          strategy: string;
          observedFraction: number | null;
        })[];
      }
  )[] = [];
  for (const [i, task] of windows.entries()) {
    const start = task.query.starts[0].position;
    await env.world.withWindow(near(start, 14), (input) => {
      const [contact] = prepareMotion(input, env.binding.rules).contacts([task.query.starts[0]]);
      if (!('feet' in contact)) {
        results.push({ id: task.id, rejected: contact.reason });
        return;
      }
      for (const budget of [{ calls: 128 }, { ms: 60 }]) {
        const trials = Object.entries(samplers).map(([strategy, propose]) => ({
          strategy,
          ...discover(input, start, env.binding.rules, seed, propose, budget),
        }));
        const union = new Set(trials.flatMap((t) => t.regions));
        results.push({
          id: task.id,
          region: task.group.fromRegion,
          split: i % 2 ? 'holdout' : 'development',
          observedCells: union.size,
          cellMetres: 0.5,
          trials: trials.map(({ regions, ...t }) => ({
            ...t,
            unique: regions.length,
            observedFraction: union.size ? regions.length / union.size : null,
          })),
        });
      }
    });
  }
  return results.map((result) => ({ seed, ...result }));
}
