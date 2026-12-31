import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { inspect, id, lease } from '#@/src/cache.ts';
import type { gameplayCatalog } from '#@/src/catalog.ts';
import type { Facts } from '#@/src/facts.ts';
import type { Wall } from '#@/src/geometry.ts';
import { openSceneLoader, type Window } from '#@/src/loader.ts';
import type { PhysicalInput } from '#@/src/physical.ts';
import type { Snapshot } from '#@/src/prepare.ts';
import {
  manifestName,
  groundName,
  collisionName,
  type Source,
  gridTiles,
  tileKey,
  type Tile,
} from '#@/src/scene-pack.ts';
import { unpack, type Pack } from '#@/src/unmanaged.ts';

export type { Window, Source };
export type MapOptions = { source?: Source; memoryBytes?: number } & (
  | Pack
  | { scene: string; snapshot: Snapshot }
);
export type World = Awaited<ReturnType<typeof openWorld>>;
export class WindowLimit extends Error {}

async function managed(snapshot: Snapshot) {
  const { scene, source, physics, catalog } = snapshot;
  if (resolve(catalog.directory, '..') !== resolve(physics.directory, '..'))
    throw Error('Snapshot components use different stores');
  const parts = [];
  for (const kind of ['physics', 'catalog'] as const) {
    const ref = snapshot[kind];
    const r = await inspect(ref.directory, ref.key);
    const files = new Set(r.files.map((f) => f.name));
    const required =
      kind === 'catalog'
        ? ['catalog.json']
        : ['facts.json', manifestName, groundName, collisionName];
    if (required.some((file) => !files.has(file))) throw Error('Incomplete ' + kind + ' receipt');
    parts.push([r.inputs.client, r.inputs.extractor]);
    if (
      r.kind !== kind ||
      id(r) !== ref.content ||
      r.inputs.scene !== scene ||
      !isDeepStrictEqual(source, r.inputs.source)
    )
      throw Error('Changed or incompatible ' + kind + ' snapshot');
  }
  if (!isDeepStrictEqual(parts[0], parts[1]))
    throw Error('Catalog and physics use different clients or extractors');
  const facts: Facts = JSON.parse(await readFile(join(physics.directory, 'facts.json'), 'utf8'));
  const data: ReturnType<typeof gameplayCatalog> = JSON.parse(
    await readFile(join(catalog.directory, 'catalog.json'), 'utf8'),
  );
  if (
    !isDeepStrictEqual(source, data.catalog.source) ||
    !isDeepStrictEqual(facts.source, source) ||
    data.catalog.scene !== scene
  )
    throw Error('Catalog and physics differ');
  return { facts, catalog: data, directory: physics.directory };
}

export async function openWorld(map: MapOptions) {
  const { scene, source: expected, memoryBytes = 512 * 1024 ** 2 } = map;
  const release =
    'snapshot' in map ? await lease(resolve(map.snapshot.physics.directory, '../..')) : undefined;
  try {
    const { facts, catalog, directory } =
      'snapshot' in map ? await managed(map.snapshot) : await unpack(map);
    const { source, options } = facts;
    if (facts.scene !== scene || (expected && !isDeepStrictEqual(source, expected)))
      throw Error('Requested world does not match this pack');
    const loader = await openSceneLoader(
      directory,
      scene,
      source,
      memoryBytes,
      facts.staticSupports,
    );
    const { settings, selection, tiles } = loader.manifest;
    if (!isDeepStrictEqual(settings.profile, options.profile)) {
      await loader.close();
      throw Error('Incompatible physical profile');
    }
    const span = settings.cellSize * settings.tileCells;
    const contains = (t: Tile) => Object.hasOwn(tiles, tileKey(t));
    const inputs = { scene, source, manifest: loader.digest, facts: id(facts) };
    const binding = id(inputs);
    async function withWindow<T>(
      window: Window,
      use: (snapshot: PhysicalInput) => T | Promise<T>,
      signal?: AbortSignal,
      empty?: () => T,
      walls: Wall[] = [],
    ): Promise<T> {
      signal?.throwIfAborted();
      if (!window.tiles?.length && [0, 1].some((i) => (window.max[i] - window.min[i]) / span > 512))
        throw new WindowLimit('Window exceeds tile limit');
      const requested = window.tiles?.length ? window.tiles : gridTiles(window, span);
      if (requested.length > 512) throw new WindowLimit('Window exceeds tile limit');
      const loaded = requested.filter(contains);
      if (!loaded.length) {
        if (empty) return empty();
        throw new WindowLimit('No source tiles in requested window');
      }
      const region = loader.describe({ ...window, tiles: loaded });
      return loader
        .withWindow({ ...region.bounds, tiles: region.tiles }, signal, async (raw) => {
          if (!raw.collision.indices.length) {
            if (empty) return empty();
            throw new WindowLimit('No collision geometry in physical window');
          }
          const build = { ...settings, bounds: region.bounds, tiles: region.tiles };
          const identity = { scene, source, selection, coverage: raw.collision.coverage };
          const constraints = [...raw.collision.walls, ...options.walls, ...walls];
          // These arrays were freshly assembled for this window. Reverse upward
          // triangles on non-walkable shapes without modifying resident blocks.
          const { indices, positions, records } = raw.collision;
          for (const { first, count, walkable } of records) {
            if (walkable !== false) continue;
            for (let i = 3 * first; i < 3 * (first + count); i += 3) {
              const a = 3 * indices[i],
                b = 3 * indices[i + 1],
                c = 3 * indices[i + 2];
              if (
                (positions[b + 2] - positions[a + 2]) * (positions[c] - positions[a]) >
                (positions[b] - positions[a]) * (positions[c + 2] - positions[a + 2])
              ) {
                [indices[i + 1], indices[i + 2]] = [indices[i + 2], indices[i + 1]];
              }
            }
          }
          const input = {
            ground: {
              ...identity,
              build,
              surfaces: raw.ground.surfaces,
              tiles: raw.ground.tiles,
              options: {
                ...options,
                profile: settings.profile,
                portals: raw.ground.portals,
                walls: constraints,
                locomotion: facts.locomotion,
              },
              missingTiles: requested.filter((t) => !contains(t)),
            },
            collision: {
              ...raw.collision,
              ...identity,
              options: build,
              exclusions: raw.collision.walls,
            },
            movement: facts.motion,
            locomotion: facts.locomotion,
            roundedWalls: constraints,
            devices: facts.devices,
          };
          signal?.throwIfAborted();
          return use(input);
        })
        .catch((e: unknown) => {
          if (e instanceof Error && e.message.startsWith('Physical window exceeds memory budget'))
            throw new WindowLimit(e.message);
          throw e;
        });
    }
    return {
      scene,
      source,
      catalog,
      unsupported: facts.unsupported,
      binding,
      loader,
      inputs,
      locomotion: facts.locomotion,
      span,
      settings,
      tiles: Object.keys(tiles).map((k) => {
        const [x, z] = k.split(',').map(Number);
        return { x, z };
      }),
      contains,
      withWindow,
      async close() {
        try {
          await loader.close();
        } finally {
          release?.();
        }
      },
      stats: loader.stats,
    };
  } catch (error) {
    release?.();
    throw error;
  }
}

export { parseInputIndex, type InputIndex } from '#@/src/unmanaged.ts';
