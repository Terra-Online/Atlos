import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { SceneNavigation, Wall, Vec3 } from '@opendfieldmap/ganglia';
import {
  manifestName,
  collisionName,
  groundName,
  gridTiles,
  sha256,
  tileKey,
  type Source,
  type StaticSupportMesh,
  type Manifest,
} from '@opendfieldmap/ganglia/scene-pack';

import type { PhysicalInput } from '#@/src/kernel/types.ts';

import { openGameAdapter } from '../../../ganglia/bench/adapters/ganglia-v1/scene.ts';
import { parseInputIndex } from '../../../ganglia/bench/mechanisms/input-index.ts';
import { openSceneLoader, type Window } from '../../../ganglia/bench/scene-data/loader.ts';

export type { Window, Source };
export interface MapOptions {
  dataRoot: string;
  extractor: string;
  scene: string;
  source?: Source;
  memoryBytes?: number;
}
export type World = Awaited<ReturnType<typeof openWorld>>;
export class WindowLimit extends Error {}

// Share the pack reader and the game's normalization step. Only world facts
// cross this boundary. No search preparation or query history is required.
export async function openWorld({
  dataRoot,
  extractor,
  scene,
  source: expected,
  memoryBytes = 512 * 1024 ** 2,
}: MapOptions) {
  const index = parseInputIndex(
    JSON.parse(await readFile(join(dataRoot, 'input-index.json'), 'utf8')),
  );
  if (!Object.hasOwn(index.inputs, scene) || !/^[-\w]+$/.test(scene))
    throw new Error('Unknown scene ' + scene);
  const directory = resolve(dataRoot, index.inputs[scene].directory);
  const routing = join(dataRoot, 'routing');
  const files = {
    ground: join(directory, groundName),
    collision: join(directory, collisionName),
    movement: join(routing, 'movement-settings-current.json'),
    devices: join(routing, scene + '-traversal-devices.json'),
  };
  const hashes: Record<string, string> = {};
  async function read<T>(path: string) {
    const bytes = await readFile(path);
    hashes[basename(path)] = sha256(bytes);
    return JSON.parse(bytes.toString()) as T;
  }
  const { source } = await read<Manifest>(join(directory, manifestName));
  if (expected && !isDeepStrictEqual(source, expected))
    throw new Error('Requested world does not match this pack');
  const movement = await read<{
    source: Source;
    defaultProfile: PhysicalInput['ground']['options']['profile'];
    sustainedSprint: PhysicalInput['locomotion'];
  }>(files.movement);
  const devices = await read<{
    scene: string;
    source: Source;
    staticSupports?: StaticSupportMesh[];
  }>(files.devices);
  const {
    scene: name,
    source: navSource,
    options,
  } = await read<SceneNavigation & { scene: string; source: Source }>(
    join(routing, scene + '-ground-all.json'),
  );
  if (
    name !== scene ||
    devices.scene !== scene ||
    ![navSource, devices.source, movement.source].every((s) => isDeepStrictEqual(s, source)) ||
    !isDeepStrictEqual(options.profile, movement.defaultProfile)
  )
    throw new Error('Incompatible navigation, device or movement data');
  const adapter = await openGameAdapter(extractor);
  const loader = await openSceneLoader(
    directory,
    scene,
    source,
    memoryBytes,
    devices.staticSupports,
  );
  const { settings, selection, tiles } = loader.manifest;
  if (
    !isDeepStrictEqual(settings.profile, movement.defaultProfile) ||
    loader.digest !== hashes[manifestName]
  ) {
    await loader.close();
    throw new Error('Incompatible or changed physical pack');
  }
  const span = settings.cellSize * settings.tileCells;
  const contains = (t: { x: number; z: number }) => Object.hasOwn(tiles, tileKey(t));
  const inputs = {
    scene,
    source,
    hashes,
    adapter: adapter.gameAdapterSha256,
    geometry: adapter.kernelSha256,
  };
  const binding = sha256(Buffer.from(JSON.stringify(inputs)));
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
        const values = new Map<string, unknown>([
          [
            files.ground,
            {
              ...identity,
              version: 1,
              build,
              surfaces: raw.ground.surfaces,
              tiles: raw.ground.tiles,
              options: {
                ...options,
                profile: settings.profile,
                portals: raw.ground.portals,
                walls: raw.collision.walls,
                locomotion: movement.sustainedSprint,
              },
            },
          ],
          [
            files.collision,
            { ...raw.collision, ...identity, options: build, exclusions: raw.collision.walls },
          ],
          [files.movement, movement],
          [files.devices, devices],
        ]);
        const position: Vec3 = [
          (window.min[0] + window.max[0]) / 2,
          0,
          (window.min[1] + window.max[1]) / 2,
        ];
        const { input } = await adapter.preparePhysicalRoute(
          files,
          {
            scene,
            source,
            arrival: { id: 'origin', position, state: 'available', cost: 0 },
            target: position,
            walls: [...(options.walls ?? []), ...walls],
          },
          {
            cache: {
              begin: async () => region.revision,
              read: async (_slot: string, path: string) => values.get(path),
            },
          },
        );
        if (!input) throw new Error('Missing normalized input');
        signal?.throwIfAborted();
        return use({
          ...input,
          ground: { ...input.ground, missingTiles: requested.filter((t) => !contains(t)) },
        });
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
    binding,
    loader,
    inputs,
    locomotion: movement.sustainedSprint,
    span,
    settings,
    tiles: Object.keys(tiles).map((k) => {
      const [x, z] = k.split(',').map(Number);
      return { x, z };
    }),
    contains,
    withWindow,
    close: loader.close,
    stats: loader.stats,
  };
}
