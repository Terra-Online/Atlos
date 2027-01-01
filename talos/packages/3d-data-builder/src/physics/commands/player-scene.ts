import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { withContext } from '3d-data-builder/install/context';

import { writePhysicalScene } from '../physical-scene.ts';
export const summary = 'export one range-readable physical pack for solver windows';
export const usage =
  'usage: endfield-extract player-scene <scene> --bounds <minX,minZ,maxX,maxZ> --movement-settings <file> --static-supports <file> --output <new-directory> --config <file>';

export async function run(args: string[], beforeBatch?: () => Promise<void>) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      bounds: { type: 'string' },
      output: { type: 'string' },
      config: { type: 'string' },
      'movement-settings': { type: 'string' },
      'static-supports': { type: 'string' },
    },
  });
  if (
    positionals.length !== 1 ||
    !values.bounds ||
    !values.output ||
    !values.config ||
    !values['movement-settings'] ||
    !values['static-supports']
  )
    throw new Error(usage);
  const [scene] = positionals;
  const box = values.bounds.split(',').map(Number);
  const output = values.output;
  const movement = JSON.parse(await readFile(values['movement-settings'], 'utf8')),
    catalog = JSON.parse(await readFile(values['static-supports'], 'utf8'));
  await withContext(values.config, (ctx) =>
    writePhysicalScene(ctx, { scene, bounds: box, movement, catalog, output }, beforeBatch),
  );
}
