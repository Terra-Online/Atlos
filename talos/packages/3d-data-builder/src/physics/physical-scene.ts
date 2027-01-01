import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { Context } from '3d-data-builder/install/context';

import { physicalTileSpan } from '../ganglia/model/coverage.ts';
import { gridTiles, tileKey, writeSceneBlocks } from '../ganglia/scene-pack.ts';
import { groundPatches, type Patch } from '../ganglia/terrain/build.ts';
import { defaultJobs, orderedWorkers } from '../workers.ts';
import { roundExclusions } from './game/round-exclusions.ts';
import { openGround } from './ground.ts';
import { compileTerrain } from './native.ts';
import type { Result } from './tile-worker.ts';
import { selectWindow, type SupportCatalog } from './window.ts';

interface Request {
  scene: string;
  bounds: number[];
  output: string;
  movement: unknown;
  catalog: SupportCatalog;
  jobs?: number;
}
export async function writePhysicalScene(
  ctx: Context,
  { scene, bounds: box, output: target, movement, catalog, jobs }: Request,
  beforeBatch?: () => Promise<void>,
) {
  if (box.length !== 4 || !box.every(Number.isFinite) || box[0] >= box[2] || box[1] >= box[3])
    throw new Error('Invalid physical pack bounds');
  const span = physicalTileSpan;
  const tiles = gridTiles({ min: [box[0], box[1]], max: [box[2], box[3]] }, span);
  const groups = new Map<string, typeof tiles>();
  for (const tile of tiles) {
    const key = tileKey({ x: Math.floor(tile.x / 4), z: Math.floor(tile.z / 4) });
    const group = groups.get(key) ?? [];
    group.push(tile);
    groups.set(key, group);
  }
  const output = resolve(target);
  await lstat(output).then(
    () => {
      throw new Error(`Physical pack destination already exists: ${output}`);
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    },
  );
  await mkdir(dirname(output), { recursive: true });
  const staging = await mkdtemp(join(dirname(output), '.physical-pack-'));
  const bundle = join(staging, 'pack');

  try {
    await mkdir(bundle);
    const cellSize = 0.15,
      tileCells = 256;
    const ground = await openGround(ctx, {
      scene,
      movement,
      catalog,
      sceneState: 0,
      area: 0,
      terminal: true,
      inputCache: join(staging, 'input-cache'),
    });
    const read = async (group: typeof tiles) => {
      await beforeBatch?.();
      const xs = group.map(({ x }) => x),
        zs = group.map(({ z }) => z);
      const bounds = [
        Math.min(...xs) * span,
        Math.min(...zs) * span,
        (Math.max(...xs) + 1) * span,
        (Math.max(...zs) + 1) * span,
      ];
      return ground.window(
        selectWindow(bounds, cellSize, tileCells, group),
        true,
        beforeBatch ? undefined : console.log,
      );
    };
    const header = {
      scene,
      source: ground.source,
      selection: ground.selection,
      settings: ground.parameters(cellSize, tileCells),
    };
    // The pack reader builds portals for its requested window. The file only
    // needs independent, clipped tiles, in the same order as the serial bake.
    const native = await compileTerrain(staging);
    const size = jobs ?? defaultJobs(12, 1);
    let completed = 0;
    await writeSceneBlocks(bundle, header, async (appendCollision, appendTile) => {
      const emit = async ({ x, z, bytes, surfaces, elapsedMs }: Result) => {
        await appendTile({ x, z }, bytes);
        if (!beforeBatch)
          console.log(
            JSON.stringify({
              phase: 'ground-tile',
              x,
              z,
              surfaces,
              elapsedMs,
              cached: false,
              completed: ++completed,
              total: tiles.length,
            }),
          );
      };
      await orderedWorkers<Patch, Result>(
        new URL('./tile-worker.ts', import.meta.url),
        size,
        async (send) => {
          for (const group of groups.values()) {
            const { options, geometry, staticSupports, input } = await read(group);
            await appendCollision({
              ...geometry,
              exclusions: roundExclusions(geometry.exclusions, geometry.coverage),
              coverage: { ...geometry.coverage, staticSupports },
            });
            for (const patch of groundPatches(input, options)) {
              await send({ ...patch, vertices: Float64Array.from(patch.vertices) }, emit);
            }
          }
        },
        native,
      );
    });
    await rename(bundle, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
