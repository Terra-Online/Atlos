import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { scoreMap, strategy } from '#@/bench/scoring/map.ts';
import { scorePhysical } from '#@/bench/scoring/physical.ts';

const { values } = parseArgs({
  options: {
    physical: { type: 'string' },
    'data-root': { type: 'string' },
    extractor: { type: 'string' },
    catalog: { type: 'string' },
    index: { type: 'string' },
    strategy: { type: 'string' },
    ids: { type: 'string' },
    'memory-budget-mib': { type: 'string', default: '3072' },
    workload: { type: 'string' },
    adapter: { type: 'string' },
    rules: { type: 'string', default: 'v1-reference' },
    reference: { type: 'string' },
    'save-reference': { type: 'string' },
    epsilon: { type: 'string' },
    output: { type: 'string' },
    help: { type: 'boolean' },
  },
});
const usage = `Usage: pnpm benchmark:score --physical <world.json> --workload <cases.json>
  --adapter ganglia-v1-ts|ganglia-v2 --output <new-report.json>
  [--rules v1-reference|approach-speed]
  [--reference <frozen.json>] [--save-reference <new-evidence.json>] [--epsilon 0.1]
For a complete scene replace --physical with these options
  --data-root <scene pack root> --catalog <offline/scene.json> --extractor <noclip>
  [--index <compiled directory for v2>] [--memory-budget-mib 3072] [--ids id,id]
  [--strategy ${strategy.options.join('|')}]  v2 map only
The first four strategies add search stages in order. shortcuts, joins and gaits each
refine the same placement search separately. improve tries all three. Omit --strategy
to use the solver defaults. Each report records the budgets in the solver settings.
Use the online Gameplay array or the Navigation file as --workload. The catalog selects the map.
The small-scene worker reads a normalized {scene, source, physical: PhysicalInput} snapshot.
Supply a separate array of {id, query} cases. Build the native library with pnpm rust:v2:build.
The output shows prefixes of one GANGLIA_BENCHMARK_QUERY_CUTOFF_MS run. Run a separate
short-budget experiment to measure that policy. Independent replay is outside delivery time.
Save evidence from exploratory runs, then use the same frozen file for both measured runs.
Compare paired reports with pnpm benchmark:report <baseline.json> <candidate.json>.
`;
if (values.help) process.stdout.write(usage);
else {
  const {
    physical: file,
    workload,
    adapter,
    reference,
    output,
    epsilon,
    'save-reference': save,
  } = values;
  if (!workload || !output || (adapter !== 'ganglia-v1-ts' && adapter !== 'ganglia-v2'))
    throw new Error(usage);
  const options = {
    workload,
    rules: z.enum(['v1-reference', 'approach-speed']).parse(values.rules),
    epsilon: z
      .number()
      .nonnegative()
      .parse(Number(epsilon ?? 0.1)),
    reference: reference ? JSON.parse(await readFile(reference, 'utf8')) : undefined,
  };
  const { catalog, index, extractor, 'data-root': dataRoot, ids } = values;
  if (
    file
      ? catalog || index || dataRoot || extractor || ids || values.strategy
      : !dataRoot || !catalog || !extractor
  )
    throw new Error(usage);
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  const measured = file
    ? await scorePhysical({ file, adapter, ...options, signal: controller.signal })
    : await scoreMap({
        dataRoot: dataRoot!,
        catalog: catalog!,
        extractor: extractor!,
        index,
        strategy: strategy.optional().parse(values.strategy),
        adapter,
        ...options,
        memoryBudget:
          z.coerce.number().int().positive().parse(values['memory-budget-mib']) * 1024 ** 2,
        ids: ids?.split(','),
        signal: controller.signal,
        onProgress(id, completed, total) {
          process.stderr.write(JSON.stringify({ completed, total, id }) + '\n');
        },
      });
  await writeFile(output, JSON.stringify(measured.report) + '\n', { flag: 'wx' });
  if (save) await writeFile(save, JSON.stringify(measured.nextReference) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify(measured.report.scores.summary) + '\n');
  if (controller.signal.aborted) process.exitCode = 130;
}
