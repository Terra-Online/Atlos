import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { checkSpace, GiB } from '#@/src/cache.ts';
import { type Client, unchanged, select } from '#@/src/client.ts';
import { type Movement, type Traversal, type Navigation, normalize } from '#@/src/facts.ts';
import { openSceneLoader } from '#@/src/loader.ts';
import { physicalTileSpan } from '#@/src/model/coverage.ts';
import { gridTiles, tileKey, manifestName, collisionName, groundName } from '#@/src/scene-pack.ts';
import { gameModule, run, toolRecipe, extractor } from '#@/src/tool.ts';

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
interface Context {
  world: {
    manifest(): Promise<{ guid: string; contentHash: string }>;
    pathLookup(): Promise<(hash: bigint) => string | undefined>;
  };
  vfs: {
    group(kind: string): Promise<{ catalog: { names(): Iterable<string> } }>;
    read(kind: string, file: string): Promise<Uint8Array>;
  };
}
// Bad row strides can silently drop most models before the first out-of-bounds read.
export async function probe(root: string, client: Client, scene: Scene) {
  const base = '../../../../packages/';
  const {
    withContext,
  }: { withContext: (config: string, fn: (ctx: Context) => Promise<void>) => Promise<void> } =
    await import(gameModule(root, base + 'install/src/context'));
  const { VfsGroup }: { VfsGroup: { DynamicStreaming: string } } = await import(
    gameModule(root, base + 'install/src/vfs')
  );
  const {
    readDynamicScene,
  }: { readDynamicScene: (bytes: Uint8Array) => { grids: { models: { pathHash: bigint }[] }[] } } =
    await import(gameModule(root, base + 'formats/src/endfield/dynamic-scene'));
  await withContext(client.config, async ({ world, vfs }) => {
    const m = await world.manifest();
    if (m.guid !== client.source.buildGuid || m.contentHash !== client.source.contentHash)
      throw Error('Changed game build');
    const paths = await world.pathLookup();
    const kind = VfsGroup.DynamicStreaming;
    let count = 0,
      missing = 0;
    for (const file of (await vfs.group(kind)).catalog.names()) {
      if (!file.startsWith('Data/DynamicStreaming/PC/Scene/' + scene + '/fb_main_')) continue;
      for (const grid of readDynamicScene(await vfs.read(kind, file)).grids)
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

async function fromGame<T>(
  tool: string,
  client: Client,
  dir: string,
  command: string,
  scene?: string,
): Promise<T> {
  const file = join(dir, command + '.json');
  await run(tool, client.config, command, [...(scene ? [scene] : []), '-o', file]);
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
    physics(dir: string): Promise<void>;
    check(): Promise<void>;
  }>;
}

// The adapter owns the command protocol. No game files are needed to plan or open a hit.
export const game: Producer = {
  compatibility: 'pc164-v1',
  async open(client, root, scene) {
    await select(root, client.identity);
    if (Number(process.versions.node.split('.')[0]) < 26)
      throw Error('Game extraction requires Node 26.');
    const recipe = await toolRecipe();
    const tool = await extractor(recipe);
    let tested: Promise<void> | undefined;
    const test = () => (tested ??= probe(tool, client, scene));
    async function extract(command: string, which?: Scene) {
      const dir = await mkdtemp(join(root, '.extract-'));
      try {
        const result = await fromGame(tool, client, dir, command, which);
        await unchanged(client);
        return result;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    return {
      provenance: { tool: recipe.identity },
      travel: () => extract('travel-points'),
      async interactions() {
        await test();
        return extract('interaction-points', scene);
      },
      async physics(dir) {
        await test();
        return extractPhysics(tool, client, scene, dir);
      },
      check: () => unchanged(client),
    };
  },
};
async function navigation(
  tool: string,
  client: Client,
  scene: Scene,
  dir: string,
  movement: Movement,
) {
  const nav = await fromGame<{ partial?: boolean; assets: { asset: string }[] }>(
    tool,
    client,
    dir,
    'navmesh',
    scene,
  );
  if (nav.partial) throw Error('Partial navigation for ' + scene);
  const walls = await fromGame(tool, client, dir, 'air-walls', scene);
  const {
    groundData,
  }: {
    groundData: (
      nav: unknown,
      walls: unknown,
      request: unknown,
      settings: { movement: Movement },
    ) => Navigation & { navigationState: unknown; assets: string[] };
  } = await import(gameModule(tool, 'game/ground-data'));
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

export async function extractPhysics(tool: string, client: Client, scene: Scene, dir: string) {
  const tmp = join(dir, 'inputs');
  await mkdir(tmp);
  const movement = await fromGame<Movement>(tool, client, tmp, 'movement-settings');
  const devices = await fromGame<Traversal>(tool, client, tmp, 'traversal-devices', scene);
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
  const { ground, bounds } = await navigation(tool, client, scene, tmp, movement);
  const facts = await normalize(tool, scene, client.source, movement, devices, ground);
  await writeFile(join(dir, 'facts.json'), JSON.stringify(facts));
  const pack = join(tmp, 'scene');
  const cli: { run(args: string[], check: () => Promise<void>): Promise<void> } = await import(
    gameModule(tool, 'commands/player-scene')
  );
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
