import { distance } from '@opendfieldmap/ganglia-data/model/placement';
import { tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import { planWindow, chordTiles, windowFor } from '#@/src/data/window.ts';
import { type World, WindowLimit } from '#@/src/data/world.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { PhysicalInput, Rules, Request, Execution, Vec3 } from '#@/src/kernel/types.ts';
import { snapshot, type Conditions } from '#@/src/solver.ts';

export function accessTo(
  world: Pick<World, 'span' | 'withWindow'>,
  rules: Rules,
  conditions: Conditions,
  checkpoint: () => void,
  boxes: NonNullable<PhysicalInput['devices']>['followingSupports'] = [],
) {
  type Motion = ReturnType<typeof prepareMotion>;
  let last: { key: string; model: Motion } | undefined;
  async function load(tiles: Tile[], signal: AbortSignal) {
    checkpoint();
    if (!tiles.length || tiles.length > 512) return;
    const window = windowFor(tiles, world.span);
    const key = window.tiles.map(tileKey).join(';');
    if (last?.key === key) return last.model;
    last = undefined;
    const model = await world.withWindow(
      window,
      (input) => {
        checkpoint();
        return prepareMotion(snapshot(input, conditions), rules);
      },
      signal,
      () => undefined,
    );
    checkpoint();
    if (model) last = { key, model };
    return model;
  }
  async function prepare(request: Request, signal: AbortSignal) {
    return load(planWindow(world, request, boxes).tiles, signal);
  }
  async function execute(request: Request, signal: AbortSignal): Promise<Execution> {
    if (
      request.plan.placements?.some(
        (p) => conditions.movable && !conditions.movable.includes(p.device),
      )
    )
      return { status: 'rejected', reason: 'placement', index: 0 };
    const model = await prepare(request, signal);
    if (!model) return { status: 'missing', reason: 'no physical coverage', index: 0 };
    return model.execute([request])[0];
  }
  const margin = 14;
  function placementSpawns(goal: Vec3) {
    return boxes
      .filter(
        (b) =>
          (!conditions.movable || conditions.movable.includes(b.id)) &&
          b.geometryKind === 'box' &&
          distance(b.spawn, goal) <= b.maxDistance + margin,
      )
      .map((b) => b.spawn);
  }
  async function local(points: readonly Vec3[], signal: AbortSignal) {
    const tiles = new Map<string, Tile>();
    for (const p of points)
      for (const t of chordTiles(p, p, margin, world.span)) tiles.set(tileKey(t), t);
    if (tiles.size > 512) throw new WindowLimit('Attachment tile limit');
    return load([...tiles.values()], signal);
  }
  return { prepare, execute, placementSpawns, local };
}
