import { tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import { districtAt } from '#@/src/indexed/grid.ts';
import type { RouteQuery } from '#@/src/kernel/types.ts';

export function coverage<T extends Tile & { nodes: number; seams: number }>(
  query: RouteQuery,
  regions: readonly T[],
  maxRegions: number,
  detourRegions: number,
  guide: readonly number[] = [],
) {
  const goal = districtAt(query.goal);
  const byId = new Map(regions.map((r) => [tileKey(r), r]));
  let ordered = new Set<string>();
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
  // Leave short approaches alone when the ordinary search already covers
  // the suggested corridor. A required detour can otherwise be far beyond
  // any of the nearest districts, even for two points in the same one.
  let opening = 1;
  if (guide.length) {
    const usual = new Set([...ordered].slice(0, maxRegions));
    const path = new Set<string>();
    if (byId.has(tileKey(goal))) path.add(tileKey(goal));
    for (const i of guide) path.add(tileKey(regions[i]));
    if (path.size <= maxRegions && [...path].some((k) => !usual.has(k))) {
      ordered = new Set([...path, ...ordered]);
      // The guided approach needs the far end of the corridor to attach.
      opening = path.size;
    }
  }
  const direct = [...ordered].slice(0, maxRegions).map((k) => byId.get(k)!);
  const covered = new Set(direct.map(tileKey));
  // Each newly reached boundary can be an exit for the next ring.
  // Prefer districts adjacent to several entries in the current ring.
  const order = [...direct];
  let edge = direct;
  let incomplete = ordered.size > direct.length;
  while (edge.length) {
    const neighbours = new Map<string, number>();
    for (const region of edge) {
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
    const room = direct.length + detourRegions - order.length;
    incomplete ||= neighbours.size > room;
    edge = [...neighbours]
      .sort(([a, p], [b, q]) => q - p || distance(byId.get(a)!) - distance(byId.get(b)!))
      .slice(0, room)
      .map(([key]) => byId.get(key)!);
    for (const region of edge) {
      covered.add(tileKey(region));
      order.push(region);
    }
  }
  const omittedStart = starts.some((s) => !covered.has(tileKey(s)) && byId.get(tileKey(s))?.nodes);
  return { order, direct: direct.length, incomplete, omittedStart, opening };
}
