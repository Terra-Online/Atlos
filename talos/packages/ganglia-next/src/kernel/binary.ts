import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { PhysicalInput } from '#@/src/kernel/types.ts';

const libraryPath = fileURLToPath(new URL('../../.local/next.node', import.meta.url));

export const encode = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) =>
    ArrayBuffer.isView(item) && !(item instanceof DataView)
      ? Array.from(item as unknown as ArrayLike<number>)
      : item,
  );

type NativeInput = ReturnType<typeof nativeInput>;
declare const deviceHandle: unique symbol;
type Devices = { readonly [deviceHandle]: true };
interface NativeMotion {
  usedNavigation(): boolean;
  withNavigation(vertices: Float64Array, ends: Uint32Array): NativeMotion;
  sweeps(paths: string): string;
  contacts(requests: string, placements?: string): string;
  rideEndpoints(connections: readonly string[]): string;
  execute(requests: string, prefix: boolean): string;
}

export interface Library {
  NativeDevices: new (devices: string) => Devices;
  NativeMotion: new (...args: [...NativeInput, Devices?]) => NativeMotion;
}

// A running process keeps its loaded image even when another build replaces
// the file. Bind its digest once, alongside loading that same native module.
const loaded = new Map<string, { library: Library; sha256: string }>();
export function nativeLibrary() {
  const path = libraryPath;
  let entry = loaded.get(path);
  if (!entry) {
    const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
    const library = createRequire(import.meta.url)(path) as Library;
    entry = { library, sha256 };
    loaded.set(path, entry);
  }
  return entry;
}

export function surfaceBuffers(surfaces: PhysicalInput['ground']['surfaces']) {
  const surfaceEnds = new Uint32Array(surfaces.length);
  let vertices = 0;
  for (let i = 0; i < surfaces.length; i++) {
    vertices += surfaces[i].vertices.length;
    surfaceEnds[i] = vertices;
  }
  const surfaceVertices = new Float64Array(vertices * 3);
  let offset = 0;
  for (const surface of surfaces) {
    for (const vertex of surface.vertices) {
      if (
        vertex.length !== 3 ||
        !Number.isFinite(vertex[0]) ||
        !Number.isFinite(vertex[1]) ||
        !Number.isFinite(vertex[2])
      )
        throw new Error('Invalid navigation vertex');
      surfaceVertices[offset++] = vertex[0];
      surfaceVertices[offset++] = vertex[1];
      surfaceVertices[offset++] = vertex[2];
    }
  }
  return [surfaceVertices, surfaceEnds] as const;
}

export function nativeInput(physical: PhysicalInput, settings: Record<string, unknown>) {
  const [surfaceVertices, surfaceEnds] = surfaceBuffers(physical.ground.surfaces);
  const { positions, indices, records } = physical.collision;
  const boxStarts = records
    ?.filter(({ kind, count }) => kind === 'box' && count === 12)
    .map(({ first }) => first);
  // The kernel reconstructs contacts from geometry. Navigation portals,
  // cache receipts and source descriptions never cross the native boundary.
  // Rounded walls take precedence. Send the active constraints only once.
  const { tiles, missingTiles, build, options } = physical.ground;
  const { maxVertical, profile, walls } = options;
  return [
    encode({
      physical: {
        ...physical,
        ground: {
          build,
          tiles,
          missingTiles,
          surfaces: [],
          options: { maxVertical, profile, walls: physical.roundedWalls ? [] : walls },
        },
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
