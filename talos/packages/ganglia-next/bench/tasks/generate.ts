import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { manifestName, sha256 } from '@opendfieldmap/ganglia/scene-pack';
import { z } from 'zod';

import { gameplayCatalog, sourceSchema, targetId } from '#@/bench/tasks/catalog.ts';
import { gameplayWorkload, type selection } from '#@/bench/tasks/workload.ts';

import { parseInputIndex } from '../../../ganglia/bench/mechanisms/input-index.ts';
import { readSuite } from '../../../ganglia/bench/mechanisms/suite.ts';

const movement = z.object({
  source: sourceSchema,
  sustainedSprint: z.object({
    stamina: z.object({ initial: z.number().nonnegative(), capacity: z.number().positive() }),
  }),
});
const header = z.object({ scene: z.string(), source: sourceSchema });

export async function generateGameplay(
  { dataRoot, travelPoints, scene }: { dataRoot: string; travelPoints: string; scene: string },
  options: z.input<typeof selection> = {},
) {
  const inputs: Record<string, string> = {};
  const read = async (key: string, file: string): Promise<unknown> => {
    const bytes = await readFile(file);
    inputs[key] = sha256(bytes);
    return JSON.parse(bytes.toString());
  };
  const index = parseInputIndex(await read('index', join(dataRoot, 'input-index.json')));
  if (!/^[a-zA-Z0-9_-]+$/.test(scene) || !Object.hasOwn(index.inputs, scene))
    throw new Error(`Invalid or unregistered scene: ${scene}`);
  const pack = header.parse(
    await read('manifest', join(dataRoot, index.inputs[scene].directory, manifestName)),
  );
  const routing = join(dataRoot, 'routing');
  const settings = movement.parse(
    await read('movement', join(routing, 'movement-settings-current.json')),
  );
  const { source } = pack;
  if (pack.scene !== scene || !isDeepStrictEqual(source, settings.source))
    throw new Error(`Gameplay scene or movement source mismatch for ${scene}`);
  const { initial, capacity } = settings.sustainedSprint.stamina;
  if (initial > capacity) throw new Error('Initial stamina exceeds capacity');
  const { catalog, excluded } = gameplayCatalog(
    scene,
    source,
    await read('interactions', join(routing, `${scene}-interaction-points.json`)),
    await read('travel', travelPoints),
  );

  // Mechanism identities are evaluation metadata. They never enter the catalog.
  const suite = await readSuite(
    fileURLToPath(new URL('../../../ganglia/bench/scenes/mechanisms/suite.json', import.meta.url)),
  );
  let mechanismTargets: Set<string> | undefined;
  if (isDeepStrictEqual(suite.source, source)) {
    mechanismTargets = new Set();
    for (const scenario of suite.scenarios) {
      if (scenario.setup.input.scene !== scene) continue;
      for (const { metadata } of scenario.cases) {
        if (metadata?.level && metadata.target?.kind === 'interactive')
          mechanismTargets.add(targetId(scene, metadata.level, metadata.target.id));
      }
    }
    inputs.mechanismTargets = sha256(Buffer.from(JSON.stringify([...mechanismTargets].sort())));
  }
  const { cases, summary } = gameplayWorkload(catalog, options, mechanismTargets);
  return {
    catalog,
    cases,
    summary: {
      scene,
      source,
      inputs,
      initialStamina: initial,
      staticTargets: catalog.targets.length,
      movingCandidates: catalog.moving.length,
      unresolvedActivation: catalog.moving.filter((m) => m.motion.activation === 'unresolved')
        .length,
      excluded,
      queries: cases.length,
      ...summary,
    },
  };
}
