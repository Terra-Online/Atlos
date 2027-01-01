import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { type Client, unchanged } from '@atlos/game-client';
import { readDynamicScene } from '@endfield/formats/endfield/dynamic-scene';
import { withContext } from '@endfield/install/context';
import { VfsGroup } from '@endfield/install/vfs';

import { checkSpace, GiB } from '#@/src/cache.ts';
import { select } from '#@/src/client.ts';
import { type Movement, type Traversal, normalize } from '#@/src/facts.ts';
import { openSceneLoader } from '#@/src/loader.ts';
import { physicalTileSpan } from '#@/src/model/coverage.ts';
import { gridTiles, tileKey, manifestName, collisionName, groundName } from '#@/src/scene-pack.ts';
import { run, type Command } from '#@/src/tool.ts';

export const profiles = {
  map01: {
    navigationMask: 1177,
    states: [0, 1, 4, 5, 8, 11],
    models: 3327,
    static: 102,
    moving: 110,
  },
  map02: {
    navigationMask: 842,
    states: [0, 2, 4, 7, 9, 10],
    models: 4605,
    static: 245,
    moving: 164,
  },
};
export type Scene = keyof typeof profiles;
// Bad row strides can silently drop most models before the first out-of-bounds read.
export async function probe(client: Client, scene: Scene) {
  await withContext(client.config, async ({ world, vfs }) => {
    const m = await world.manifest();
    if (m.guid !== client.source.buildGuid || m.contentHash !== client.source.contentHash)
      throw Error('Changed game build');
    const stride = await world.modelStride();
    const paths = await world.pathLookup();
    const kind = VfsGroup.DynamicStreaming;
    let count = 0,
      missing = 0;
    for (const file of (await vfs.group(kind)).catalog.names()) {
      if (!file.startsWith('Data/DynamicStreaming/PC/Scene/' + scene + '/fb_main_')) continue;
      for (const grid of readDynamicScene(await vfs.read(kind, file), stride).grids)
        for (const model of grid.models) {
          count++;
          if (!paths(model.pathHash)) missing++;
        }
    }
    if (missing || count !== profiles[scene].models)
      throw Error(
        'Dynamic model layout mismatch: ' + scene + ' found ' + count + ', unresolved ' + missing,
      );
  });
}

export async function fromGame<T>(
  client: Client,
  dir: string,
  command: Command,
  scene?: string,
): Promise<T> {
  const file = join(dir, command + '.json');
  await run(client.config, command, [...(scene ? [scene] : []), '-o', file]);
  return JSON.parse(await readFile(file, 'utf8'));
}

export interface Producer {
  compatibility: string;
  open(
    client: Client,
    root: string,
    scene: Scene,
  ): Promise<{
    provenance?: Record<string, unknown>;
    travel(): Promise<unknown>;
    interactions(): Promise<unknown>;
    /** Read both outputs in one pass when the producer supports it. */
    catalog?(): Promise<{ travel: unknown; interactions: unknown }>;
    physics(dir: string): Promise<void>;
    check(): Promise<void>;
  }>;
}

export async function catalogInputs(client: Client, scene: Scene) {
  const { readLevels } = await import('3d-data-builder/levels');
  return withContext(client.config, (ctx) =>
    readLevels(ctx, { travel: true, interactions: scene }),
  );
}

// Keep the level decoder off the offline plan and snapshot-open paths.
export const game: Producer = {
  compatibility: 'pc164-v1',
  async open(client, root, scene) {
    await select(root, client.identity);
    if (Number(process.versions.node.split('.')[0]) < 26)
      throw Error('Game extraction requires Node 26.');
    const { readLevels } = await import('3d-data-builder/levels');
    let tested: Promise<void> | undefined;
    const test = () => (tested ??= probe(client, scene));
    return {
      provenance: { tool: '3d-data-builder/levels', modelBytes: 96 },
      async travel() {
        const { travel } = await withContext(client.config, (ctx) =>
          readLevels(ctx, { travel: true }),
        );
        await unchanged(client);
        return travel;
      },
      async interactions() {
        await test();
        const { interactions } = await withContext(client.config, (ctx) =>
          readLevels(ctx, { interactions: scene }),
        );
        await unchanged(client);
        return interactions;
      },
      async catalog() {
        await test();
        return catalogInputs(client, scene);
      },
      async physics(dir) {
        await test();
        return extractPhysics(client, scene, dir);
      },
      check: () => unchanged(client),
    };
  },
};
async function navigation(client: Client, scene: Scene, dir: string, movement: Movement) {
  const nav = await fromGame<{ partial?: boolean; assets: { asset: string }[] }>(
    client,
    dir,
    'navmesh',
    scene,
  );
  if (nav.partial) throw Error('Partial navigation for ' + scene);
  const walls = await fromGame(client, dir, 'air-walls', scene);
  const { groundData } = await import('./extractor/game/ground-data.ts');
  // Quest progression selects navigation variants independently of collision scene states.
  const mask = profiles[scene].navigationMask;
  const navigationState = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => ['bucket' + i, i === 0 ? String(mask) : '0']),
  );
  const ground = groundData(
    nav,
    walls,
    {
      release: client.source.buildGuid,
      state: scene + '-terminal-completed',
      progression: 'completed',
      areas: [0],
      speed: 5,
      maxVertical: 0.5,
      assets: nav.assets.map((a) => a.asset),
      navigationState,
      arrivals: [],
      targets: [],
    },
    { movement },
  );
  if (!isDeepStrictEqual(ground.navigationState, navigationState) || !ground.assets.length)
    throw Error('Invalid terminal navigation selection for ' + scene);
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const surface of ground.surfaces)
    for (const [x, , z] of surface.vertices) {
      bounds[0] = Math.min(bounds[0], x);
      bounds[1] = Math.min(bounds[1], z);
      bounds[2] = Math.max(bounds[2], x);
      bounds[3] = Math.max(bounds[3], z);
    }
  if (!bounds.every(Number.isFinite)) throw Error('No valid navigation extent');
  // Include the body clearance and corridor margin even on the outermost tile.
  return { ground, bounds: bounds.map((x, i) => x + (i < 2 ? -2 : 2) * physicalTileSpan) };
}

export async function extractPhysics(client: Client, scene: Scene, dir: string) {
  const tmp = join(dir, 'inputs');
  await mkdir(tmp);
  const movement = await fromGame<Movement>(client, tmp, 'movement-settings');
  const devices = await fromGame<Traversal>(client, tmp, 'traversal-devices', scene);
  const profile = profiles[scene];
  if (
    devices.staticSupports.length !== profile.static ||
    devices.movingSupports?.length !== profile.moving
  )
    throw Error(
      'Unexpected support coverage on ' +
        scene +
        ': ' +
        devices.staticSupports.length +
        ' static, ' +
        devices.movingSupports?.length +
        ' moving',
    );
  const { ground, bounds } = await navigation(client, scene, tmp, movement);
  const facts = await normalize(undefined, scene, client.source, movement, devices, ground);
  await writeFile(join(dir, 'facts.json'), JSON.stringify(facts));
  const pack = join(tmp, 'scene');
  const cli = await import('./extractor/commands/player-scene.ts');
  let batches = 0;
  await cli.run(
    [
      scene,
      '--config',
      client.config,
      '--bounds=' + bounds.join(','),
      '--movement-settings',
      join(tmp, 'movement-settings.json'),
      '--static-supports',
      join(tmp, 'traversal-devices.json'),
      '--output',
      pack,
    ],
    async () => {
      await checkSpace(dir, GiB);
      if (++batches % 40 === 0) console.error(scene, 'physical batches', batches);
    },
  );
  const loader = await openSceneLoader(
    pack,
    scene,
    client.source,
    1024 ** 3,
    devices.staticSupports,
  );
  try {
    const { settings, selection, tiles } = loader.manifest;
    const required = gridTiles(
      { min: [bounds[0], bounds[1]], max: [bounds[2], bounds[3]] },
      physicalTileSpan,
    );
    if (
      !isDeepStrictEqual(settings.profile, movement.defaultProfile) ||
      !selection ||
      typeof selection !== 'object' ||
      !('sceneStates' in selection) ||
      !isDeepStrictEqual(selection.sceneStates, profile.states) ||
      required.length !== Object.keys(tiles).length ||
      !required.every((t) => Object.hasOwn(tiles, tileKey(t)))
    )
      throw Error('Invalid physics coverage for ' + scene);
    const { x, z } = required[Math.floor(required.length / 2)];
    const span = physicalTileSpan;
    await loader.withWindow(
      { min: [x * span, z * span], max: [(x + 1) * span, (z + 1) * span], tiles: [{ x, z }] },
      undefined,
      () => {},
    );
  } finally {
    await loader.close();
  }
  for (const file of [manifestName, collisionName, groundName])
    await rename(join(pack, file), join(dir, file));
  await rm(tmp, { recursive: true });
  await unchanged(client);
}
