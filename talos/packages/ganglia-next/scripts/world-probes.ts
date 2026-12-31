import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { prepare } from '@opendfieldmap/ganglia-data/prepare';

import { openWorld, type Window } from '#@/src/data/world.ts';
import type { Action, RouteQuery } from '#@/src/kernel/types.ts';
import { compare } from '#@/test/conformance.ts';

import { ensureGameNode } from '../../ganglia-data/scripts/runtime.ts';

type Sample = {
  id: string;
  scene: string;
  preparationBounds: Window;
  query: RouteQuery;
  actions: Action[];
};
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    game: { type: 'string' },
    json: { type: 'boolean' },
    jsonl: { type: 'boolean' },
  },
});
if (values.json && values.jsonl) throw Error('Choose --json or --jsonl');
const { game } = values;
const [dataRoot, extractor] = positionals;
const file = positionals.at(-1);
if (!file || positionals.length !== (game === undefined ? 3 : 1))
  throw Error(
    'Expected --game BUILD or DATA_ROOT EXTRACTOR followed by a JSON control list [--json | --jsonl]',
  );
const groups = [];
if (game !== undefined) ensureGameNode();
const { cases }: { cases: Sample[] } = JSON.parse(await readFile(file, 'utf8'));
if (!cases.length) throw new Error('No real controls');
let accepted = 0;
for (const [scene, items] of Map.groupBy(cases, (c) => c.scene)) {
  const ready = game !== undefined ? await prepare({ game, scene }) : undefined;
  const world = await openWorld({
    ...(ready ? { snapshot: ready.snapshot } : { dataRoot, extractor }),
    scene,
    memoryBytes: 3072 * 1024 ** 2,
  }).finally(() => ready?.release());
  try {
    for (const group of Map.groupBy(items, (c) => JSON.stringify(c.preparationBounds)).values()) {
      const labels = group.map((x) => x.id);
      const result = await world.withWindow(group[0].preparationBounds, (physical) =>
        compare(
          physical,
          group.map(({ query, actions }) => ({
            query,
            plan: { start: query.starts[0].id, actions },
          })),
          scene + ' ' + labels.join(','),
        ),
      );
      accepted += result.filter((x) => x.status === 'valid').length;
      const row = {
        scene,
        binding: world.binding,
        labels,
        results: result.map((x) => (x.status === 'valid' ? x.cost : x.reason)),
      };
      if (values.jsonl) console.log(JSON.stringify(row));
      else if (values.json) groups.push(row);
      else
        for (const [i, outcome] of result.entries()) {
          const verdict =
            outcome.status === 'valid'
              ? `valid   ${outcome.cost.toFixed(3)} s`
              : `${outcome.status}   ${outcome.reason}`;
          console.log(`${scene}   ${labels[i]}   ${verdict}`);
        }
    }
  } finally {
    await world.close();
  }
}
const total = cases.length;
if (values.jsonl) console.log(JSON.stringify({ accepted, total }));
else if (values.json) console.log(JSON.stringify({ groups, accepted, total }));
else
  console.log(`\nKernel agreement   ${total} / ${total}     Valid plans   ${accepted} / ${total}`);
