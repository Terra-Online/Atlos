import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { Plan } from '#@/src/model/plan.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

export function gangliaV2LibraryPath(): string {
  return (
    process.env.GANGLIA_V2_RUST_LIBRARY ??
    fileURLToPath(new URL('../../../../.local/cache/ganglia-v2/ganglia-v2.node', import.meta.url))
  );
}

export const encode = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) =>
    ArrayBuffer.isView(item) && !(item instanceof DataView)
      ? Array.from(item as unknown as ArrayLike<number>)
      : item,
  );

type NativeInput = ReturnType<typeof nativeInput>;
export interface NativeEngine {
  solve(query: string, candidates?: (result: string | null) => void): Promise<string>;
  cancel(): void;
  stats(): string;
}
interface Tally {
  attempts: number;
  accepted: number;
  limited: boolean;
}
export interface Refinement {
  plans: Plan[];
  verification:
    | { status: 'verified'; initialCost: number; bestCost: number }
    | { status: 'unverified' };
  error?: { reason: string; index: number };
  shortcuts: Tally;
  joins: Tally;
  gaits: Tally;
  replays: number;
  cancelled: boolean;
}

interface Library {
  NativeNetwork: new (settings: string) => {
    install(key: string, data: Buffer): void;
    forget(key: string): void;
    cancel(): void;
    /** The report contains only verified improvements, including any found
     * before cancellation. Costs are absent if the incumbent was never verified. */
    refine(access: InstanceType<Library['NativeMotion']>, request: string): Promise<string>;
    search(
      keys: string[],
      request: string,
      access?: InstanceType<Library['NativeMotion']>,
    ): Promise<string>;
  };
  DistrictBuilder: new () => {
    cancel(): void;
    compile(...args: NativeInput): Promise<{
      data: Buffer;
      nodes: number;
      links: number;
      seams: number;
      arrivals: number;
      terminals: number;
    }>;
  };
  NativeEngine: new (...args: NativeInput) => NativeEngine;
  NativeMotion: new (...args: NativeInput) => {
    contacts(requests: string, placements?: string): string;
    rideEndpoints(connections: readonly string[]): string;
    execute(requests: string): string;
  };
}

// A running process keeps its loaded image even when another build replaces
// the file. Bind its digest once, alongside loading that same native module.
const loaded = new Map<string, { library: Library; sha256: string }>();
export function nativeLibrary() {
  const path = gangliaV2LibraryPath();
  let entry = loaded.get(path);
  if (!entry) {
    const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
    const library = createRequire(import.meta.url)(path) as Library;
    entry = { library, sha256 };
    loaded.set(path, entry);
  }
  return entry;
}

export function nativeInput(physical: PhysicalInput, settings: Record<string, unknown>) {
  const surfaces = physical.ground.surfaces;
  const surfaceEnds = new Uint32Array(surfaces.length);
  let vertices = 0;
  for (const [index, surface] of surfaces.entries()) {
    vertices += surface.vertices.length;
    surfaceEnds[index] = vertices;
  }
  const surfaceVertices = new Float64Array(vertices * 3);
  let offset = 0;
  for (const surface of surfaces) {
    for (const vertex of surface.vertices) {
      if (vertex.length !== 3 || vertex.some((coordinate) => !Number.isFinite(coordinate)))
        throw new Error('Invalid navigation vertex');
      surfaceVertices.set(vertex, offset);
      offset += 3;
    }
  }
  const { positions, indices, records } = physical.collision;
  const boxStarts = records
    ?.filter(({ kind, count }) => kind === 'box' && count === 12)
    .map(({ first }) => first);
  return [
    encode({
      physical: {
        ...physical,
        ground: { ...physical.ground, surfaces: [] },
        collision: { positions: [], indices: [], boxStarts },
      },
      ...settings,
    }),
    surfaceVertices,
    surfaceEnds,
    positions instanceof Float64Array ? positions : Float64Array.from(positions),
    Float64Array.from(indices),
  ] as const;
}
