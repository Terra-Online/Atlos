import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { z } from 'zod';

import { loadPackedScene } from '#@/bench/adapters/ganglia-v1/packed-scene.ts';
import { sourceSchema } from '#@/bench/gameplay/catalog.ts';
import { readDataset } from '#@/bench/mechanisms/dataset.ts';
import { routeQuerySchema } from '#@/bench/query-schema.ts';
import type { DistrictSource } from '#@/bench/regions/index.ts';
import { sourceHash } from '#@/bench/source.ts';

const point = routeQuerySchema.shape.goal;
const catalog = z.object({
  source: sourceSchema,
  scene: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  anchors: z.array(
    z.object({
      id: z.string().min(1),
      position: point,
      groundRange: z.tuple([z.number(), z.number()]).optional(),
      requiresGroundProjection: z.boolean().optional(),
    }),
  ),
  targets: z.array(
    z.object({ goal: point, interaction: routeQuerySchema.shape.interaction.unwrap() }),
  ),
});

export interface MapFiles {
  dataRoot: string;
  catalog: string;
  extractor: string;
  memoryBudget: number;
}

/** Load the source pack and the complete offline catalog. This path has no
 * access to a workload selection, player state, case IDs or result evidence. */
export async function openMap(files: MapFiles) {
  const { dataRoot, extractor, memoryBudget } = files;
  const { inputs } = await readDataset(dataRoot);
  const { scene, source, anchors, targets } = catalog.parse(
    JSON.parse(await readFile(files.catalog, 'utf8')),
  );
  if (!Object.hasOwn(inputs, scene)) throw new Error('Unknown scene ' + scene);
  const directory = resolve(dataRoot, inputs[scene].directory);
  const pipeline = await sourceHash(
    resolve(import.meta.dirname, '../..'),
    [],
    [
      'bench/adapters/ganglia-v1/packed-scene.ts',
      'bench/scene-data/loader.ts',
      'bench/regions/index.ts',
      'bench/regions/world.ts',
      'src/solver/regions/grid.ts',
      'src/native.ts',
      'src/scene-pack.ts',
      'src/build.ts',
    ],
  );
  const packed = await loadPackedScene({
    directory,
    routing: join(dataRoot, 'routing'),
    extractor,
    scene,
    source,
    memoryBudget,
  });
  const { hashes, gameAdapterSha256 } = packed.metadata;
  const world: DistrictSource = {
    inputs: {
      scene,
      gameAdapterSha256,
      pipeline,
      ...Object.fromEntries(
        Object.entries(hashes).map(([path, digest]) => [basename(path), digest]),
      ),
    },
    tiles: Object.keys(packed.manifest.tiles).map((key) => {
      const [x, z] = key.split(',').map(Number);
      return { x, z };
    }),
    anchors: anchors.map(({ id, position, groundRange, requiresGroundProjection }) => ({
      id,
      position,
      groundRange: requiresGroundProjection ? groundRange : undefined,
    })),
    targets,
    withWindow: packed.prepareSnapshot,
  };
  return { packed, world, close: async () => packed.input.resources.close?.() };
}
