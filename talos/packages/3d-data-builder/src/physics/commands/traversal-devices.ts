import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { withContext } from '3d-data-builder/install/context';
import { readLevels } from '3d-data-builder/levels';

import { groundGeneratorIdentity } from '../game/ground-tile-cache.ts';
export const summary = 'export rope references, movement-device parameters and conveyor authoring';
export const usage =
  'usage: endfield-extract traversal-devices <scene> -o <file> --config <config>';

/** @param args scene, output and install config @returns after exporting build-bound device inputs */
export const run = async (args: string[], log = console.log): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { output: { type: 'string', short: 'o' }, config: { type: 'string' } },
  });
  if (positionals.length !== 1 || !values.output) {
    throw new Error(usage);
  }
  const scene = positionals[0];

  await withContext(values.config, async (ctx) => {
    const { devices } = await readLevels(ctx, { devices: scene });
    const { data } = devices;
    const { version, exportRevision, ...payload } = data;
    await writeFile(
      values.output!,
      JSON.stringify({
        version,
        exportRevision,
        generator: await groundGeneratorIdentity(),
        ...payload,
      }),
    );
    const { devices: rows, ropes, conveyors } = data;
    log(
      `${rows.length} devices, ${ropes.pairs.length} reciprocal rope pairs, ${ropes.unpaired.length} unpaired rope endpoints, ${conveyors.length} conveyor records, ${devices.moving} moving supports`,
    );
  });
};
