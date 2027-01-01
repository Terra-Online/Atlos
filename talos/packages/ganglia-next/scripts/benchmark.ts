import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import type { build, Series } from '#@/bench/experiment.ts';
import { read } from '#@/bench/io.ts';
import type { cacheStudy } from '#@/bench/research/cache.ts';
import type { expand } from '#@/bench/research/connectivity.ts';
import type { sampling } from '#@/bench/research/discovery.ts';
import type { inspect } from '#@/bench/research/inspect.ts';
import { harness } from '#@/scripts/harness.ts';
import { inventory, measurement, frozen } from '#@/scripts/summary.ts';
import { counts, ms, seconds, table } from '#@/scripts/terminal.ts';

const args = process.argv.slice(2);
const string = { type: 'string' } as const;
const { values: v } = parseArgs({
  strict: false,
  options: {
    help: { type: 'boolean', short: 'h' },
    json: { type: 'boolean' },
    scene: string,
    game: string,
    progression: string,
    solver: string,
    workload: string,
    build: { type: 'boolean' },
    list: { type: 'boolean' },
    study: string,
    inspect: string,
    freeze: string,
    output: string,
    evidence: string,
    case: string,
    limit: string,
  },
});

function research(text: string) {
  switch (v.study) {
    case 'witnesses': {
      const r: { groups: Record<string, number>; excluded: Record<string, number> } =
        JSON.parse(text);
      return `Witness groups   ${counts(r.groups)}\nExcluded   ${counts(r.excluded)}`;
    }
    case 'cache': {
      const rows: Awaited<ReturnType<typeof cacheStudy>> = JSON.parse(text);
      return table(
        ['Cache', 'Solved', 'First p50', 'Cost p50', 'Wall', 'Status', 'Replays', 'Late'],
        rows.map((r) => [
          r.settings.cache,
          r.final ? `${r.final.solved}/${r.final.total}` : 'n/a',
          ms(r.final?.firstMs?.median),
          seconds(r.final?.cost?.median),
          ms(r.resources.wallMs),
          counts(r.terminal),
          counts(r.rulings),
          r.late,
        ]),
      );
    }
    case 'discovery': {
      const rows: Awaited<ReturnType<typeof sampling>> = JSON.parse(text);
      const details = rows
        .map((r) =>
          'rejected' in r
            ? `${r.id}   rejected   ${r.rejected}`
            : [
                `${r.region}   ${r.split}   ${r.observedCells} cells`,
                ...r.trials.map(
                  (t) =>
                    `  ${t.strategy}   ${t.valid} valid   ${t.unique} unique   ${t.calls} calls   ${ms(t.elapsedMs)}`,
                ),
              ].join('\n'),
        )
        .join('\n');
      return rows.length ? `Seed   ${rows[0].seed}\n${details}` : 'No discovery windows';
    }
    case 'expand': {
      const r: Awaited<ReturnType<typeof expand>> = JSON.parse(text);
      return [
        r.id,
        ...r.runs.map(({ scope, diagnosis: d }) =>
          [scope ? 'Bounded' : 'Full scene', d.terminal, d.stage, d.reason, seconds(d.cost)]
            .filter(Boolean)
            .join('   '),
        ),
      ].join('\n');
    }
  }
  throw Error('Unknown study');
}

async function format(text: string, reportFile?: string) {
  if (v.build) {
    const r: Awaited<ReturnType<typeof build>> = JSON.parse(text);
    const mib = (n: number) => (n / 1024 ** 2).toFixed(2) + ' MiB';
    return `Offline build   ${ms(r.ms)}   CPU ${ms(r.cpuMs)}\nPeak memory     ${mib(r.peak)}\nIndex size      ${mib(r.bytes)}`;
  }
  if (v.study) return research(text);
  if (v.inspect) {
    const r: Awaited<ReturnType<typeof inspect>> = JSON.parse(text);
    return `${r.title}   ${r.views.length} views\nSaved   ${v.inspect}`;
  }
  if (v.freeze) return frozen(JSON.parse(text));
  if (v.list && reportFile) return inventory(await read(reportFile));
  return measurement(JSON.parse(text), reportFile ? await read<Series>(reportFile) : undefined);
}

async function main() {
  const forwarded = args.filter((a) => a !== '--json');
  if (v.help || v.json) {
    await harness('cli', forwarded, (line) => console.log(line));
    if (v.help)
      console.log('  --json              print the structured summary, independent of --output');
    return;
  }
  // The summary omits request IDs, groups and individual replay outcomes.
  // Ask for the existing compact report only when we need those details.
  const requests = !v.build && !v.study && !v.inspect && !v.freeze;
  const details = requests && (v.list || v.case || v.limit === '1');
  const dir = details && !v.output ? await mkdtemp(join(tmpdir(), 'ganglia-summary-')) : undefined;
  try {
    const file = dir
      ? join(dir, 'report.json')
      : typeof v.output === 'string'
        ? v.output
        : undefined;
    if (dir && file) forwarded.push('--output', file);
    const lines: string[] = [];
    await harness('cli', forwarded, (line) => lines.push(line));
    if (!lines.length) return;
    const caption = v.build ? 'index build' : (v.study ?? v.workload ?? 'collection');
    const label = v.list || v.inspect || v.freeze ? '' : (v.solver ?? 'local') + ' / ';
    console.log(
      `Ganglia Next   ${label}${caption}   ${v.game ?? 'explicit pack'} / ${v.scene ?? 'map02'}\n`,
    );
    console.log(await format(lines.join('\n'), file));
    if (v.output) console.log('Report   ' + v.output);
    if (v.evidence && requests && !v.list) console.log('Evidence   ' + v.evidence);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
await main();
