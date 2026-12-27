import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { groupNavigation } from '#@/bench/navigation/evidence.ts';
import { buildNavigation } from '#@/bench/navigation/workload.ts';

const { values } = parseArgs({
  options: {
    'data-root': { type: 'string' },
    seed: { type: 'string' },
    output: { type: 'string' },
    help: { type: 'boolean' },
  },
});

if (values.help) {
  process.stdout.write(
    'Usage: node bench/navigation/cli.ts --data-root <pack> [--seed <text>] [--output <new-file>]\n' +
      'Generate directed requests and strata. Reachability requires independent execution evidence.\n',
  );
} else {
  const root = values['data-root'];
  if (!root) throw new Error('Missing --data-root');
  const workload = await buildNavigation(root, values.seed);
  const groups = await groupNavigation(workload);
  const json = JSON.stringify({ ...workload, groups }, null, 2) + '\n';
  if (values.output) await writeFile(values.output, json, { flag: 'wx' });
  else process.stdout.write(json);
}
