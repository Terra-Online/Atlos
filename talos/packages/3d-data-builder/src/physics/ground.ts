import { resolve } from 'node:path';

import { numberField } from '3d-data-builder/formats/unity/values';
import { walkableCollisionIndices } from '3d-data-builder/game/collision-ground';
import { buildGroundTiles } from '3d-data-builder/ganglia/build';
import type { Context } from '3d-data-builder/install/context';

import { groundTileCache } from './game/ground-tile-cache.ts';
import { openCollision, type selectWindow, type WindowRequest } from './window.ts';

export async function openGround(ctx: Context, request: WindowRequest) {
  const { read, profile, settings, source, selection, modelBytes, locomotion } =
    await openCollision(ctx, request);
  return async (
    window: ReturnType<typeof selectWindow>,
    wholeTiles: boolean,
    log?: (s: string) => void,
    tileCache?: string,
  ) => {
    const { bounds, cellSize, tileCells, tiles } = window;
    const { geometry, absent, staticSupports } = await read(window, wholeTiles, log);
    const buildIndices = walkableCollisionIndices(geometry);
    const options = {
      profile,
      maxSlope: numberField(settings, '_slopeLimit'),
      stepUp: numberField(settings, '_stepOffset'),
      stepDown: numberField(settings, '_stepDownOffset'),
      cellSize,
      cellHeight: 0.05,
      tileCells,
      bounds: {
        min: [bounds[0], bounds[1]] as [number, number],
        max: [bounds[2], bounds[3]] as [number, number],
      },
      ...(tiles ? { tiles } : {}),
    };

    const ground = await buildGroundTiles(
      { positions: geometry.positions, indices: buildIndices },
      {
        ...options,
        cache: tileCache
          ? await groundTileCache(resolve(tileCache), source, modelBytes)
          : undefined,
        onTile: (progress) => log?.(JSON.stringify({ phase: 'ground-tile', ...progress })),
      },
    );

    return {
      geometry,
      options,
      absent,
      ground,
      profile,
      settings,
      locomotion,
      staticSupports,
      source,
      selection,
    };
  };
}
