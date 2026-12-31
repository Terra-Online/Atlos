import { readFile } from 'node:fs/promises';

import { prepare } from '@opendfieldmap/ganglia-data/prepare';

import { openWorld, type Window } from '#@/src/data/world.ts';
import type { Action, RouteQuery } from '#@/src/kernel/types.ts';
import { compare } from '#@/test/conformance.ts';

type Sample = {
  id: string;
  scene: string;
  preparationBounds: Window;
  query: RouteQuery;
  actions: Action[];
};
const [dataRoot, extractor, file] = process.argv.slice(2);
if (!file)
  throw new Error(
    'Expected --game BUILD or DATA_ROOT EXTRACTOR, followed by the JSON control list',
  );
const { cases }: { cases: Sample[] } = JSON.parse(await readFile(file, 'utf8'));
if (!cases.length) throw new Error('No real controls');
let accepted = 0;
for (const [scene, items] of Map.groupBy(cases, (c) => c.scene)) {
  const ready = dataRoot === '--game' ? await prepare({ game: extractor, scene }) : undefined;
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
      console.log(
        JSON.stringify({
          scene,
          binding: world.binding,
          labels,
          results: result.map((x) => (x.status === 'valid' ? x.cost : x.reason)),
        }),
      );
    }
  } finally {
    await world.close();
  }
}
console.log(JSON.stringify({ accepted, total: cases.length }));
