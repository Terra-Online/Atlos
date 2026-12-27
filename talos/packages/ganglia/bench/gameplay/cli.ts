import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { generateGameplay } from '#@/bench/gameplay/generate.ts';
import { selection } from '#@/bench/gameplay/workload.ts';
import { sha256 } from '#@/src/scene-pack.ts';

const { values } = parseArgs({
  options: {
    'data-root': { type: 'string' },
    'travel-points': { type: 'string' },
    output: { type: 'string' },
    scene: { type: 'string' },
    group: { type: 'string' },
    variant: { type: 'string' },
    seed: { type: 'string' },
    help: { type: 'boolean' },
  },
});
const usage = `Usage: node bench/gameplay/cli.ts --data-root <pack> --travel-points <json> --output <new directory>
  [--scene map01|map02] [--group pilot|census|holdout]
  [--variant all|bases|partial|few|nearest-disabled|single] [--seed <unlock seed>]
Defaults to both maps, the fixed development pilot and all ordinary teleports.
Partial unlocks half (rounded up), few unlocks three, bases adds factory centres.
Scoring bases requires solver and report support for the groundRange projection limits.
Give only offline/ to index builders. Use online/<scene>.json with readWorkload.
`;

if (values.help) {
  process.stdout.write(usage);
} else {
  const { output, 'data-root': dataRoot, 'travel-points': travelPoints } = values;
  if (!output || !dataRoot || !travelPoints) throw new Error(usage);
  const options = selection.parse(values);
  const scenes = values.scene ? [values.scene] : ['map01', 'map02'];
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  await mkdir(join(output, 'offline'));
  await mkdir(join(output, 'online'));
  const summaries = [];
  for (const scene of scenes) {
    const { catalog, cases, summary } = await generateGameplay(
      { dataRoot, travelPoints, scene },
      options,
    );
    const offline = Buffer.from(JSON.stringify(catalog)),
      online = Buffer.from(JSON.stringify(cases));
    await writeFile(join(output, 'offline', scene + '.json'), offline);
    await writeFile(join(output, 'online', scene + '.json'), online);
    summaries.push({ ...summary, catalogSha256: sha256(offline), workloadSha256: sha256(online) });
  }
  await writeFile(join(output, 'summary.json'), JSON.stringify(summaries, null, 2) + '\n');
}
