import type { Series, TrialRow } from '#@/bench/experiment.ts';
import type { freeze } from '#@/bench/reference.ts';
import type { compare, score } from '#@/bench/score.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { counts, ms, seconds, percent, table } from '#@/scripts/terminal.ts';

type Summary = Pick<ReturnType<typeof score>, 'curve' | 'controls' | 'rulings' | 'late'> & {
  seed: string;
  requests: number;
  dispatched: number;
  errors: number;
  examples: { id: string; reason: string }[];
  unsupported: number;
  unavailable: number;
  valid: number;
  wallMs: number;
  comparison?: ReturnType<typeof compare>;
};

export function trial(row: TrialRow) {
  const lines = [`Target         ${row.id}`];
  if ('deliveries' in row) {
    const first = row.deliveries.find((d) => d.status === 'valid');
    if (row.best) {
      lines.push(
        'Replay         VALID',
        `First valid    ${ms(first?.ms)}`,
        `Best delivery  ${ms(row.best.ms)}`,
        `Game time      ${seconds(row.best.cost)}`,
      );
    } else {
      const failure = row.deliveries.find((d) => d.status !== 'valid');
      if (failure) lines.push(`Replay         ${failure.status} (${failure.reason})`);
      else lines.push('Replay         No plan received within budget');
    }
  }
  // Search may time out after delivering a valid plan.
  lines.push(`Terminal       ${row.status}${row.reason ? ' (' + row.reason + ')' : ''}`);
  return lines.join('\n');
}

export function measurement(s: Summary, report?: Series) {
  const final = s.curve.at(-1)!;
  const lines = [`Budget         ${ms(final.ms)} per request   Seed ${s.seed}`];
  if (report?.rows.length === 1) lines.push(trial(report.rows[0]));
  else {
    lines.push(
      '',
      table(
        ['Budget', 'Solved', 'Completion', 'First p50', 'Cost p50', 'Quality'],
        s.curve.map((p) => [
          ms(p.ms),
          `${p.solved}/${p.total}`,
          percent(p.completion),
          ms(p.firstMs?.median),
          seconds(p.cost?.median),
          percent(p.quality),
        ]),
      ),
    );
  }
  for (const t of s.examples) lines.push(`${t.id}   ${t.reason}`);
  if (s.late || Object.keys(s.rulings).some((k) => k !== 'valid'))
    lines.push(`Replays   ${counts(s.rulings)}   Late ${s.late}`);
  if (final.covered)
    lines.push(
      `Reference coverage   ${final.covered}/${final.total}   Within 10%   ${final.qualified}/${final.covered}`,
    );
  if (s.controls.length)
    lines.push(
      `Negative controls   ${s.controls.length}   False accepts   ${s.controls.filter((c) => c.status === 'false-accept').length}`,
    );
  lines.push(
    '',
    `Dispatched ${s.dispatched}/${s.requests}   Valid ${s.valid}   Unavailable ${s.unavailable}   Unsupported ${s.unsupported}   Errors ${s.errors}`,
    `Run time   ${ms(s.wallMs)}`,
  );
  const c = s.comparison;
  if (c) {
    lines.push(
      '',
      `Comparison   Common ${c.common}   Gained ${c.gained.length}   Lost ${c.lost.length}`,
      `Median cost ratio (current / baseline)   ${c.costRatio ? c.costRatio.median.toFixed(3) : 'n/a'}`,
      `Median first delivery change   ${ms(c.firstDeltaMs?.median)}`,
    );
    for (const [label, ids] of [
      ['Gained', c.gained],
      ['Lost', c.lost],
    ] as const)
      if (ids.length)
        lines.push(label + '   ' + ids.slice(0, 5).join(', ') + (ids.length > 5 ? ' …' : ''));
  }
  return lines.join('\n');
}

export function inventory(report: {
  seed: string;
  tasks: Pick<Task, 'id' | 'group'>[];
  unavailable: unknown[];
}) {
  const { tasks, unavailable } = report;
  const lines = [
    `Requests   ${tasks.length}   Available   ${tasks.length - unavailable.length}   Unavailable   ${unavailable.length}   Seed ${report.seed}`,
  ];
  for (const field of ['band', 'airborne', 'distance', 'terrain', 'sample']) {
    if (!tasks.every((t) => Object.hasOwn(t.group, field))) continue;
    const groups = Map.groupBy(tasks, (t) => t.group[field]);
    lines.push(
      `${field.padEnd(10)} ${counts(Object.fromEntries([...groups].map(([value, items]) => [value, items.length])))}`,
    );
  }
  lines.push('', ...tasks.slice(0, 10).map((t) => t.id));
  if (tasks.length > 10)
    lines.push(`… ${tasks.length - 10} more. Use --output FILE for the full list.`);
  return lines.join('\n');
}

export type Frozen = Omit<Awaited<ReturnType<typeof freeze>>, 'library'> & { id: string };
export function frozen(report: Frozen) {
  return `Frozen library   ${report.id}\nEligible   ${report.eligible}   Contributions   ${counts(report.contributions)}\nRejected   ${counts(report.rejected)}`;
}
