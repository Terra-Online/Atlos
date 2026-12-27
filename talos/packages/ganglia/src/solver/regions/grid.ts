import type { Vec3 } from '#@/src/geometry.ts';
import { physicalTileSpan } from '#@/src/model/coverage.ts';
import { gridTiles, tileKey, type Bounds, type Tile } from '#@/src/scene-pack.ts';

export const side = 5;
export function districtAt([x, , z]: Vec3): Tile {
  const span = side * physicalTileSpan;
  return { x: Math.floor(x / span), z: Math.floor(z / span) };
}

export interface District extends Tile {
  core: Bounds;
  window: Bounds & { tiles: Tile[] };
}

export function windowFor(tiles: Tile[]): District['window'] {
  if (!tiles.length) throw new Error('Empty tile selection');
  const xs = tiles.map((tile) => tile.x),
    zs = tiles.map((tile) => tile.z);
  return {
    min: [Math.min(...xs) * physicalTileSpan, Math.min(...zs) * physicalTileSpan],
    max: [(Math.max(...xs) + 1) * physicalTileSpan, (Math.max(...zs) + 1) * physicalTileSpan],
    tiles: tiles.sort((a, b) => a.z - b.z || a.x - b.x),
  };
}

export class WindowCapacity extends Error {}

/** The model checks the full swept AABB, even on a diagonal. The union of
 * per-action rectangles stays sparse across a multi-action trip. */
export function chordTiles(a: Vec3, b: Vec3, pad: number) {
  const span = physicalTileSpan;
  const bounds: Bounds = {
    min: [Math.min(a[0], b[0]) - pad, Math.min(a[2], b[2]) - pad],
    max: [Math.max(a[0], b[0]) + pad, Math.max(a[2], b[2]) + pad],
  };
  const count = (i: number) =>
    Math.floor(bounds.max[i] / span) - Math.floor(bounds.min[i] / span) + 1;
  if (count(0) * count(1) > 512)
    throw new WindowCapacity('Action exceeds physical window capacity');
  return gridTiles(bounds, span, true);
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
      for (let j = north - 1; j <= north + side; j++)
        for (let i = west - 1; i <= west + side; i++) {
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
