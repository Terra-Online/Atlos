import { numberField } from '3d-data-builder/formats/unity/values';
import { walkableCollisionIndices } from '3d-data-builder/game/collision-ground';
import type { Context } from '3d-data-builder/install/context';

import { openCollision, type selectWindow, type WindowRequest } from './window.ts';

export async function openGround(ctx: Context, request: WindowRequest) {
  const { read, ...scene } = await openCollision(ctx, request);
  const { profile, settings } = scene;
  const parameters = (cellSize: number, tileCells: number) => ({
    profile,
    maxSlope: numberField(settings, '_slopeLimit'),
    stepUp: numberField(settings, '_stepOffset'),
    stepDown: numberField(settings, '_stepDownOffset'),
    cellSize,
    cellHeight: 0.05,
    tileCells,
  });
  return {
    ...scene,
    parameters,
    async window(
      window: ReturnType<typeof selectWindow>,
      wholeTiles: boolean,
      log?: (s: string) => void,
    ) {
      const { bounds, cellSize, tileCells, tiles } = window;
      const { geometry, absent, staticSupports } = await read(window, wholeTiles, log);
      const options = {
        ...parameters(cellSize, tileCells),
        bounds: {
          min: [bounds[0], bounds[1]] as [number, number],
          max: [bounds[2], bounds[3]] as [number, number],
        },
        ...(tiles ? { tiles } : {}),
      };

      return {
        geometry,
        absent,
        staticSupports,
        options,
        input: { positions: geometry.positions, indices: walkableCollisionIndices(geometry) },
      };
    },
  };
}
