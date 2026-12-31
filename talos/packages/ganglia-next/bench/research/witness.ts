import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import { type Environment } from '#@/bench/experiment.ts';
import { digest } from '#@/bench/io.ts';
import type { Candidate } from '#@/bench/reference.ts';
import { near, nearby, shuffle, random } from '#@/bench/research/sample.ts';
import { stratum } from '#@/bench/tasks/navigation.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { Action, PhysicalInput, Plan, RouteQuery, Vec3, Rules } from '#@/src/kernel/types.ts';

export type Sample = { task: Task; plan: Plan };
export function wander(
  input: PhysicalInput,
  origin: Vec3,
  seed: string,
  kind: 'generated' | 'unseen-region',
  rules: Rules,
  attempts = 96,
) {
  const next = random(seed);
  const motion = prepareMotion(input, rules);
  const start = { id: 'player', position: origin, state: 'available' as const, cost: 0 };
  const [contact] = motion.contacts([start]);
  if (!('feet' in contact)) return { reason: 'origin/' + contact.reason };
  const sites = shuffle(nearby(input, origin, 12), next);
  for (let i = 0; i < 32; i++) {
    const angle = next() * Math.PI * 2,
      r = 1 + next() * 6;
    sites.push([origin[0] + Math.cos(angle) * r, contact.feet[1], origin[2] + Math.sin(angle) * r]);
  }
  const landings = motion
    .contacts(sites.slice(0, 128))
    .flatMap((c) => ('feet' in c ? [c.feet] : []));
  let at = contact.feet;
  const visited = [at];
  const plan: Plan = { start: start.id, actions: [] };
  const targetLength = 2 + Math.floor(next() * 3);
  let calls = 0;
  for (; calls < attempts && plan.actions.length < targetLength && landings.length;) {
    const to = landings[Math.floor(next() * landings.length)];
    if (
      distance(to, at) < 0.8 ||
      distance(to, at) > 9 ||
      visited.some((p) => distance(p, to) < 0.5)
    ) {
      landings.splice(landings.indexOf(to), 1);
      continue;
    }
    const mode = next() < 0.45 ? 'walk' : to[1] < at[1] - 0.5 && next() < 0.65 ? 'drop' : 'jump';
    const action: Action = { mode, to, sprint: next() < 0.65, dash: false };
    calls++;
    const [trial] = motion.advance([
      {
        query: { starts: [start], goal: to },
        plan: { ...plan, actions: [...plan.actions, action] },
      },
    ]);
    if (trial.status !== 'valid') continue;
    at = trial.steps.at(-1)!.position;
    visited.push(at);
    plan.actions.push(action);
  }
  if (!plan.actions.length || distance(contact.feet, at) < 2) return { reason: 'short', calls };
  const query: RouteQuery = {
    starts: [start],
    goal: at,
    ...(kind === 'unseen-region' ? { interaction: { radius: 0.35, maxVertical: 0.4 } } : {}),
  };
  // Only keep the shortest prefix proving a hit, even if the sampling walk
  // entered the resulting volume before its final action.
  for (let i = 1; i <= plan.actions.length; i++) {
    const prefix = { ...plan, actions: plan.actions.slice(0, i) };
    const [proof] = motion.execute([{ query, plan: prefix }]);
    if (proof.status === 'valid' && proof.cost > 0) {
      return { calls, sample: { query, plan: prefix } };
    }
  }
  return { reason: 'replay', calls };
}

export async function generateWitnesses(
  env: Environment,
  navigation: Task[],
  known: Task[],
  seed: string,
  perGroup: number,
) {
  const { world } = env;
  const byPosition = new Map(
    navigation
      .filter((t) => t.group.sample === 'open-world')
      .map((t) => [digest(t.query.starts[0].position), t]),
  );
  const keys = new Set([...known, ...navigation].map(env.key));
  const candidates: Candidate[] = [];
  const counts: Record<string, number> = {};
  const reject = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1;
  };
  const groups: { generated: Task[]; 'unseen-region': Task[]; 'unseen-state': Task[] } = {
    generated: [],
    'unseen-region': [],
    'unseen-state': [],
  };
  const next = random(seed + '/' + world.scene);
  const origins = shuffle([...byPosition.values()], next);
  if (!origins.length) throw new Error('Need sampled navigation origins');
  for (const kind of ['generated', 'unseen-region'] as const) {
    const tasks = groups[kind];
    for (let i = 0; i < perGroup * 12 && tasks.length < perGroup; i++) {
      const source = origins[i % origins.length],
        p = source.query.starts[0].position;
      const id = [world.scene, kind, i].join('/');
      const result = await world.withWindow(near(p, 16), (input) =>
        wander(input, p, seed + '/' + id, kind, env.binding.rules),
      );
      if (!result.sample) {
        reject(kind + '/' + result.reason);
        continue;
      }
      const { query, plan } = result.sample;
      if (
        kind === 'unseen-region' &&
        env.data.offline.targets.some(
          (t) => distance(t.goal, query.goal) <= t.interaction.radius + 0.35,
        )
      ) {
        reject('overlaps-known-volume');
        continue;
      }
      const task = {
        id,
        query,
        group: {
          ...stratum(p, query.goal, 'open-world', 'unknown'),
          terrain: source.group.terrain,
          sample: kind,
          actions: plan.actions.map((a) => a.mode).join('/'),
          calls: result.calls,
        },
      };
      const key = env.key(task);
      if (keys.has(key)) {
        reject('duplicate');
        continue;
      }
      const proof = await env.judge(task, plan);
      if (proof.status !== 'valid') {
        reject('independent/' + proof.reason);
        continue;
      }
      keys.add(key);
      tasks.push(task);
      candidates.push({ source: 'walk/' + seed, key, plan });
    }
  }
  for (const t of shuffle(
    known.filter((t) => t.group.pilot),
    next,
  ).slice(0, perGroup)) {
    const query = structuredClone(t.query);
    const open = query.starts.filter((s) => s.state === 'available');
    if (!open.length) continue;
    const keep = shuffle(open, next).slice(0, Math.max(1, Math.ceil(open.length / 2)));
    for (const s of open) {
      s.state = keep.includes(s) ? 'available' : 'locked';
      s.cost = Math.round(next() * 30) / 10;
    }
    query.initial = { energy: 0, velocity: [next() * 3, 0, next() * 3] };
    const task = {
      id: 'state/' + t.id,
      query,
      group: { sample: 'unseen-state', airborne: !!query.interaction?.airborne },
    };
    if (keys.has(env.key(task))) throw new Error('Generated request was already known');
    groups['unseen-state'].push(task);
  }
  return {
    binding: env.binding,
    catalog: env.catalog,
    seed,
    perGroup,
    groups,
    candidates,
    excluded: counts,
  };
}
