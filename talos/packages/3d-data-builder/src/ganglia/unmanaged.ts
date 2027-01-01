import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { gameplayCatalog } from '3d-data-builder/ganglia/catalog';
import {
  normalize,
  type Movement,
  type Traversal,
  type Navigation,
} from '3d-data-builder/ganglia/facts';
import { type Manifest, manifestName } from '3d-data-builder/ganglia/scene-pack';
import { z } from 'zod';

import { sourceRoot, extractorFile } from '../../../../integrations/noclip/paths.ts';
export { sourceRoot, extractorFile };

const directory = z
  .string()
  .regex(/^(?![A-Za-z]:)(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.-]+\/)*(?!\.{1,2}$)[A-Za-z0-9_.-]+$/);
const indexSchema = z.strictObject({
  inputs: z.record(z.string(), z.strictObject({ directory })),
});

export type InputIndex = z.infer<typeof indexSchema>;

export function parseInputIndex(value: unknown): InputIndex {
  const index = indexSchema.parse(value);
  const roots = ['routing', 'input-index.json', 'input-index.json.tmp'];
  for (const { directory } of Object.values(index.inputs)) {
    const name = directory.toLowerCase();
    if (
      roots.some(
        (path) => path === name || name.startsWith(path + '/') || path.startsWith(name + '/'),
      )
    )
      throw new Error(`Overlapping physical pack directory: ${directory}`);
    roots.push(name);
  }
  return index;
}

export interface Pack {
  dataRoot: string;
  extractor?: string;
  scene: string;
  travelPoints?: string;
}
async function read<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8'));
}

// Explicit file inputs are still used by World and by archived experiments.
// This path never registers those inputs as managed, writable cache objects.
export async function unpack({ scene, dataRoot, extractor, travelPoints }: Pack) {
  const index = parseInputIndex(await read(join(dataRoot, 'input-index.json')));
  if (!Object.hasOwn(index.inputs, scene) || !/^[-\w]+$/.test(scene))
    throw Error('Unknown scene ' + scene);
  const directory = join(dataRoot, index.inputs[scene].directory);
  const { source } = await read<Manifest>(join(directory, manifestName));
  const routing = join(dataRoot, 'routing');
  const facts = await normalize(
    extractor && resolve(extractor) !== sourceRoot
      ? extractorFile(extractor, 'game/traversal-links.ts')
      : undefined,
    scene,
    source,
    await read<Movement>(join(routing, 'movement-settings-current.json')),
    await read<Traversal>(join(routing, scene + '-traversal-devices.json')),
    await read<Navigation>(join(routing, scene + '-ground-all.json')),
  );
  const catalog = travelPoints
    ? gameplayCatalog(
        scene,
        source,
        await read(join(routing, scene + '-interaction-points.json')),
        await read(travelPoints),
      )
    : undefined;
  return { facts, catalog, directory };
}
