import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { scorePhysical } from '#@/bench/scoring/physical.ts';

const { values } = parseArgs({
  options: {
    physical: { type: 'string' },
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
  if (!file || !workload || !output || (adapter !== 'ganglia-v1-ts' && adapter !== 'ganglia-v2'))
    throw new Error(usage);
  const measured = await scorePhysical({
    file,
    workload,
    adapter,
    rules: z.enum(['v1-reference', 'approach-speed']).parse(values.rules),
    epsilon: z
      .number()
      .nonnegative()
      .parse(Number(epsilon ?? 0.1)),
    reference: reference ? JSON.parse(await readFile(reference, 'utf8')) : undefined,
  });
  await writeFile(output, JSON.stringify(measured.report) + '\n', { flag: 'wx' });
  if (save) await writeFile(save, JSON.stringify(measured.nextReference) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify(measured.report.scores.summary) + '\n');
}
