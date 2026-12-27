import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { buildIndex } from '#@/bench/regions/index.ts';
import { openMap } from '#@/bench/regions/world.ts';

const { values } = parseArgs({
  options: {
    'data-root': { type: 'string' },
    catalog: { type: 'string' },
    extractor: { type: 'string' },
    output: { type: 'string' },
    'memory-budget-mib': { type: 'string' },
    rules: { type: 'string' },
    help: { type: 'boolean' },
  },
});
const usage = `Usage: pnpm benchmark:index --data-root <pack> --catalog <offline/map01.json>
  --extractor <noclip> --output <new directory> [--memory-budget-mib 3072]
  [--rules v1-reference|approach-speed]
Build the native module with pnpm rust:v2:build first. Generate the offline catalog with
pnpm benchmark:gameplay. Each invocation covers one whole map. Load only directories with
a completed index.json. Rebuild after a change in world, character, catalog or motion rules.
`;
if (values.help) process.stdout.write(usage);
else {
  const { 'data-root': dataRoot, catalog, output, extractor } = values;
  if (!dataRoot || !catalog || !output || !extractor) throw new Error(usage);
  const rules = z.enum(['v1-reference', 'approach-speed']).parse(values.rules ?? 'v1-reference');
  const memoryBudget =
    z.coerce
      .number()
      .int()
      .positive()
      .parse(values['memory-budget-mib'] ?? 3072) *
    1024 ** 2;
  await mkdir(dirname(output), { recursive: true });
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const map = await openMap({ dataRoot, catalog, extractor, memoryBudget });
  try {
    const { regions, ...stats } = await buildIndex(output, map.world, {
      rules,
      signal: controller.signal,
      onRegion({ x, z, bytes, buildMs, nodes, links }, completed, total) {
        process.stderr.write(
          JSON.stringify({ completed, total, x, z, bytes, buildMs, nodes, links }) + '\n',
        );
      },
    });
    process.stdout.write(
      JSON.stringify({
        ...stats,
        districts: regions.length,
        bytes: regions.reduce((sum, r) => sum + r.bytes, 0),
        loader: map.packed.loaderStats(),
      }) + '\n',
    );
  } finally {
    await map.close();
  }
}
