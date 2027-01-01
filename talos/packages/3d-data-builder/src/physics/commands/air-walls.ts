import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { withContext } from '3d-data-builder/install/context';
import { readLevels } from '3d-data-builder/levels';
export const summary =
  'export conservative air-wall, reset-zone and steam exclusions from the current install';
export const usage = 'usage: endfield-extract air-walls <scene> -o <file> --config <config>';

/**
 * @param args scene and output arguments @returns after exporting authored walls, reset zones and steam,
 *   including conditional exclusions
 */
export const run = async (args: string[], log = console.log): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      config: { type: 'string' },
    },
  });
  if (positionals.length !== 1 || !values.output) {
    throw new Error(usage);
  }

  await withContext(values.config, async (ctx) => {
    const { walls } = await readLevels(ctx, { walls: positionals[0] });
    const { data } = walls;
    await writeFile(
      values.output!,
      JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? String(v) : v)),
    );
    log(
      JSON.stringify({
        scene: data.scene,
        walls: data.walls.length,
        hazards: data.hazards.length,
        steam: walls.steam,
      }),
    );
  });
};
