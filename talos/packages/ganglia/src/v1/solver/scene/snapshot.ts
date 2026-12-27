import type { Vec3 } from '#@/src/geometry.ts';
import type { Motion, PrepareMotion } from '#@/src/model/plan.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import type {
  Corridor,
  PhysicalSnapshot,
  SceneResources,
  WindowJob,
  WindowRequest,
} from '#@/src/solver/resources.ts';

type Scope = Pick<Corridor, 'bounds' | 'tiles'>;

// Use exactly the contributing tiles. Loading the enclosing rectangle for a
// long bent route can exceed the pack budget and include unrelated geometry.
export async function routeSnapshot<Source, Job extends WindowJob>(
  resources: SceneResources<Source, Job>,
  request: WindowRequest & { source: Source },
  scopes: readonly Scope[],
  points: Vec3[],
  margin: number,
  signal?: AbortSignal,
) {
  if (!resources.physical || !scopes.length) return;
  const bounds = structuredClone(scopes[0].bounds);
  const tiles = new Map<string, Corridor['tiles'][number]>();
  for (const scope of scopes) {
    for (const i of [0, 1]) {
      bounds.min[i] = Math.min(bounds.min[i], scope.bounds.min[i]);
      bounds.max[i] = Math.max(bounds.max[i], scope.bounds.max[i]);
    }
    for (const tile of scope.tiles) {
      tiles.set(`${tile.x},${tile.z}`, tile);
      if (tiles.size > 512) return;
    }
  }
  const corridor: Corridor = {
    kind: 'corridor-proposal',
    bounds,
    tiles: [...tiles.values()],
    coarse: { regions: 0, edges: 0, path: points, halo: margin },
  };
  for (;;) {
    signal?.throwIfAborted();
    const job = await resources.query(
      request.scene,
      request.source,
      request.arrival.position,
      request.target,
      { margin, startBuild: true, corridor },
    );
    if (!job || job.status === 'failed') return;
    if (job.status === 'ready') return resources.physical(job, request);
    await resources.wait(signal);
  }
}

// A provider can declare a narrower loaded scope than the normalized facts.
// Never widen either claim when constructing the native snapshot.
function boundedInput({ input, coverage }: PhysicalSnapshot): PhysicalInput {
  if (coverage === 'complete') return input;
  const { ground } = input,
    build = ground.build;
  const bounds = structuredClone(coverage.bounds);
  if (build?.bounds)
    for (const axis of [0, 1]) {
      bounds.min[axis] = Math.max(bounds.min[axis], build.bounds.min[axis]);
      bounds.max[axis] = Math.min(bounds.max[axis], build.bounds.max[axis]);
    }
  const known = ground.tiles && new Set(ground.tiles.map(({ x, z }) => `${x},${z}`));
  const tiles = known
    ? coverage.tiles.filter(({ x, z }) => known.has(`${x},${z}`))
    : coverage.tiles;
  const cellSize = build?.cellSize ?? coverage.tileSpan;
  const tileCells = build?.tileCells ?? Math.round(coverage.tileSpan / cellSize);
  if (Math.abs(cellSize * tileCells - coverage.tileSpan) > 1e-8)
    throw new Error('Inconsistent physical tile span');
  return {
    ...input,
    ground: { ...ground, tiles, build: { ...build, bounds, cellSize, tileCells } },
  };
}

export function createSceneMotion(prepare: PrepareMotion) {
  let current: { revision: string; model: Motion } | undefined;
  return {
    get(snapshot: PhysicalSnapshot) {
      if (current?.revision !== snapshot.revision) {
        current = undefined;
        current = { revision: snapshot.revision, model: prepare(boundedInput(snapshot)) };
      }
      return current.model;
    },
    clear() {
      current = undefined;
    },
  };
}
