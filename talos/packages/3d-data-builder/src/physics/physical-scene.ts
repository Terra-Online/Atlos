import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { TileBuildResult } from '3d-data-builder/ganglia/build';
import type { Context } from '3d-data-builder/install/context';

import { physicalTileSpan } from '../ganglia/model/coverage.ts';
import {
  gridTiles,
  tileKey,
  writeScenePack,
  type Header,
  type CollisionExport,
} from '../ganglia/scene-pack.ts';
import { roundExclusions } from './game/round-exclusions.ts';
import { openGround } from './ground.ts';
import { selectWindow, type SupportCatalog } from './window.ts';
type Publish = (
  header: Header,
  collision: CollisionExport,
  ground: TileBuildResult,
) => Promise<void>;
interface Request {
  scene: string;
  bounds: number[];
  output: string;
  movement: unknown;
  catalog: SupportCatalog;
}
export async function writePhysicalScene(
  ctx: Context,
  { scene, bounds: box, output: target, movement, catalog }: Request,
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
    const bake = await openGround(ctx, {
      scene,
      movement,
      catalog,
      sceneState: 0,
      area: 0,
      terminal: true,
      inputCache: join(staging, 'input-cache'),
    });
    const build = async (group: typeof tiles, publish: Publish) => {
      await beforeBatch?.();
      const xs = group.map(({ x }) => x),
        zs = group.map(({ z }) => z);
      const bounds = [
        Math.min(...xs) * span,
        Math.min(...zs) * span,
        (Math.max(...xs) + 1) * span,
        (Math.max(...zs) + 1) * span,
      ];

      const { options, source, selection, geometry, staticSupports, ground } = await bake(
        selectWindow(bounds, 0.15, 256, group),
        true,
        beforeBatch ? undefined : console.log,
      );
      const { bounds: _bounds, tiles: _tiles, ...settings } = options;
      await publish(
        { scene, source, selection, settings },
        {
          ...geometry,
          exclusions: roundExclusions(geometry.exclusions, geometry.coverage),
          coverage: { ...geometry.coverage, staticSupports },
        },
        ground,
      );
    };
    const [first, ...rest] = groups.values();
    const outputTiles = (ground: TileBuildResult) => {
      const byTile = new Map(
        ground.tiles.map(({ x, z }) => [
          tileKey({ x, z }),
          { x, z, surfaces: [] as typeof ground.surfaces },
        ]),
      );
      for (const surface of ground.surfaces)
        byTile.get(surface.id.slice(0, surface.id.indexOf('/')))!.surfaces.push(surface);
      return [...byTile.values()];
    };
    await build(first, (header, geometry, ground) =>
      writeScenePack(bundle, header, async (append) => {
        await append(geometry, outputTiles(ground));
        for (const group of rest)
          await build(group, (binding, geometry, ground) => {
            if (!isDeepStrictEqual(binding, header))
              throw new Error('Physical pack source changed');
            return append(geometry, outputTiles(ground));
          });
      }),
    );
    await rename(bundle, output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
