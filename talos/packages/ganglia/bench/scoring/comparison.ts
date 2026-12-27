import { z } from 'zod';

import { compareQuality, type QualityRow } from '#@/bench/quality.ts';
import type { BenchmarkRun } from '#@/bench/reporting/run.ts';
import { deadlines, meetsQuality, type Score } from '#@/bench/scoring/score.ts';

const nonnegative = z.number().nonnegative();
const scores = z.object({
  scores: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        wallMs: nonnegative,
        reference: nonnegative.optional(),
        improvements: z.array(z.object({ atMs: nonnegative, cost: nonnegative })),
      }),
    ),
  }),
});
type Rows = readonly Pick<Score, 'id' | 'improvements'>[];

function read(run: BenchmarkRun, document: unknown) {
  const { rows } = scores.parse(document).scores;
  const [scenario] = run.scenarios;
  if (
    run.scenarios.length !== 1 ||
    run.measurement.rounds !== 1 ||
    rows.length !== scenario.cases.length ||
    rows.some(
      ({ id, improvements, wallMs }, i) =>
        id !== scenario.cases[i].caseId ||
        improvements.some(
          ({ atMs, cost }, j) =>
            atMs > Math.min(wallMs, run.measurement.cutoffMs) ||
            (j > 0 && (atMs < improvements[j - 1].atMs || cost >= improvements[j - 1].cost)),
        ),
    )
  )
    throw new Error('Inconsistent scored requests or delivery frontier');
  return rows;
}

function prefix(rows: Rows, deadlineMs: number): QualityRow[] {
  return rows.map(({ id, improvements }) => {
    const best = improvements.findLast((p) => p.atMs <= deadlineMs);
    return { id, status: best ? 'success' : 'no-route', cost: best?.cost ?? null, partial: false };
  });
}

export function compareAtDeadline(a: Rows, b: Rows, deadlineMs: number) {
  const prior = prefix(a, deadlineMs),
    current = prefix(b, deadlineMs);
  return { ...compareQuality(current, prior), prior, current };
}

/** Called only after the standard strict pairing checks bind requests, setup
 * (including model, frozen evidence and epsilon), training and cutoff. */
export function renderScoreComparison(
  before: BenchmarkRun,
  baseline: unknown,
  after: BenchmarkRun,
  candidate: unknown,
  escape: (text: string) => string,
) {
  const a = read(before, baseline),
    b = read(after, candidate);
  if (a.some((row, i) => row.reference !== b[i].reference)) throw new Error('Frozen costs differ');
  const epsilon = z.number().nonnegative().parse(before.scenarios[0].setup.epsilon);
  const covered = a.filter((row) => row.reference !== undefined).length;
  const results = (rows: QualityRow[]) => {
    const complete = rows.filter((row) => row.cost !== null).length;
    const good = rows.filter(({ cost }, i) => {
      const reference = a[i].reference;
      return cost !== null && meetsQuality(cost, reference, epsilon);
    }).length;
    return [complete + '/' + a.length, covered ? good + '/' + covered : 'n/a'];
  };
  const fmt = (n: number | null) => (n === null ? 'n/a' : n.toFixed(4));
  const changes: string[] = [];
  const list = (ids: string[]) => ids.map(escape).join(', ') || 'none';
  const table = [
    '### Verified cost and delivery',
    `Prefixes of one ${before.measurement.cutoffMs} ms run. Quality tolerance ${epsilon * 100}%. Frozen coverage ${covered}/${a.length}.`,
    '',
    '| Budget (ms) | Completion | Quality | Paired | Geometric mean cost ratio | Worst cost ratio | Zero-cost regressions |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...deadlines(before.measurement.cutoffMs).map((t) => {
      const ratios = compareAtDeadline(a, b, t);
      const [aDone, aGood] = results(ratios.prior),
        [bDone, bGood] = results(ratios.current);
      if (t === before.measurement.cutoffMs) {
        const regressions = ratios.pairs
          .filter((p) => p.deltaSeconds > 0)
          .map((p) => `${p.id} (${p.referenceCostSeconds} → ${p.costSeconds} s)`);
        changes.push(
          '',
          'At cutoff',
          '',
          `- Verified solutions gained · ${list(ratios.gainedSolutions)}`,
          `- Verified solutions lost · ${list(ratios.lostSolutions)}`,
          `- Verified cost regressions · ${list(regressions)}`,
        );
      }
      return `| ${t} | ${aDone} → ${bDone} | ${aGood} → ${bGood} | ${ratios.pairedCompleted} | ${fmt(ratios.geometricMeanCostRatio)} | ${fmt(ratios.worstCostRatio)} | ${ratios.unboundedCostRegressions} |`;
    }),
  ];
  return [...table, ...changes].join('\n');
}
