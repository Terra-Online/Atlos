import { tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import { districtAt, inHalo } from '#@/src/indexed/grid.ts';
import type { Approach } from '#@/src/indexed/guide.ts';
import type { Plan, RouteQuery } from '#@/src/kernel/types.ts';

export function coverage<T extends Tile & { nodes: number; seams: number }>(
  query: RouteQuery,
  regions: readonly T[],
  maxRegions: number,
  detourRegions: number,
  approach?: Approach,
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
  // A directed path can leave the straight approach even when both
  // endpoints share a district. Reserve its tail from the detour budget.
  let opening = 1;
  let suggested = 0;
  if (approach?.regions.length) {
    const usual = new Set([...ordered].slice(0, maxRegions));
    const path = new Set<string>();
    if (byId.has(tileKey(goal))) path.add(tileKey(goal));
    for (const i of approach.regions) path.add(tileKey(regions[i]));
    if (maxRegions && path.size <= maxRegions + detourRegions) {
      if ([...path].some((k) => !usual.has(k))) ordered = new Set([...path, ...ordered]);
      suggested = path.size;
      // Skip small batches that cannot yet admit the preferred arrival.
      const at = [...ordered]
        .slice(0, suggested)
        .findIndex((key) => inHalo(byId.get(key)!, approach.origin.position));
      opening = Math.min(maxRegions, at < 0 ? suggested : at + 1);
    }
  }
  const order = [...ordered].slice(0, Math.max(maxRegions, suggested)).map((k) => byId.get(k)!);
  const direct = Math.min(maxRegions, order.length);
  const covered = new Set(order.map(tileKey));
  // Each newly reached boundary can be an exit for the next ring.
  // Prefer districts adjacent to several entries in the current ring.
  let edge = order;
  let incomplete = ordered.size > order.length;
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
    const room = direct + detourRegions - order.length;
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
  // A neighbouring copy can have different local links along the same
  // route. Include those alternatives before spending the remaining time
  // on continuous refinement. This heuristic provides no optimality bound.
  function coveredRoute(plan: Plan, loaded: number) {
    if (!approach || plan.start !== approach.origin.id) return false;
    const current = order.slice(0, loaded);
    if (!approach.regions.every((i) => current.includes(regions[i]))) return false;
    return !order
      .slice(loaded, direct)
      .some(
        (r) =>
          inHalo(r, approach.origin.position) ||
          plan.actions.some((action) => inHalo(r, action.to)),
      );
  }
  return { order, direct, incomplete, omittedStart, opening, coveredRoute };
}
