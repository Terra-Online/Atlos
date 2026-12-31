import { physicalTileSpan as defaultSpan } from '@opendfieldmap/ganglia-data/model/coverage';
import { shifted, vector } from '@opendfieldmap/ganglia-data/model/placement';
import { supportBounds } from '@opendfieldmap/ganglia-data/model/supports';
import { gridTiles, tileKey, type Tile, type Bounds } from '@opendfieldmap/ganglia-data/scene-pack';

import { WindowLimit, type World } from '#@/src/data/world.ts';
import type { Request, Vec3 } from '#@/src/kernel/types.ts';
export function windowFor(
  tiles: Tile[],
  physicalTileSpan = defaultSpan,
): Bounds & { tiles: Tile[] } {
  if (!tiles.length) throw new Error('Empty tile selection');
  const xs = tiles.map((tile) => tile.x),
    zs = tiles.map((tile) => tile.z);
  return {
    min: [Math.min(...xs) * physicalTileSpan, Math.min(...zs) * physicalTileSpan],
    max: [(Math.max(...xs) + 1) * physicalTileSpan, (Math.max(...zs) + 1) * physicalTileSpan],
    tiles: tiles.sort((a, b) => a.z - b.z || a.x - b.x),
  };
}

/** The model checks the full swept AABB, even on a diagonal. The union of
 * per-action rectangles stays sparse across a multi-action trip. */
export function chordTiles(a: Vec3, b: Vec3, pad: number, physicalTileSpan = defaultSpan) {
  const span = physicalTileSpan;
  const bounds: Bounds = {
    min: [Math.min(a[0], b[0]) - pad, Math.min(a[2], b[2]) - pad],
    max: [Math.max(a[0], b[0]) + pad, Math.max(a[2], b[2]) + pad],
  };
  const count = (i: number) =>
    Math.floor(bounds.max[i] / span) - Math.floor(bounds.min[i] / span) + 1;
  if (
    ![...bounds.min, ...bounds.max].every((n) => Number.isSafeInteger(Math.floor(n / span))) ||
    count(0) * count(1) > 512
  )
    throw new WindowLimit('Action exceeds physical window capacity');
  return gridTiles(bounds, span, true);
}

// Trace the chosen controls. Including every unused arrival in the physical
// snapshot would turn even a short local walk into a map-sized rectangle.
function trace({ query, plan }: Request, add: (from: Vec3, to: Vec3) => void) {
  let at = query.starts.find((s) => s.id === plan.start)?.position;
  if (!at) return;
  add(at, at);
  for (const a of plan.actions) {
    if (a.from) add(at, a.from);
    const from = a.from ?? at;
    if (
      'control' in a &&
      a.control &&
      'horizontalWaypoint' in a.control &&
      a.control.horizontalWaypoint
    ) {
      const [x, z] = a.control.horizontalWaypoint;
      const via: Vec3 = [x, from[1], z];
      add(from, via);
      add(via, a.to);
    } else add(from, a.to);
    at = a.to;
  }
  add(query.goal, query.goal);
  for (const p of plan.placements ?? []) add(p.position, p.position);
}

export function planWindow(
  world: Pick<World, 'span'>,
  request: Request,
  boxes: NonNullable<Awaited<ReturnType<typeof deviceFacts>>>['followingSupports'] = [],
) {
  const selection = new Map<string, Tile>();
  function collect(a: Vec3, b: Vec3, pad: number) {
    for (const tile of chordTiles(a, b, pad, world.span)) selection.set(tileKey(tile), tile);
    if (selection.size > 512) throw new WindowLimit('Plan exceeds tile limit');
  }
  trace(request, (a, b) => collect(a, b, 2));
  for (const pick of request.plan.placements ?? []) {
    const box = boxes.find((b) => b.id === pick.device);
    if (!box) continue;
    const { min, max } = supportBounds(box.bodies);
    const delta = vector((i) => pick.position[i] - box.spawn[i]);
    collect(min, max, 0.1);
    collect(shifted(min, delta), shifted(max, delta), 0.1);
  }
  if (!selection.size) throw new WindowLimit('No origin');
  return windowFor([...selection.values()], world.span);
}
export async function deviceFacts(world: World) {
  // The adapter normalizes the scene's entire device catalog for each window.
  for (const tile of world.tiles) {
    const facts = await world.withWindow(
      windowFor([tile], world.span),
      (input) => ({ devices: input.devices }),
      undefined,
      () => undefined,
    );
    if (facts) return facts.devices;
  }
  throw new WindowLimit('No populated scene tiles');
}
