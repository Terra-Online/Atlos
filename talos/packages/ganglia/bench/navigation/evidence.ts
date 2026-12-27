import type { buildNavigation, NavigationSetup } from '#@/bench/navigation/workload.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';

export type Execution =
  | { status: 'valid'; cost: number }
  | { status: 'rejected' | 'missing-input' | 'unsupported' | 'error' | 'unassessed' };

type Origin = { source: string; reference: string };
type Candidate<Plan> = Origin & { plan: Plan };
type Proof = string | undefined;

export function checkedExecution(result: Execution): Execution {
  if (result.status === 'valid' && (!Number.isFinite(result.cost) || result.cost < 0))
    return { status: 'error' };
  return result;
}

/** Bind the verifier to the scenario's world and rules. Only its whole-plan
 * execution can supply a reference time, including the selected start cost. */
export async function assessReachability<Plan>(
  query: RouteQuery,
  candidates: readonly Candidate<Plan>[],
  verify: (query: RouteQuery, plan: Plan) => Execution | Promise<Execution>,
  proveImpossible?: (query: RouteQuery) => Proof | Promise<Proof>,
) {
  const checks = [];
  let best: (Origin & { cost: number }) | undefined;
  for (const { source, reference, plan } of candidates) {
    const execution = checkedExecution(await verify(query, plan));
    checks.push({ source, reference, execution });
    if (execution.status === 'valid' && (!best || execution.cost < best.cost))
      best = { source, reference, cost: execution.cost };
  }
  // Rejecting every submitted plan is not an impossibility proof.
  const proof = await proveImpossible?.(query);
  if (proof?.trim()) {
    if (best) throw new Error('Impossibility proof conflicts with a verified plan');
    return { status: 'proven-unreachable' as const, proof, checks };
  }
  return best
    ? { status: 'known-reachable' as const, reference: best, checks }
    : { status: 'unknown' as const, checks };
}

/** The open-world population is fixed at sampling time. An independent witness
 * may also admit a request to the known-reachable denominator. Keep both sets
 * and the evidence out of the suite passed to the benchmark runner. */
export async function groupNavigation<Plan>(
  workload: Awaited<ReturnType<typeof buildNavigation>>,
  evidence?: {
    candidates: ReadonlyMap<string, readonly Candidate<Plan>[]>;
    verify: (
      setup: NavigationSetup,
      query: RouteQuery,
      plan: Plan,
    ) => Execution | Promise<Execution>;
    proveImpossible?: (setup: NavigationSetup, query: RouteQuery) => Proof | Promise<Proof>;
  },
) {
  const openWorld: string[] = [],
    knownReachable: string[] = [];
  const assessments: Record<string, Awaited<ReturnType<typeof assessReachability>>> = {};
  for (const { setup, cases } of workload.suite.scenarios) {
    for (const { id, query } of cases) {
      if (workload.strata[id].sample === 'open-world') openWorld.push(id);
      const assessment = evidence
        ? await assessReachability(
            query,
            evidence.candidates.get(id) ?? [],
            (request, plan) => evidence.verify(setup, request, plan),
            (request) => evidence.proveImpossible?.(setup, request),
          )
        : { status: 'unknown' as const, checks: [] };
      assessments[id] = assessment;
      if (assessment.status === 'known-reachable') knownReachable.push(id);
    }
  }
  return { openWorld, knownReachable, assessments };
}
