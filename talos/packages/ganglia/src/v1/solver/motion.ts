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

// Search owns the unpriced controls. Only the model can supply the physical
// trajectory, resource clock and cost for the chosen sequence.
export function replay(motion: Motion, query: RouteQuery, proposal: Complete): Ruling {
  const plan = planFromRoute(proposal);
  if (!plan) return { status: 'unsupported', reason: 'incomplete-plan', index: 0 };
  // The TS planner records walk origins at navigation heights. Resolve them in
  // one batch after checking the original schedule's continuity. Flight aims
  // and device entries remain authored. Use the same joint box layout.
  const walks = plan.actions.filter((a) => a.mode === 'walk' && a.from);
  if (walks.length) {
    const contacts = motion.contacts(
      walks.map((a) => a.from!),
      plan.placements,
    );
    for (const [i, contact] of contacts.entries())
      if ('feet' in contact) walks[i].from = contact.feet;
  }
  const [outcome] = motion.execute([{ query, plan }]);
  if (outcome.status === 'error')
    throw new Error(`Motion execution failed at action ${outcome.index}: ${outcome.reason}`);
  if (outcome.status !== 'valid') return outcome;
  const route = toRoute(outcome);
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
