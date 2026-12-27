import type { Vec3 } from '#@/src/geometry.ts';
import { vector } from '#@/src/model/placement.ts';
import {
  planFromRoute,
  toRoute,
  type Execution,
  type Motion,
  type Plan,
} from '#@/src/model/plan.ts';
import type { Route } from '#@/src/route.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';

type Complete = Extract<Route, { status: 'complete' }>;
export type Ruling =
  | { status: 'valid'; route: Complete; plan: Plan; supportBoxes: RouteResult['supportBoxes'] }
  | Exclude<Execution, { status: 'valid' }>;

// In-process window adapters forward the route but can omit RouteResult.plan.
// Keep its controls only as long as that exact playback is live. A lookup does
// not establish feasibility, even when the source and destination look equal.
const controls = new WeakMap<object, Plan>();

export function replayScene(
  motion: Motion,
  query: RouteQuery,
  proposal: Complete,
  evidence: unknown[],
): Ruling {
  const proof = replay(motion, query, proposal);
  if (proof.status === 'valid' || evidence.length !== 1) return proof;
  // Retiming a dense playback can split a single supported step into separate
  // commands. Only a full single window can supply alternative root controls.
  const item = evidence[0];
  if (
    !item ||
    typeof item !== 'object' ||
    !('route' in item) ||
    !item.route ||
    typeof item.route !== 'object'
  )
    return proof;
  const plan = controls.get(item.route);
  if (!plan || plan.start !== proposal.start) return proof;
  return executePlan(motion, query, proposal, { ...plan, actions: plan.actions.slice() });
}

// Search owns the unpriced controls. Only the model can supply the physical
// trajectory, resource clock and cost for the chosen sequence.
export function replay(
  motion: Motion,
  query: RouteQuery,
  proposal: Complete,
  rejectWalkPoint?: (point: Vec3) => void,
): Ruling {
  const plan = planFromRoute(proposal);
  if (!plan) return { status: 'unsupported', reason: 'incomplete-plan', index: 0 };
  // The TS planner records walk origins at navigation heights. Resolve them in
  // one batch after checking the original schedule's continuity. Flight aims
  // and device entries remain authored. Use the same joint box layout.
  const walks = plan.actions.filter((a) => a.mode === 'walk' && a.from);
  const denied: Vec3[] = [];
  if (walks.length) {
    const contacts = motion.contacts(
      walks.map((a) => a.from!),
      plan.placements,
    );
    for (const [i, contact] of contacts.entries()) {
      if ('feet' in contact) walks[i].from = contact.feet;
      else if (rejectWalkPoint && (contact.reason === 'collision' || contact.reason === 'support'))
        denied.push(walks[i].from!);
    }
  }
  const proof = executePlan(motion, query, proposal, plan);
  if (
    rejectWalkPoint &&
    proof.status === 'rejected' &&
    plan.actions.every((a) => a.mode === 'walk') &&
    (proof.reason === 'collision' || proof.reason === 'support' || proof.reason === 'step')
  ) {
    // Both ends may stand even when the chord is blocked. Steer the next
    // proposal away from its middle without claiming a contact there.
    const failed = plan.actions[proof.index];
    const from = failed?.from;
    if (from) denied.push(vector((axis) => (from[axis] + failed.to[axis]) / 2));
    for (const point of denied) rejectWalkPoint(point);
  }
  return proof;
}

function executePlan(motion: Motion, query: RouteQuery, proposal: Complete, plan: Plan): Ruling {
  const execute = () => motion.execute([{ query, plan }])[0];
  let outcome = execute();
  // The first supported hit can precede a window boundary. The model reports
  // the action that reached it. Index zero can also mean the arrival itself.
  if (outcome.status === 'rejected' && outcome.reason === 'after-goal') {
    if (outcome.index + 1 < plan.actions.length) {
      plan.actions.length = outcome.index + 1;
      outcome = execute();
    }
    if (outcome.status === 'rejected' && outcome.reason === 'after-goal' && outcome.index === 0) {
      plan.actions.length = 0;
      outcome = execute();
    }
  }
  if (outcome.status === 'error')
    throw new Error(`Motion execution failed at action ${outcome.index}: ${outcome.reason}`);
  if (outcome.status !== 'valid') return outcome;
  const route = toRoute(outcome);
  controls.set(route, plan);
  if (proposal.search) route.search = proposal.search;
  if (proposal.locomotion) {
    const { initial, dash, search } = proposal.locomotion;
    const state = outcome.steps.at(-1)?.state;
    route.locomotion = {
      initial,
      final: state?.energy ?? initial,
      minimum: state?.minimum ?? initial,
      ...(dash && { dash, dashes: state?.dashCount ?? 0 }),
      ...(search && { search }),
    };
  }
  return { status: 'valid', route, plan, supportBoxes: outcome.supportBoxes };
}
