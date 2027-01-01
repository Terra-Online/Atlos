import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isObject } from '3d-data-builder/formats/unity/values';
import type { Surface } from '3d-data-builder/ganglia';
import {
  groundBuildIdentity,
  type BuildOptions,
  type CollisionGeometry,
  type TileCache,
} from '3d-data-builder/ganglia/build';

type Source = { buildGuid: string; contentHash: string };
const validSurface = (value: unknown): value is Surface =>
  isObject(value) &&
  typeof value.id === 'string' &&
  Array.isArray(value.vertices) &&
  value.vertices.length >= 3 &&
  value.vertices.every(
    (point: unknown) => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite),
  );

/** @returns the installed geometry generator identity, independent of runtime route code */
export const groundGeneratorIdentity = async (
  readSource: (file: string) => Promise<Uint8Array> = readFile,
): Promise<string> => {
  const files = [
    // Physical exports also depend on decoding, selecting and placing source
    // geometry. SDK-only hashing could otherwise retain old bridge/floor/terrain
    // results after those importers changed. Route/search code is excluded.
    ...[
      '../commands/player-ground.ts',
      '../ground.ts',
      '../window.ts',
      '../physical-scene.ts',
      '../tile-worker.ts',
      '../../levels/facilities.ts',
      '../../levels/scene.ts',
      '../../levels/source.ts',
      '../../levels/facts.ts',
      '3d-data-builder/install/world-index',
      '3d-data-builder/game/script-drivers',
      '3d-data-builder/game/collision-inputs',
      '3d-data-builder/game/collision-ground',
      '3d-data-builder/game/dynamic/ink-road-collision',
      '3d-data-builder/game/dynamic/dynamic-grids',
      '3d-data-builder/game/state/game-state',
      '3d-data-builder/game/state/scene-conditions',
      '3d-data-builder/game/prefab-support',
      '3d-data-builder/game/circular-rotations',
      './static-supports.ts',
      './rainbow-bridge-support.ts',
      '3d-data-builder/game/interactives/interactive-facilities',
      '3d-data-builder/game/state/scenery-variants',
      '3d-data-builder/ganglia/model/circular-support',
      '3d-data-builder/game/dynamic/dynamic-structures',
      '3d-data-builder/game/interactives/view-state-poses',
      './moving-supports.ts',
      './forklift-supports.ts',
      './seesaw-supports.ts',
      './swept-supports.ts',
      '3d-data-builder/ganglia/model/supports',
      '3d-data-builder/game/traversal-devices',
      '3d-data-builder/game/interactives/curve-move',
      './water-supports.ts',
      '3d-data-builder/game/water/water-volumes',
      '3d-data-builder/game/water/water-volume-scripts',
      '3d-data-builder/game/interactives/lifters',
      '3d-data-builder/game/interactives/component-params',
      './following-supports.ts',
      './floor-supports.ts',
      '3d-data-builder/game/prefabs/pose-paths',
      '3d-data-builder/install/assets/asset-decode',
      '3d-data-builder/install/layout',
    ].map((file) => fileURLToPath(import.meta.resolve(file))),
    ...[
      'endfield/level-interactives',
      'endfield/level-splines',
      'endfield/collision-heightfield',
      'endfield/ecs-collider',
      'endfield/streaming-chunk-data',
      'endfield/init-chunk-data',
      'endfield/dynamic-scene',
      'unity/collision-mesh',
      'unity/convex-mesh',
      'unity/mesh',
      'unity/transform',
      'hg/terrain',
      'binary/binary-reader',
    ].map((file) => fileURLToPath(import.meta.resolve(`3d-data-builder/formats/${file}`))),
  ];
  const generator = createHash('sha256')
    .update(await groundBuildIdentity())
    .update('\0');
  for (const bytes of await Promise.all(files.map((file) => readSource(file)))) {
    generator.update(bytes).update('\0');
  }
  return generator.digest('hex');
};

/**
 * @param directory local content-addressed tile storage
 * @param source immutable collision build binding
 * @returns a disk cache keyed by exact padded geometry and physical build settings
 * @throws if the installed generator identity cannot be read
 */
export const groundTileCache = async (
  directory: string,
  source: Source,
  modelBytes?: number,
): Promise<TileCache> => {
  const identity = await groundGeneratorIdentity();
  const keyFor = (geometry: CollisionGeometry, options: BuildOptions) => {
    const hash = createHash('sha256')
      .update(JSON.stringify({ version: 1, source, modelBytes, generator: identity, options }))
      .update(JSON.stringify([geometry.positions.length, geometry.indices.length]));
    const positions = Float64Array.from(geometry.positions),
      indices = Uint32Array.from(geometry.indices);
    hash.update(Buffer.from(positions.buffer));
    hash.update(Buffer.from(indices.buffer));
    return hash.digest('hex');
  };
  const pathFor = (key: string) => resolve(directory, key.slice(0, 2), `${key}.json`);
  return {
    async load(geometry, options) {
      const key = keyFor(geometry, options);
      try {
        const record: unknown = JSON.parse(await readFile(pathFor(key), 'utf8'));
        if (!isObject(record) || record.key !== key || !Array.isArray(record.surfaces)) {
          return null;
        }
        const ids = new Set<string>();
        const surfaces: Surface[] = [];
        for (const value of record.surfaces) {
          const surface: unknown = value;
          if (!validSurface(surface) || ids.has(surface.id)) {
            return null;
          }
          ids.add(surface.id);
          surfaces.push(surface);
        }
        return surfaces;
      } catch {
        return null;
      }
    },
    async save(geometry, options, surfaces) {
      const key = keyFor(geometry, options),
        path = pathFor(key),
        temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(temporary, JSON.stringify({ key, surfaces }));
        await rename(temporary, path);
      } catch (error) {
        console.warn('unable to retain physical tile cache', error);
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
    },
  };
};
