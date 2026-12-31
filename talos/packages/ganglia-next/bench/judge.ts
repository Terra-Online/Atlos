import { MissingBlock } from '@opendfieldmap/ganglia-data/loader';
import { tileKey } from '@opendfieldmap/ganglia-data/scene-pack';

import { message } from '#@/bench/ipc.ts';
import type { Trial } from '#@/bench/runner.ts';
import { evidence, exercises, type Evidence } from '#@/bench/tasks/mechanisms.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { planWindow, deviceFacts } from '#@/src/data/window.ts';
import { type World, WindowLimit } from '#@/src/data/world.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { Execution, PhysicalInput, Plan, Rules } from '#@/src/kernel/types.ts';
import { planSchema } from '#@/src/schema.ts';
import { snapshot } from '#@/src/solver.ts';

export type Judge = (task: Task, plan: Plan) => Promise<Execution>;
const reject = (reason: string): Execution => ({ status: 'rejected', index: 0, reason });
export function checked(replay: Judge): Judge {
  return async (task, raw) => {
    const parsed = planSchema.safeParse(raw);
    if (!parsed.success) return reject('control');
    const plan = parsed.data;
    const origin = task.query.starts.find((s) => s.id === plan.start);
    if (!origin || origin.state !== 'available') return reject('start');
    if (
      plan.placements?.some(
        (p) => task.conditions?.movable && !task.conditions.movable.includes(p.device),
      )
    )
      return reject('placement');
    if (task.unavailable) return { status: 'missing', index: 0, reason: task.unavailable.reason };
    try {
      const result = await replay(task, plan);
      if (result.status === 'valid' && (!Number.isFinite(result.cost) || result.cost < origin.cost))
        throw new Error('Invalid clock');
      return result;
    } catch (e) {
      if (e instanceof WindowLimit || e instanceof MissingBlock)
        return { status: 'missing', reason: e.message, index: 0 };
      return { status: 'error', reason: message(e), index: 0 };
    }
  };
}

export async function referee(world: World, rules: Rules): Promise<Judge> {
  const boxes = (await deviceFacts(world))?.followingSupports;
  let last: { key: string; model: ReturnType<typeof prepareMotion> } | undefined;
  return checked(async ({ query, conditions = {} }, plan) => {
    const request = { query, plan };
    const window = planWindow(world, request, boxes);
    if (!window.tiles.some(world.contains))
      return { status: 'missing', reason: 'source-missing', index: 0 };
    const key = JSON.stringify([window.tiles.map(tileKey), conditions]);
    if (last?.key !== key) {
      last = undefined;
      const model = await world.withWindow(window, (p: PhysicalInput) =>
        prepareMotion(snapshot(p, conditions), rules),
      );
      last = { key, model };
    }
    return last.model.execute([request])[0];
  });
}

export type Ruling = { ms: number } & (
  | { status: 'valid'; cost: number; start: string }
  | Exclude<Execution, { status: 'valid' }>
);
export interface RecordOfTrial extends Omit<Trial, 'deliveries'> {
  deliveries: Ruling[];
  late: number;
  verifyMs: number;
  best?: { ms: number; cost: number; start: string; proof: Evidence };
  exercised?: Record<string, boolean | null>;
}
export async function adjudicate(task: Task, trial: Trial, budgetMs: number, judge: Judge) {
  const started = performance.now();
  const { deliveries, ...terminal } = trial;
  const record: RecordOfTrial = { ...terminal, deliveries: [], late: 0, verifyMs: 0 };
  let bestPlan: Plan | undefined;
  for (const { ms, plan } of deliveries) {
    if (ms > budgetMs) {
      record.late++;
      continue;
    }
    const outcome = await judge(task, plan);
    if (outcome.status !== 'valid') {
      record.deliveries.push({ ms, ...outcome });
      continue;
    }
    const {
      cost,
      arrival: { id: start },
    } = outcome;
    record.deliveries.push({ ms, status: 'valid', cost, start });
    if (!record.best || cost < record.best.cost) {
      record.best = { ms, cost, start, proof: evidence(outcome) };
      bestPlan = plan;
    }
  }
  if (task.mechanism) record.exercised = exercises(task, record.best?.proof);
  record.verifyMs = performance.now() - started;
  return { record, bestPlan };
}
