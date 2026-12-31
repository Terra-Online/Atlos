import { findGoalHit } from '@opendfieldmap/ganglia-data/model';
import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import type {
  Motion,
  Vec3,
  Checkpoint,
  PhysicalInput,
  Plan,
  Action,
  RouteQuery,
  Execution,
} from '#@/src/kernel/index.ts';
import { ports, makeGraph, goalSites, layoutIdeas, type Placement } from '#@/src/local/terrain.ts';

export type Incumbent = { cost: number; plan: Plan };
type Label = Incumbent & { point: Vec3; step?: Checkpoint; priority: number };
export interface Search {
  query: RouteQuery;
  origins: RouteQuery['starts'];
  checkpoint: () => Promise<void>;
  best: () => Incumbent | undefined;
  offer: (plan: Plan, cost: number) => void;
  batch: number;
  expansions: number;
  movable?: string[];
  stats: ReturnType<typeof counters>;
}
export function counters() {
  return {
    attempts: 0,
    expanded: 0,
    nodes: 0,
    originChecks: 0,
    missingOrigins: 0,
    attached: 0,
    missing: 0,
    windows: 0,
    layouts: 0,
    contacts: 0,
    prepareMs: 0,
    loadMs: 0,
    discoveryMs: 0,
    executeMs: 0,
    graphMs: 0,
    firstFailure: '',
    firstIndex: -1,
    limited: false,
  };
}
const walk = (to: Vec3, dash: boolean, sprint = true): Action => ({
  mode: 'walk',
  to,
  sprint,
  dash,
});
const append = (plan: Plan, action: Action): Plan => ({
  ...plan,
  actions: [...plan.actions, action],
});
const key = (p: Vec3) => p.map((x) => Math.round(x * 10)).join(',');

function moves(label: Label, to: Vec3, query: RouteQuery, terminal: boolean) {
  const span = distance(label.point, to),
    rise = to[1] - label.point[1];
  const actions: Action[] = [];
  if ((rise < 1 && rise > -1) || span <= 20 || terminal) actions.push(walk(to, true));
  if (span < 0.4) return actions;
  const step = label.step;
  const boost = (step ? step.remaining > 0 : true)
    ? (step?.consumed.at(-1) ?? query.initial?.boost?.id)
    : undefined;
  if (Math.hypot(to[0] - label.point[0], to[2] - label.point[2]) <= (boost ? 32 : 16)) {
    if (rise < -0.15) {
      actions.push({ mode: 'drop', to, sprint: false, dash: false, boost });
      if (terminal) actions.push({ mode: 'run-off', to, sprint: false, dash: false, boost });
    }
    actions.push({ mode: 'jump', to, sprint: false, dash: false, boost });
    if (span > 3 && label.plan.actions.length)
      actions.push({ mode: 'jump', to, sprint: true, dash: false, boost });
  }
  return actions;
}

// Time and energy can trade places at the same contact. Keep distinct bins
// for approaching direction, remaining boosts and support history. Binning is
// a search heuristic. Only whole-plan execution can authorize delivery.
function stateKey(label: Label) {
  const s = label.step;
  const last = label.plan.actions.at(-1);
  if (!s) return 'initial/' + label.plan.start;
  const d = s.state.previousDirection;
  return [
    key(s.position),
    last?.mode,
    last && 'connection' in last ? last.connection : '',
    Math.floor(s.state.energy),
    s.state.sprinting,
    d ? Math.round(Math.atan2(d[0], d[2]) * 2) : '',
    Math.ceil(s.state.dashCooldown ?? 0),
    s.consumed.join(','),
    Math.ceil(s.remaining * 2),
  ].join('/');
}

export async function searchWindow(
  input: PhysicalInput,
  motion: Motion,
  search: Search,
  carry?: Plan,
) {
  const { query, stats, checkpoint, batch, origins } = search;
  const hit = (p: Vec3) =>
    query.interaction
      ? !!findGoalHit([p, p], query.goal, query.interaction)
      : distance(p, query.goal) < 0.05;
  const speed = Math.max(1, input.locomotion.sprintSpeed);
  const allowed = (cost: number) => cost < (search.best()?.cost ?? Infinity);
  const attempted = new Set<string>();
  async function evaluate(
    plans: Plan[],
    terminal: boolean,
    accept?: (plan: Plan, outcome: Extract<Execution, { status: 'valid' }>) => void,
  ) {
    const work = plans.filter((plan) => {
      const k = (terminal ? 'end' : 'prefix') + JSON.stringify(plan);
      if (attempted.has(k)) return false;
      attempted.add(k);
      return true;
    });
    for (let i = 0; i < work.length; i += batch) {
      await checkpoint();
      const requests = work.slice(i, i + batch).map((plan) => ({ query, plan }));
      const began = performance.now();
      const results = terminal ? motion.execute(requests) : motion.advance(requests);
      stats.executeMs += performance.now() - began;
      stats.attempts += results.length;
      for (const [j, verdict] of results.entries()) {
        const { plan } = requests[j];
        if (verdict.status === 'valid') {
          if (terminal) search.offer(plan, verdict.cost);
          else accept?.(plan, verdict);
        } else {
          if (verdict.status === 'error') throw new Error('Execution failed ' + verdict.reason);
          if (verdict.status === 'missing') stats.missing++;
          if (!stats.firstFailure && verdict.reason !== 'goal') {
            stats.firstFailure = verdict.reason;
            stats.firstIndex = verdict.index;
          }
        }
      }
    }
  }
  let graph: Awaited<ReturnType<typeof makeGraph>> | undefined;
  let closest: { plan: Plan; distance: number } | undefined;
  const discovered = performance.now();
  const raw = goalSites(input, query);
  stats.discoveryMs += performance.now() - discovered;
  async function explore(layout: Placement, limit: number) {
    const positions = new Map<string, Vec3 | null>();
    function contacts(points: Vec3[]) {
      const missing = [
        ...new Map(points.filter((p) => !positions.has(key(p))).map((p) => [key(p), p])).values(),
      ];
      if (missing.length) {
        const start = performance.now();
        const results = motion.contacts(missing, layout);
        stats.contacts += results.length;
        stats.discoveryMs += performance.now() - start;
        results.forEach((c, i) => {
          positions.set(key(missing[i]), 'feet' in c ? c.feet : null);
          if ('reason' in c && ['unloaded', 'source-missing'].includes(c.reason)) stats.missing++;
        });
      }
      return [
        ...new Map(
          points.flatMap((p) => {
            const feet = positions.get(key(p));
            return feet ? [[key(feet), feet] as const] : [];
          }),
        ).values(),
      ];
    }
    const queue: Label[] = [];
    const costs = new Map<string, number>();
    const push = (plan: Plan, point: Vec3, cost: number, step?: Checkpoint) => {
      if (!allowed(cost)) return;
      const d = distance(query.goal, point);
      const label = { plan, point, cost, step, priority: cost + (1.5 * d) / speed };
      const id = stateKey(label);
      if ((costs.get(id) ?? Infinity) <= cost) return;
      costs.set(id, cost);
      queue.push(label);
      if (!closest || d < closest.distance) closest = { plan, distance: d };
    };
    const began = performance.now();
    const initial = motion.contacts(origins, layout);
    stats.contacts += initial.length;
    stats.originChecks += initial.length;
    stats.prepareMs += performance.now() - began;
    for (const [i, c] of initial.entries()) {
      if ('reason' in c) {
        if (c.reason === 'unloaded' || c.reason === 'source-missing') {
          stats.missing++;
          stats.missingOrigins++;
        }
        continue;
      }
      stats.attached++;
      const s = origins[i];
      push(
        { start: s.id, actions: [], ...(layout.length ? { placements: layout } : {}) },
        c.feet,
        s.cost,
      );
    }
    if (!queue.length) return;
    if (!layout.length && carry?.actions.length)
      await evaluate([carry], false, (plan, proof) => {
        const end = proof.steps.at(-1)!;
        if (end.contact === 'ground') push(plan, end.position, proof.cost, end);
      });
    const targets = contacts(raw);
    const aims = [...targets.slice(0, 3), query.goal];
    const connections = ports(input, motion, query, layout);
    let expanded = 0;
    while (queue.length && expanded < limit) {
      await checkpoint();
      let head = 0;
      for (let j = 1; j < queue.length; j++) if (queue[j].priority < queue[head].priority) head = j;
      const label = queue.splice(head, 1)[0];
      if (!allowed(label.cost) || label.cost !== costs.get(stateKey(label))) continue;
      stats.expanded++;
      expanded++;
      const { plan, point } = label;
      const d = distance(point, query.goal);
      if (hit(point) || d < 0.6) await evaluate([plan], true);
      if (!allowed(label.cost)) continue;
      const then = performance.now();
      const { actions, approach } = connections(point);
      stats.discoveryMs += performance.now() - then;
      const devicePlans = actions.map((a) => append(plan, a));
      const final: Plan[] = [];
      if (d < 24 || plan.actions.length === 0 || point[1] > query.goal[1] + 5) {
        for (const to of aims)
          for (const a of moves(label, to, query, true)) final.push(append(plan, a));
        if (query.interaction?.airborne && d < 12) {
          const [x, y, z] = point;
          const to: Vec3 = [2 * query.goal[0] - x, y, 2 * query.goal[2] - z];
          final.push(append(plan, { mode: 'jump', to, sprint: false, dash: false }));
        }
      }
      if (final.length || devicePlans.length) await evaluate([...final, ...devicePlans], true);
      if (!allowed(label.cost) || plan.actions.length >= 32) continue;
      // Avoid constructing the graph until cheaper direct and device actions
      // have actually been tried. Reuse it across layouts in this snapshot.
      if (!graph) {
        const start = performance.now();
        graph = await makeGraph(input, query, checkpoint);
        stats.nodes += graph.nodes;
        stats.graphMs += performance.now() - start;
      }
      const before = performance.now();
      const proposals = graph.neighbours(point);
      const horizon = Math.min(1, 10 / Math.max(d, 1));
      const straight: Vec3 = [
        point[0] + (query.goal[0] - point[0]) * horizon,
        point[1],
        point[2] + (query.goal[2] - point[2]) * horizon,
      ];
      stats.discoveryMs += performance.now() - before;
      const candidates = contacts([...approach, straight, ...proposals]);
      const trials = [...devicePlans];
      for (const p of candidates) {
        if (distance(p, point) < 0.12) continue;
        for (const a of moves(label, p, query, false)) trials.push(append(plan, a));
        if (input.locomotion.stamina && candidates.indexOf(p) < 2)
          trials.push(append(plan, walk(p, false, false)));
      }
      const terminal: Plan[] = [];
      await evaluate(trials, false, (p, verified) => {
        const state = verified.steps.at(-1)!;
        if (state.contact === 'air' || hit(state.position)) terminal.push(p);
        else push(p, state.position, verified.cost, state);
      });
      if (terminal.length) await evaluate(terminal, true);
    }
    stats.limited ||= queue.length > 0;
  }
  await explore([], search.expansions);
  if (!search.best() && query.interaction) {
    for (const layout of layoutIdeas(input, query, search.movable)) {
      await checkpoint();
      stats.layouts++;
      await explore(layout, Math.min(8, search.expansions));
    }
  }
  const best = search.best();
  if (best && origins.some((s) => s.id === best.plan.start)) {
    const { plan } = best;
    const trials: Plan[] = [];
    for (let i = 0; i < plan.actions.length && trials.length < 12; i++) {
      const a = plan.actions[i];
      if (a.mode === 'walk')
        trials.push({ ...plan, actions: plan.actions.with(i, walk(a.to, !a.dash)) });
      if (i > 0)
        trials.push({ ...plan, actions: plan.actions.toSpliced(i - 1, 2, walk(a.to, true)) });
    }
    await evaluate(trials, true);
  }
  return closest?.plan;
}
