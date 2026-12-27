import { tileKey, type Tile } from '#@/src/scene-pack.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import { districtAt } from '#@/src/solver/regions/grid.ts';

export function coverage<T extends Tile & { nodes: number; seams: number }>(
  query: RouteQuery,
  regions: readonly T[],
  maxRegions: number,
  detourRegions: number,
) {
  const goal = districtAt(query.goal);
  const byId = new Map(regions.map((r) => [tileKey(r), r]));
  const ordered = new Set<string>();
  const add = (p: Tile) => {
    const key = tileKey(p);
    if (byId.has(key)) ordered.add(key);
  };
  add(goal);
  const starts = query.starts
    .filter((s) => s.state === 'available')
    .map((s) => districtAt(s.position));
  const distance = (a: Tile) => Math.hypot(a.x - goal.x, a.z - goal.z);
  // This is an I/O order, not a filter on the source set. A query always
  // submits every available arrival to the same multi-source search.
  for (const start of starts.sort((a, b) => distance(a) - distance(b))) {
    const steps = Math.max(Math.abs(start.x - goal.x), Math.abs(start.z - goal.z));
    for (let i = 1; i <= steps; i++)
      add({
        x: Math.round(goal.x + ((start.x - goal.x) * i) / steps),
        z: Math.round(goal.z + ((start.z - goal.z) * i) / steps),
      });
  }
  const direct = [...ordered].slice(0, maxRegions).map((k) => byId.get(k)!);
  const covered = new Set(direct.map(tileKey));
  const neighbours = new Map<string, number>();
  // A route can cross an edge of its corridor and come back. Look first at
  // a district that could reconnect more than one loaded boundary.
  for (const region of direct) {
    if (!region.seams) continue;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const key = tileKey({ x: region.x + dx, z: region.z + dz });
      if (covered.has(key) || !byId.get(key)?.nodes) continue;
      neighbours.set(key, (neighbours.get(key) ?? 0) + 1);
    }
  }
  const fringe = [...neighbours]
    .sort(([a, p], [b, q]) => q - p || distance(byId.get(a)!) - distance(byId.get(b)!))
    .slice(0, detourRegions)
    .map(([key]) => byId.get(key)!);
  return {
    order: direct.concat(fringe),
    direct: direct.length,
    incomplete: ordered.size > direct.length || neighbours.size > fringe.length,
  };
}
