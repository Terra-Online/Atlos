import { physicalTileSpan } from '@opendfieldmap/ganglia-data/model/coverage';
import { tileKey, type Bounds, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import { chordTiles, windowFor } from '#@/src/data/window.ts';
import type { Vec3 } from '#@/src/kernel/types.ts';

export const side = 5;
const halo = 1;

// A contact can exist in a neighbouring district's copy of a boundary
// tile. Authored long actions may extend this window further.
export function inHalo({ x, z }: Tile, [px, , pz]: Vec3) {
  const within = (i: number, p: number) =>
    p >= (i * side - halo) * physicalTileSpan && p < ((i + 1) * side + halo) * physicalTileSpan;
  return within(x, px) && within(z, pz);
}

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
export function districts(
  tiles: readonly Tile[],
  crossings: readonly [Vec3, Vec3][] = [],
): District[] {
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
      for (let j = north - halo; j < north + side + halo; j++)
        for (let i = west - halo; i < west + side + halo; i++) {
          const tile = { x: i, z: j };
          if (available.has(tileKey(tile))) tiles.push(tile);
        }
      // A single halo covers ordinary neighbours. Authored long actions need
      // the same takeoff, intervening collisions and landing on both sides.
      const selected = new Map(tiles.map((t) => [tileKey(t), t]));
      for (const [a, b] of crossings) {
        if (![a, b].some((p) => tileKey(districtAt(p)) === tileKey({ x, z }))) continue;
        for (const tile of chordTiles(a, b, 3)) {
          const key = tileKey(tile);
          if (available.has(key)) selected.set(key, tile);
        }
      }
      return {
        x,
        z,
        core: {
          min: [west * span, north * span],
          max: [(west + side) * span, (north + side) * span],
        },
        window: windowFor([...selected.values()]),
      };
    });
}
