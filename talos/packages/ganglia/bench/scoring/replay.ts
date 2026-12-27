import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { assessReachability, checkedExecution } from '#@/bench/navigation/evidence.ts';
import { classify } from '#@/bench/outcome.ts';
import { routeQuerySchema } from '#@/bench/query-schema.ts';
import { canonicalJson } from '#@/bench/reporting/json.ts';
import {
  scoreAttempt,
  withinBudget,
  type Attempt,
  type Budget,
  type Delivery,
} from '#@/bench/scoring/score.ts';
import type { Case } from '#@/bench/suite.ts';
import type { prepareMotion, Execution, Plan, Request } from '#@/src/model/native.ts';
import { planFromRoute } from '#@/src/model/plan.ts';
import { sha256 } from '#@/src/scene-pack.ts';
import type { RouteResult } from '#@/src/solver/contract.ts';

export interface Motion {
  binding: ReturnType<typeof prepareMotion>['binding'];
  execute(requests: readonly Request[]): readonly Execution[] | Promise<readonly Execution[]>;
}
export interface Publication {
  atMs: number;
  result: RouteResult;
}

const digest = (value: unknown) => sha256(Buffer.from(canonicalJson(value)));
const point = routeQuerySchema.shape.goal;
const pair = z.tuple([z.number(), z.number()]);
const controls = z.strictObject({
  from: point.optional(),
  to: point,
  sprint: z.boolean(),
  dash: z.boolean(),
});
const flight = controls.extend({
  takeoff: z.enum(['run', 'sprint']).optional(),
  boost: z.string().min(1).optional(),
});
const planSchema: z.ZodType<Plan> = z.strictObject({
  start: z.string().min(1),
  placements: z.array(z.strictObject({ device: z.string().min(1), position: point })).optional(),
  actions: z.array(
    z.discriminatedUnion('mode', [
      controls.extend({ mode: z.literal('walk') }),
      controls.extend({ mode: z.enum(['rope', 'launch', 'ride']), connection: z.string().min(1) }),
      flight.extend({
        mode: z.enum(['jump', 'drop']),
        control: z
          .union([
            z.strictObject({ horizontalSplit: z.number() }),
            z.strictObject({ horizontalWaypoint: pair }),
          ])
          .optional(),
      }),
      flight.extend({
        mode: z.literal('run-off'),
        control: z
          .strictObject({
            exit: pair,
            speedFraction: z.number(),
            terminal: z.enum(['average', 'balanced', 'fast']),
          })
          .optional(),
      }),
    ]),
  ),
});
const entry = z.strictObject({
  id: z.string().min(1),
  request: z.string(),
  cost: z.number().nonnegative(),
  plan: planSchema,
});
const evidence = z.strictObject({ binding: z.json(), entries: z.array(entry) });
const verdict = (result: Execution) =>
  checkedExecution(
    result.status === 'valid'
      ? { status: 'valid', cost: result.cost }
      : { status: result.status === 'missing' ? 'missing-input' : result.status },
  );

/** A reference is a replayable witness, never a trusted scalar. Snapshot it
 * before dispatch so discoveries can change only the following evaluation. */
export async function prepareScoring(
  world: { scene: string; source: unknown; inputs?: Record<string, string> },
  cases: readonly Case[],
  motion: Motion,
  budget: Budget,
  frozen?: unknown,
) {
  const binding = z.json().parse({ ...world, model: motion.binding });
  const queries = new Map(cases.map(({ id, query }) => [id, query]));
  if (queries.size !== cases.length) throw new Error('Duplicate scoring request');
  const reference = frozen === undefined ? { binding, entries: [] } : evidence.parse(frozen);
  if (!isDeepStrictEqual(binding, reference.binding))
    throw new Error('Reference world or model binding mismatch');
  const baseline = new Map(reference.entries.map((e) => [e.id, e]));
  if (baseline.size !== reference.entries.length) throw new Error('Duplicate reference evidence');
  for (const { id, request, plan, cost } of reference.entries) {
    const query = queries.get(id);
    if (!query || request !== digest(query)) throw new Error('Reference request mismatch: ' + id);
    const [outcome] = await motion.execute([{ query, plan }]);
    if (outcome?.status !== 'valid' || outcome.cost !== cost)
      throw new Error('Invalid reference evidence: ' + id);
  }
  const next = new Map(baseline);
  function retain(id: string, plan: Plan, cost: number) {
    if (cost < (next.get(id)?.cost ?? Infinity))
      next.set(id, { id, request: digest(queries.get(id)), plan, cost });
  }
  type Navigation = Parameters<typeof assessReachability<Plan>>;
  return {
    binding,
    referenceDigest: digest(reference),
    nextReference: () => structuredClone({ binding, entries: [...next.values()] }),
    async assess(id: string, candidates: Navigation[1], proveImpossible?: Navigation[3]) {
      const query = queries.get(id);
      if (!query) throw new Error('Unknown navigation request: ' + id);
      const { checks: _, ...decision } = await assessReachability(
        query,
        candidates,
        async (query, input) => {
          const plan = planSchema.parse(input);
          const execution = verdict((await motion.execute([{ query, plan }]))[0]);
          if (execution.status === 'valid') retain(id, plan, execution.cost);
          return execution;
        },
        proveImpossible,
      );
      const witness = baseline.get(id);
      if (!witness) return decision;
      if (decision.status === 'proven-unreachable')
        throw new Error('Proof contradicts frozen evidence');
      if (decision.status === 'known-reachable' && decision.reference.cost <= witness.cost)
        return decision;
      // Frozen entries passed whole-plan execution above. Keep this group
      // fixed even when the current run later discovers a cheaper route.
      return {
        status: 'known-reachable' as const,
        reference: { source: 'frozen', reference: digest(witness), cost: witness.cost },
      };
    },
    async evaluate(attempt: Attempt, publications: readonly Publication[]) {
      const { id } = attempt;
      const query = queries.get(id);
      if (!query) throw new Error('Unknown scoring request: ' + id);
      const deliveries: Delivery[] = [];
      const pending: (Delivery & { plan: Plan })[] = [];
      const seen = new Map<string, Delivery>();
      let terminal: Delivery | undefined;
      for (const { result, atMs } of publications) {
        terminal = undefined;
        if (classify(result) !== 'success' || result.route.status !== 'complete') continue;
        if (!withinBudget(atMs, budget, attempt.wallMs)) {
          deliveries.push({ atMs, execution: { status: 'unassessed' } });
          continue;
        }
        const parsed = planSchema.safeParse(result.plan ?? planFromRoute(result.route));
        if (!parsed.success) {
          terminal = {
            atMs,
            execution: { status: 'unsupported' },
            reason: 'missing or unsupported controls',
          };
          deliveries.push(terminal);
          continue;
        }
        const plan = parsed.data;
        if (plan.start !== result.route.start) {
          terminal = { atMs, execution: { status: 'rejected' }, reason: 'arrival mismatch' };
          deliveries.push(terminal);
          continue;
        }
        // The terminal reply often repeats an earlier event. Replay each set
        // of decisions once, retaining its earliest observed publication.
        const key = canonicalJson(plan);
        terminal = seen.get(key);
        if (terminal) continue;
        const delivery = { atMs, plan, execution: { status: 'unassessed' as const } };
        terminal = delivery;
        seen.set(key, delivery);
        deliveries.push(delivery);
        pending.push(delivery);
      }
      if (pending.length) {
        try {
          const results = await motion.execute(pending.map(({ plan }) => ({ query, plan })));
          if (results.length !== pending.length) throw new Error('Missing execution verdict');
          for (const [i, result] of results.entries()) {
            pending[i].execution = verdict(result);
            if (result.status !== 'valid') pending[i].reason = `${result.index}: ${result.reason}`;
          }
        } catch (error) {
          for (const d of pending) {
            d.execution = { status: 'error' };
            d.reason = String(error);
          }
        }
      }
      const row = scoreAttempt(
        budget,
        { ...attempt, reference: baseline.get(id)?.cost },
        deliveries,
      );
      const best = row.improvements.at(-1);
      if (best && attempt.reachability?.status !== 'proven-unreachable') {
        const witness = pending.find(
          ({ atMs, execution }) =>
            atMs === best.atMs && execution.status === 'valid' && execution.cost === best.cost,
        )!;
        retain(id, witness.plan, best.cost);
      }
      return { ...row, terminal: terminal?.execution };
    },
  };
}
