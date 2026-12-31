import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { harness } from '#@/scripts/harness.ts';
import { frozen, type Frozen } from '#@/scripts/summary.ts';
import { counts, ms, seconds, table } from '#@/scripts/terminal.ts';

const args = process.argv.slice(2);
const { values: v } = parseArgs({
  strict: false,
  options: {
    stage: { type: 'string' },
    scene: { type: 'string' },
    json: { type: 'boolean' },
    jsonl: { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (v.json && v.jsonl) throw Error('Choose --json or --jsonl');

type Event =
  | {
      groups: { name: string; count: number; settings: { budgetMs: number } }[];
      unavailable: unknown[];
    }
  | { source: string; id: string; status: string; cost?: number; ms: number }
  | Frozen
  | { name: string; common: number; gained: number; lost: number }
  | { name: string; set: string; skipped: string; file: string }
  | { name: string; set: string; through: number; elapsed: number; reason?: string }
  | {
      name: string;
      set: string;
      n: number;
      solved: number;
      covered: number;
      qualified: number;
      status: Record<string, number>;
      invalid: Record<string, number>;
      ms: number;
    };

function format(e: Event) {
  if ('groups' in e)
    return (
      table(
        ['Workload', 'Requests', 'Budget'],
        e.groups.map((g) => [g.name, g.count, ms(g.settings.budgetMs)]),
      ) +
      '\nUnavailable   ' +
      e.unavailable.length
    );
  if ('source' in e)
    return `${e.source}   ${e.id}   ${e.status}   ${ms(e.ms)}   ${seconds(e.cost)}`;
  if ('eligible' in e) return frozen(e);
  if ('common' in e) return `${e.name}   common ${e.common}   gained ${e.gained}   lost ${e.lost}`;
  const label = e.name + ' / ' + e.set;
  if ('skipped' in e) return `${label}   skipped (${e.skipped})   ${e.file}`;
  if ('through' in e)
    return `${label}   ${e.through} processed   ${ms(e.elapsed)}   ${e.reason ?? ''}`.trimEnd();
  const quality = e.covered ? `${e.qualified} / ${e.covered}` : 'n/a';
  return `${label}   solved ${e.solved} / ${e.n}   within 10% of reference ${quality}   ${ms(e.ms)}\n  Terminal   ${counts(e.status)}\n  Replay     ${counts(e.invalid)}`;
}

const results: Event[] = [];
if (!v.help && v.stage && v.scene) console.error(`Study   ${v.scene} / ${v.stage}`);
await harness(
  'study',
  args.filter((a) => a !== '--json' && a !== '--jsonl'),
  (line) => {
    if (v.help || v.jsonl) return console.log(line);
    const event: Event = JSON.parse(line);
    if ('through' in event || 'source' in event) return console.error(format(event));
    if (v.json) results.push(event);
    else console.log(format(event));
  },
);
if (v.help) console.log(' --json writes one study result. --jsonl streams the original events.');
else if (!v.jsonl && process.exitCode === 0) {
  const directory = join(process.env.GANGLIA_RUNS!, 'study', String(v.scene));
  if (v.json) console.log(JSON.stringify({ scene: v.scene, stage: v.stage, directory, results }));
  else console.log(`Study ${v.stage} complete   ${directory}`);
}
