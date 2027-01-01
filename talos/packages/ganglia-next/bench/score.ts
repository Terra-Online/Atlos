import { dispatched, type Series, type TrialRow } from '#@/bench/experiment.ts';
import { digest } from '#@/bench/io.ts';
import type { Ruling } from '#@/bench/judge.ts';
import { checkBinding, type Library } from '#@/bench/reference.ts';

export function distribution(values: number[]) {
  if (!values.length) return null;
  const ordered = values.toSorted((a, b) => a - b);
  const quantile = (p: number) => ordered[Math.ceil(p * ordered.length) - 1];
  return {
    count: values.length,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    median: quantile(0.5),
    p95: quantile(0.95),
    max: ordered.at(-1)!,
  };
}
type Valid = Extract<Ruling, { status: 'valid' }>;
export function at(row: TrialRow, ms: number, bks?: number, epsilon = 0.1) {
  let first: Valid | undefined, best: Valid | undefined, qualified: Valid | undefined;
  if (dispatched(row)) {
    for (const d of row.deliveries) {
      if (d.ms > ms || d.status !== 'valid') continue;
      if (!first || d.ms < first.ms) first = d;
      if (!best || d.cost < best.cost) best = d;
      if (bks !== undefined && d.cost <= bks * (1 + epsilon) && (!qualified || d.ms < qualified.ms))
        qualified = d;
    }
  }
  return { first, best, qualified, bks };
}
const ratio = (x: number, n: number) => (n ? x / n : null);
function summarize(rows: TrialRow[], library: Library | undefined, ms: number, epsilon: number) {
  const data = rows.map((t) => at(t, ms, library?.entries[t.key]?.cost, epsilon));
  const solved = data.filter((d) => d.best).length;
  const covered = data.filter((d) => d.bks !== undefined).length;
  const qualified = data.filter((d) => d.qualified).length;
  return {
    ms,
    total: rows.length,
    solved,
    completion: ratio(solved, rows.length),
    covered,
    coverage: ratio(covered, rows.length),
    qualified,
    quality: ratio(qualified, covered),
    unreferencedSolved: data.filter((d) => d.best && d.bks === undefined).length,
    newBest: data.filter((d) => d.best && d.bks !== undefined && d.best.cost < d.bks).length,
    firstMs: distribution(data.flatMap((d) => (d.first ? [d.first.ms] : []))),
    qualifiedMs: distribution(data.flatMap((d) => (d.qualified ? [d.qualified.ms] : []))),
    cost: distribution(data.flatMap((d) => (d.best ? [d.best.cost] : []))),
    improvement: distribution(
      data.flatMap((d) => (d.first && d.best ? [d.first.cost - d.best.cost] : [])),
    ),
  };
}
function tally(labels: string[]) {
  return Object.fromEntries(
    [...Map.groupBy(labels, (l) => l)].map(([key, values]) => [key, values.length]),
  );
}
function validate(report: Series, library?: Library) {
  const { settings, rows } = report;
  if (library) checkBinding(settings.binding, library);
  if (
    settings.kind === 'reference' ||
    !rows.length ||
    rows.length !== new Set(rows.map((r) => r.id)).size ||
    digest(rows.map((t) => [t.id, t.key, t.group, t.mechanism, t.unavailable])) !== settings.order
  )
    throw new Error('Incomplete or incompatible trial ledger');
  if (!(settings.budgetMs > 0 && Number.isFinite(settings.budgetMs)))
    throw new Error('Invalid time budget');
  for (const row of rows)
    if (dispatched(row)) {
      for (const d of row.deliveries)
        if (
          !Number.isFinite(d.ms) ||
          d.ms < 0 ||
          d.ms > settings.budgetMs ||
          (d.status === 'valid' && (!Number.isFinite(d.cost) || d.cost < 0))
        )
          throw new Error('Invalid delivery ' + row.id);
      const best = at(row, settings.budgetMs).best;
      if (
        row.best?.cost !== best?.cost ||
        row.best?.ms !== best?.ms ||
        row.best?.start !== best?.start
      )
        throw new Error('Inconsistent candidate summary ' + row.id);
    }
}
export function score(report: Series, library?: Library, epsilon = 0.1) {
  if (!Number.isFinite(epsilon) || epsilon < 0) throw new Error('Invalid quality tolerance');
  validate(report, library);
  const budget = report.settings.budgetMs;
  const rows = report.rows.filter((t) => !t.mechanism?.negative);
  const controls = report.rows.filter((t) => t.mechanism?.negative);
  const cuts = [
    ...new Set([100, 500, 1000, 5000, 30000, 60000, budget].filter((t) => t <= budget)),
  ].sort((a, b) => a - b);
  const trials = report.rows.filter(dispatched);
  const groups = new Map<string, TrialRow[]>();
  for (const row of rows) {
    const labels = Object.entries(row.group).map(([k, v]) => k + '=' + v);
    if (library) labels.push('evidence=' + (library.entries[row.key] ? 'reachable' : 'unknown'));
    for (const label of labels) {
      let items = groups.get(label);
      if (!items) {
        items = [];
        groups.set(label, items);
      }
      items.push(row);
    }
  }
  const assertions = trials.flatMap((t) =>
    Object.entries(t.exercised ?? {}).map(
      ([name, hit]) => name + '=' + (hit === null ? 'unjudged' : hit ? 'used' : 'missed'),
    ),
  );
  const workerMs = trials.reduce((sum, t) => sum + t.elapsedMs, 0);
  return {
    frozen: library?.id ?? null,
    epsilon,
    settings: report.settings,
    variant: report.solver,
    indexId: report.indexId,
    curve: cuts.map((ms) => summarize(rows, library, ms, epsilon)),
    groups: Object.fromEntries(
      [...groups].map(([name, items]) => [name, summarize(items, library, budget, epsilon)]),
    ),
    terminal: tally(report.rows.map((t) => t.status)),
    rulings: tally(
      trials.flatMap((t) =>
        t.deliveries.map((d) => (d.status === 'valid' ? 'valid' : d.status + '/' + d.reason)),
      ),
    ),
    late: trials.reduce((n, t) => n + t.late, 0),
    partial: trials.filter((t) => t.partial).length,
    exercises: tally(assertions),
    controls: controls.map((t) => ({
      id: t.id,
      kind: t.mechanism?.negative,
      evidence: t.mechanism?.controlEvidence,
      status: !dispatched(t)
        ? 'unjudged'
        : t.best
          ? 'false-accept'
          : t.status === 'empty' && t.mechanism?.controlEvidence
            ? 'withheld'
            : t.deliveries.some((d) => d.status === 'rejected')
              ? 'rejected-plan'
              : 'unjudged',
    })),
    resources: {
      loads: report.loads,
      wallMs: report.wallMs,
      workerMs,
      throughput: ratio(trials.length * 1000, workerMs),
      elapsed: distribution(trials.map((t) => t.elapsedMs)),
      tail: distribution(trials.map((t) => t.tailMs)),
      replay: distribution(trials.map((t) => t.verifyMs)),
      rss: distribution(trials.flatMap((t) => (t.usage ? [t.usage.rss] : []))),
      peak: distribution(trials.flatMap((t) => (t.usage ? [t.usage.peak] : []))),
      forced: trials.filter((t) => t.forced).length,
    },
  };
}

// A participant can publish before replay fails. Its terminal status
// alone cannot tell whether the measurement can be used.
export function failed(
  summary: Pick<ReturnType<typeof score>, 'terminal' | 'rulings' | 'controls'>,
) {
  return Boolean(
    summary.terminal.error ||
    summary.terminal['preparation-failed'] ||
    Object.keys(summary.rulings).some((key) => key.startsWith('error/')) ||
    summary.controls.some((c) => c.status === 'false-accept'),
  );
}

export function compare(a: Series, b: Series, library?: Library) {
  if (failed(score(a, library)) || failed(score(b, library)))
    throw new Error('Cannot compare failed experiments');
  if (
    digest(a.settings) !== digest(b.settings) ||
    a.frozen !== b.frozen ||
    a.frozen !== library?.id
  )
    throw new Error(
      'Incompatible comparison. Check data, protocol, budget, references, hardware and order.',
    );
  const gained: string[] = [],
    lost: string[] = [],
    ratios: number[] = [],
    firstDelta: number[] = [];
  let common = 0;
  for (const [i, left] of a.rows.entries()) {
    if (left.mechanism?.negative) continue;
    const right = b.rows[i];
    const budget = a.settings.budgetMs;
    const x = at(left, budget),
      y = at(right, budget);
    if (x.best && y.best) {
      common++;
      if (x.best.cost > 0) ratios.push(y.best.cost / x.best.cost);
      firstDelta.push(y.first!.ms - x.first!.ms);
    } else if (x.best) lost.push(left.id);
    else if (y.best) gained.push(left.id);
  }
  return {
    gained,
    lost,
    common,
    costRatio: distribution(ratios),
    firstDeltaMs: distribution(firstDelta),
  };
}
