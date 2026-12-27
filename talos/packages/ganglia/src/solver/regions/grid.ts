import type { Vec3 } from '#@/src/geometry.ts';
import { physicalTileSpan } from '#@/src/model/coverage.ts';
import { tileKey, type Bounds, type Tile } from '#@/src/scene-pack.ts';

export const side = 5;
export function districtAt([x, , z]: Vec3): Tile {
  const span = side * physicalTileSpan;
  return { x: Math.floor(x / span), z: Math.floor(z / span) };
}

export interface District extends Tile {
  core: Bounds;
  window: Bounds & { tiles: Tile[] };
}

/** Neighbours both load the seam and its obstacle halo. Source holes stay
 * absent from the sparse request, even inside a district's rectangle. */
export function districts(tiles: readonly Tile[]): District[] {
  const occupied = new Map<string, Tile>();
  const available = new Set<string>();
  for (const tile of tiles) {
    const owner = { x: Math.floor(tile.x / side), z: Math.floor(tile.z / side) };
    occupied.set(tileKey(owner), owner);
    available.add(tileKey(tile));
  }
  const span = physicalTileSpan;
  return [...occupied.values()]
    .sort((a, b) => a.z - b.z || a.x - b.x)
    .map(({ x, z }) => {
      const west = x * side,
        north = z * side;
      const tiles: Tile[] = [];
      for (let j = north - 1; j <= north + side; j++)
        for (let i = west - 1; i <= west + side; i++) {
          const tile = { x: i, z: j };
          if (available.has(tileKey(tile))) tiles.push(tile);
        }
      return {
        x,
        z,
        core: {
          min: [west * span, north * span],
          max: [(west + side) * span, (north + side) * span],
        },
        window: {
          min: [(west - 1) * span, (north - 1) * span],
          max: [(west + side + 1) * span, (north + side + 1) * span],
          tiles,
        },
      };
    });
}
