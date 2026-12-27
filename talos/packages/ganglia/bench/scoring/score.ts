import { checkedExecution, type Execution } from '#@/bench/navigation/evidence.ts';
import type { Status } from '#@/bench/outcome.ts';

export interface Budget {
  cutoffMs: number;
  epsilon: number;
}

export type Reachability =
  | { status: 'known-reachable'; reference: { source: string; reference: string; cost: number } }
  | { status: 'proven-unreachable'; proof: string }
  | { status: 'unknown' };

export type Attempt = {
  id: string;
  partial?: boolean;
  reason?: string;
  reachability?: Reachability;
} & (
  | { search: Status; wallMs: number; cancellationMs?: number; missingInput?: boolean }
  | { search: 'not-run'; wallMs: null; missingInput: boolean; cancellationMs?: never }
);

export interface Delivery {
  atMs: number;
  execution: Execution;
  reason?: string;
}

export const withinBudget = (atMs: number, { cutoffMs }: Budget, wallMs: number | null) =>
  wallMs !== null && atMs <= cutoffMs && atMs <= wallMs;
export const meetsQuality = (cost: number, reference: number | undefined, epsilon: number) =>
  reference !== undefined && cost <= (1 + epsilon) * reference;

/** A valid publication stays delivered even if the worker later times out.
 * Keep the improving frontier only. These times come from the receiving process. */
export function scoreAttempt(
  budget: Budget,
  attempt: Attempt & { reference?: number },
  deliveries: readonly Delivery[],
) {
  const { reference, wallMs } = attempt;
  const { cutoffMs, epsilon } = budget;
  if (
    !Number.isSafeInteger(cutoffMs) ||
    cutoffMs <= 0 ||
    !Number.isFinite(epsilon) ||
    epsilon < 0 ||
    (wallMs !== null && (!Number.isFinite(wallMs) || wallMs < 0)) ||
    (reference !== undefined && (!Number.isFinite(reference) || reference < 0))
  )
    throw new Error('Invalid scoring inputs');
  const improvements: { atMs: number; cost: number }[] = [];
  const verdicts = {
    valid: 0,
    rejected: 0,
    'missing-input': 0,
    unsupported: 0,
    error: 0,
    unassessed: 0,
  };
  const reasons: Partial<Record<Execution['status'], string>> = {};
  let previous = 0,
    late = 0;
  let firstQualityMs: number | null = null;
  for (const { atMs, execution, reason } of deliveries) {
    if (!Number.isFinite(atMs) || atMs < previous)
      throw new Error('Expected ordered delivery times');
    previous = atMs;
    if (!withinBudget(atMs, budget, wallMs)) {
      late++;
      continue;
    }
    const result = checkedExecution(execution);
    verdicts[result.status]++;
    if (reason) reasons[result.status] ??= reason;
    if (result.status !== 'valid' || result.cost >= (improvements.at(-1)?.cost ?? Infinity))
      continue;
    improvements.push({ atMs, cost: result.cost });
    if (meetsQuality(result.cost, reference, epsilon)) firstQualityMs ??= atMs;
  }
  return {
    ...attempt,
    improvements,
    firstValidMs: improvements[0]?.atMs ?? null,
    firstQualityMs,
    verdicts,
    reasons,
    late,
  };
}

export type Score = ReturnType<typeof scoreAttempt>;

function distribution(times: number[]) {
  times.sort((a, b) => a - b);
  const percentile = (fraction: number) => times[Math.ceil(fraction * times.length) - 1] ?? null;
  return {
    count: times.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: percentile(1),
  };
}

const rate = (count: number, total: number) => (total ? count / total : null);

export function deadlines(cutoffMs: number) {
  return [...[100, 500, 1000, 5000, 30000, 60000].filter((t) => t < cutoffMs), cutoffMs];
}

/** A short run has no observations beyond its own budget. Every point in
 * this curve is a prefix of one run, including the run's actual cutoff. */
export function summarizeScores({ cutoffMs, epsilon }: Budget, rows: readonly Score[]) {
  const count = rows.length;
  if (!count || new Set(rows.map((row) => row.id)).size !== count)
    throw new Error('Empty or duplicate scoring population');
  const references = rows.filter((row) => row.reference !== undefined);
  const reachable = rows.filter(
    (row) => row.reachability?.status === 'known-reachable' || row.reference !== undefined,
  );
  const unreachable = rows.filter((row) => row.reachability?.status === 'proven-unreachable');
  const measured = rows.flatMap((row) => row.wallMs ?? []);
  if (reachable.some((row) => row.reachability?.status === 'proven-unreachable'))
    throw new Error('Conflicting reachability evidence');
  return {
    strategy: 'single-run-prefixes' as const,
    cutoffMs,
    epsilon,
    requested: count,
    references: references.length,
    referenceCoverage: references.length / count,
    reachable: reachable.length,
    unreachable: unreachable.length,
    invalid: rows.filter((row) => row.verdicts.rejected).length,
    missingInput: rows.filter((row) => row.missingInput || row.verdicts['missing-input']).length,
    aborted: rows.filter((row) => row.reason === 'aborted').length,
    undecided: rows.filter(({ verdicts: v }) => v.unsupported || v.unassessed || v.error).length,
    firstValidMs: distribution(rows.flatMap((row) => row.firstValidMs ?? [])),
    firstQualityMs: distribution(rows.flatMap((row) => row.firstQualityMs ?? [])),
    cancellationMs: distribution(rows.flatMap((row) => row.cancellationMs ?? [])),
    latencyMs: distribution(measured),
    hotLatencyMs: distribution(measured.slice(1)),
    curve: deadlines(cutoffMs).map((deadlineMs) => {
      const complete = (row: Score) => row.firstValidMs !== null && row.firstValidMs <= deadlineMs;
      const good = references.filter(
        (row) => row.firstQualityMs !== null && row.firstQualityMs <= deadlineMs,
      ).length;
      return {
        deadlineMs,
        completion: rows.filter(complete).length / count,
        quality: rate(good, references.length),
        reachableCompletion: rate(reachable.filter(complete).length, reachable.length),
        falseAcceptance: rate(unreachable.filter(complete).length, unreachable.length),
      };
    }),
  };
}
