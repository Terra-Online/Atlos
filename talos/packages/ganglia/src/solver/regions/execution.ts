import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import { distance, shifted, vector } from '#@/src/model/placement.ts';
import type { Execution, Request, Rules } from '#@/src/model/plan.ts';
import { supportBounds } from '#@/src/model/supports.ts';
import type { InteractionGoal } from '#@/src/movement.ts';
import type { GroundArrival } from '#@/src/route.ts';
import { tileKey, WindowCapacity, type Tile } from '#@/src/scene-pack.ts';
import type { FollowingSupport, PhysicalInput } from '#@/src/solver/physical.ts';
import { chordTiles, type District, windowFor } from '#@/src/solver/regions/grid.ts';

export interface Terrain {
  tiles: readonly Tile[];
  withWindow<T>(
    window: District['window'],
    use: (input: PhysicalInput) => Promise<T>,
    signal?: AbortSignal,
    onEmpty?: () => T,
  ): Promise<T>;
}

export interface IndexedTerrain extends Terrain {
  anchors: readonly Pick<GroundArrival, 'id' | 'position' | 'groundRange'>[];
  targets: readonly { goal: Vec3; interaction: InteractionGoal }[];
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

export function createExecution(
  world: Terrain,
  rules: Rules = 'default',
  boxes: readonly FollowingSupport[] = [],
) {
  const source = new Set(world.tiles.map(tileKey));
  const supports = new Map(boxes.map((b) => [b.id, b]));
  type Model = ReturnType<typeof prepareMotion>;
  let warm: { key: string; model: Model } | undefined;

  function collect(selected: Map<string, Tile>, a: Vec3, b: Vec3, margin: number) {
    for (const tile of chordTiles(a, b, margin)) {
      const key = tileKey(tile);
      if (source.has(key)) selected.set(key, tile);
    }
  }

  async function load(window: District['window'], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const key = window.tiles.map(tileKey).join(';');
    if (warm?.key === key) return warm.model;
    warm = undefined;
    const model = await world.withWindow(
      window,
      async (physical) => prepareMotion(physical, rules),
      signal,
      () => undefined,
    );
    signal?.throwIfAborted();
    if (model) warm = { key, model };
    return model;
  }

  // The same control sequence must see the same snapshot when rechecked
  // alone, regardless of which other candidates the worker published.
  async function prepare(request: Request, signal?: AbortSignal) {
    const selection = new Map<string, Tile>();
    try {
      trace(request, (a, b) => collect(selection, a, b, 2));
      // Placement admission checks both the vacated volume and the whole
      // new footprint. They can be far from every footstep in the plan.
      for (const pick of request.plan.placements ?? []) {
        const box = supports.get(pick.device);
        if (!box) continue;
        const { min, max } = supportBounds(box.bodies);
        const shift = vector((i) => pick.position[i] - box.spawn[i]);
        collect(selection, min, max, 0.1);
        collect(selection, shifted(min, shift), shifted(max, shift), 0.1);
      }
      if (!selection.size) return 'source-missing';
      if (selection.size > 512) return 'window-capacity';
      return (await load(windowFor([...selection.values()]), signal)) ?? 'support';
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof WindowCapacity) return 'window-capacity';
      throw error;
    }
  }

  async function execute(requests: readonly Request[], signal?: AbortSignal): Promise<Execution[]> {
    const results: Execution[] = [];
    for (const request of requests) {
      signal?.throwIfAborted();
      const model = await prepare(request, signal);
      if (typeof model === 'string') results.push({ status: 'missing', reason: model, index: 0 });
      else results.push(...model.execute([request]));
    }
    signal?.throwIfAborted();
    return results;
  }

  // Load source geometry for every box whose allowed displacement could
  // reach this window. The native search decides which launches to try.
  const margin = 14;
  function placementSpawns(goal: Vec3) {
    return boxes
      .filter((b) => b.geometryKind === 'box' && distance(b.spawn, goal) <= b.maxDistance + margin)
      .map((b) => b.spawn);
  }

  async function local(points: readonly Vec3[], signal?: AbortSignal) {
    const selected = new Map<string, Tile>();
    for (const p of points) collect(selected, p, p, margin);
    if (!selected.size || selected.size > 512) return;
    return load(windowFor([...selected.values()]), signal);
  }

  return {
    execute,
    local,
    placementSpawns,
    prepare,
    clear() {
      warm = undefined;
    },
  };
}
