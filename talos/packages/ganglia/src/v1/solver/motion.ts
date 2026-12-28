import type { Vec3 } from '#@/src/geometry.ts';
import { vector } from '#@/src/model/placement.ts';
import {
  planFromRoute,
  toRoute,
  type Execution,
  type Motion,
  type Plan,
} from '#@/src/model/plan.ts';
import type { GroundArrival, Route } from '#@/src/route.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';
import { blockedWalk, recover, type Recovery } from '#@/src/v1/solver/physical/recovery.ts';

type Complete = Extract<Route, { status: 'complete' }>;
export type Ruling =
  | {
      status: 'valid';
      route: Complete;
      plan: Plan;
      supportBoxes: RouteResult['supportBoxes'];
      repaired?: boolean;
    }
  | Exclude<Execution, { status: 'valid' }>;

// In-process window adapters forward the route but can omit RouteResult.plan.
// Keep its controls only as long as that exact playback is live. A lookup does
// not establish feasibility, even when the source and destination look equal.
const controls = new WeakMap<object, Plan>();

const atStart = (point: Vec3, start: GroundArrival) =>
  Math.hypot(point[0] - start.position[0], point[2] - start.position[2]) <= 1e-6;

// A device port and the arrival can use different clearances above the
// same foot contact. Try the device directly from the resolved start. The
// model still checks the trigger, flight or ascent, and every later action.
function startOnDevice(motion: Motion, start: GroundArrival, plan: Plan) {
  const [first, next] = plan.actions;
  const entry = first?.mode === 'walk' ? next : first;
  if (!entry?.from || (entry.mode !== 'launch' && entry.mode !== 'rope')) return;
  if (!atStart(entry.from, start) || (first.from && !atStart(first.from, start))) return;
  const [contact] = motion.contacts([start], plan.placements);
  if (!('feet' in contact) || Math.abs(contact.feet[1] - entry.from[1]) > 0.01) return;
  if (entry !== first) plan.actions.shift();
  entry.from = contact.feet;
}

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
  recovery?: Recovery,
): Ruling {
  const plan = planFromRoute(proposal);
  if (!plan) return { status: 'unsupported', reason: 'incomplete-plan', index: 0 };
  const start = query.starts.find((s) => s.id === plan.start);
  if (start) startOnDevice(motion, start, plan);
  // The TS planner records walk origins at navigation heights. Resolve them in
  // one batch after checking the original schedule's continuity.
  const walks = plan.actions.filter((a) => a.mode === 'walk' && a.from);
  const denied: Vec3[] = [];
  if (walks.length) {
    const contacts = motion.contacts(
      // Only the first chord may inherit the arrival's settling band.
      walks.map((a) =>
        a === plan.actions[0] && start && atStart(a.from!, start) ? start : a.from!,
      ),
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
    blockedWalk(plan, proof)
  ) {
    // Both ends may stand even when the chord is blocked. Steer the next
    // proposal away from its middle without claiming a contact there.
    const failed = plan.actions[proof.index];
    const from = failed?.from;
    if (from) denied.push(vector((axis) => (from[axis] + failed.to[axis]) / 2));
    for (const point of denied) rejectWalkPoint(point);
  }
  if (recovery && proof.status === 'rejected') {
    const answer = recover(recovery, plan, proof, (trial) =>
      executePlan(motion, query, proposal, trial),
    );
    if (answer) return { ...answer, repaired: true };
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
