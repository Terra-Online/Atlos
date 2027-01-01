import { distance } from '@opendfieldmap/ganglia-data/model/placement';
import { tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import { planWindow, chordTiles, windowFor } from '#@/src/data/window.ts';
import { type World, WindowLimit } from '#@/src/data/world.ts';
import type { prepareWindows } from '#@/src/kernel/native.ts';
import type { PhysicalInput, Request, Execution, Vec3 } from '#@/src/kernel/types.ts';
import { snapshot, type Conditions } from '#@/src/solver.ts';

export function accessTo(
  world: Pick<World, 'span' | 'withWindow'> & Partial<Pick<World, 'withSurfaces'>>,
  makeMotion: ReturnType<typeof prepareWindows>,
  conditions: Conditions,
  checkpoint: () => void,
  boxes: NonNullable<PhysicalInput['devices']>['followingSupports'] = [],
) {
  type Motion = ReturnType<typeof makeMotion>['motion'];
  const projected = new Set<string>();
  type WindowAccess = { key: string; model: Motion; complete?: () => Promise<Motion> };
  let last: WindowAccess | undefined;
  async function complete(entry: WindowAccess) {
    if (!entry.complete) return entry.model;
    const model = await entry.complete();
    checkpoint();
    last = { key: entry.key, model };
    return model;
  }
  async function load(tiles: Tile[], signal: AbortSignal, deferNavigation = false) {
    checkpoint();
    if (!tiles.length || tiles.length > 512) return;
    const window = windowFor(tiles, world.span);
    const key = window.tiles.map(tileKey).join(';');
    if (last?.key === key) return deferNavigation ? last.model : complete(last);
    const { withSurfaces } = world;
    deferNavigation &&= !!withSurfaces;
    last = undefined;
    const prepared = await world.withWindow(
      { ...window, deferNavigation },
      (input) => {
        checkpoint();
        return makeMotion(snapshot(input, conditions));
      },
      signal,
      () => undefined,
    );
    checkpoint();
    if (!prepared) return;
    last = {
      key,
      model: prepared.motion,
      complete:
        deferNavigation && withSurfaces
          ? () => withSurfaces(window, prepared.withNavigation, signal)
          : undefined,
    };
    return last.model;
  }
  async function prepare(request: Request, signal: AbortSignal) {
    const start = request.query.starts.find((a) => a.id === request.plan.start);
    return load(
      planWindow(world, request, boxes).tiles,
      signal,
      !start?.groundRange && !projected.has(request.plan.start),
    );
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
    const result = model.execute([request])[0];
    // A lookup can affect either verdict, even when navigation only chooses
    // between two contacts. Discard the provisional replay in both cases.
    if (!last?.complete || !model.native.usedNavigation()) return result;
    projected.add(request.plan.start);
    const full = await complete(last);
    return full.execute([request])[0];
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
  async function local(
    points: readonly Vec3[],
    signal: AbortSignal,
    gaps: readonly [Vec3, Vec3][] = [],
  ) {
    const tiles = new Map<string, Tile>();
    for (const p of points)
      for (const t of chordTiles(p, p, margin, world.span)) tiles.set(tileKey(t), t);
    // Gap bounds cover both contact patches. Include the same sweep
    // allowance as replay, including the interior of a diagonal jump.
    for (const [a, b] of gaps)
      for (const t of chordTiles(a, b, 2, world.span)) tiles.set(tileKey(t), t);
    if (tiles.size > 512) throw new WindowLimit('Attachment tile limit');
    return load([...tiles.values()], signal);
  }
  return { prepare, execute, placementSpawns, local };
}
