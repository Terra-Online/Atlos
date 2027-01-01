import { rename, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { type Client, unchanged } from '3d-data-builder/client';
import { checkSpace, GiB } from '3d-data-builder/ganglia/cache';
import { select } from '3d-data-builder/ganglia/client';
import { type Movement, normalize } from '3d-data-builder/ganglia/facts';
import { openSceneLoader } from '3d-data-builder/ganglia/loader';
import { physicalTileSpan } from '3d-data-builder/ganglia/model/coverage';
import {
  gridTiles,
  tileKey,
  manifestName,
  collisionName,
  groundName,
} from '3d-data-builder/ganglia/scene-pack';
import { withContext } from '3d-data-builder/install/context';
import type { Context } from '3d-data-builder/install/context';

import type { Walls, Devices } from '../levels/scene.ts';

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
async function verifyModels({ world }: Context, client: Client, scene: Scene) {
  const m = await world.manifest();
  if (m.guid !== client.source.buildGuid || m.contentHash !== client.source.contentHash)
    throw Error('Changed game build');
  const paths = await world.pathLookup();
  let count = 0,
    missing = 0;
  for (const file of await world.dynamicFiles(scene))
    for (const grid of file.grids)
      for (const model of grid.models) {
        count++;
        if (!paths(model.pathHash)) missing++;
      }
  if (missing || count !== profiles[scene].models)
    throw Error(
      'Dynamic model layout mismatch: ' + scene + ' found ' + count + ', unresolved ' + missing,
    );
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
    physics(dir: string, jobs?: number): Promise<void>;
    check(): Promise<void>;
  }>;
}

// Keep the level decoder off the offline plan and snapshot-open paths.
export const game: Producer = {
  compatibility: 'pc164-v1',
  async open(client, root, scene) {
    await select(root, client.identity);
    if (Number(process.versions.node.split('.')[0]) < 26)
      throw Error('Game extraction requires Node 26.');
    const { readLevels } = await import('3d-data-builder/levels');

    // A planned miss may turn into a hit while waiting for another writer.
    // Only writers inside their locks can join, up to the start of the scan.
    type Kind = 'catalog' | 'physics';
    let pending: { kinds: Set<Kind>; result: ReturnType<typeof scan> } | undefined;
    async function scan(ctx: Context, kinds: Set<Kind>) {
      try {
        await verifyModels(ctx, client, scene);
      } finally {
        pending = undefined;
      }
      const catalog = { travel: true, interactions: scene } as const;
      const physics = { walls: scene, devices: scene };
      if (!kinds.has('physics')) return { catalog: await readLevels(ctx, catalog) };
      if (!kinds.has('catalog')) return { physics: await readLevels(ctx, physics) };
      const { travel, interactions, walls, devices } = await readLevels(ctx, {
        ...catalog,
        ...physics,
      });
      return { catalog: { travel, interactions }, physics: { walls, devices } };
    }
    function claim(ctx: Context, kind: Kind) {
      if (pending) {
        pending.kinds.add(kind);
      } else {
        const kinds = new Set([kind]);
        pending = { kinds, result: scan(ctx, kinds) };
      }
      return pending.result;
    }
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
        const { interactions } = await withContext(client.config, async (ctx) => {
          await verifyModels(ctx, client, scene);
          return readLevels(ctx, { interactions: scene });
        });
        await unchanged(client);
        return interactions;
      },
      async catalog() {
        return withContext(client.config, async (ctx) => (await claim(ctx, 'catalog')).catalog!);
      },
      async physics(dir, jobs) {
        return extractPhysics(
          client,
          scene,
          dir,
          jobs,
          async (ctx) => (await claim(ctx, 'physics')).physics!,
        );
      },
      check: () => unchanged(client),
    };
  },
};
async function navigation(
  ctx: Context,
  client: Client,
  scene: Scene,
  movement: Movement,
  walls: unknown,
) {
  const { readNavigation } = await import('../game/navmesh.ts');
  const { data: nav } = await readNavigation(ctx, scene);
  if (nav.partial) throw Error('Partial navigation for ' + scene);

  const { groundData } = await import('../physics/game/ground-data.ts');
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

async function extractPhysics(
  client: Client,
  scene: Scene,
  dir: string,
  jobs: number | undefined,
  readPhysics: (ctx: Context) => Promise<{ walls: Walls; devices: Devices }>,
) {
  const { readMovement } = await import('../game/movement-settings.ts');
  const { writePhysicalScene } = await import('../physics/physical-scene.ts');
  const profile = profiles[scene];
  const pack = join(dir, 'scene');
  const { bounds, devices, movement } = await withContext(client.config, async (ctx) => {
    const {
      walls,
      devices: { data: devices },
    } = await readPhysics(ctx);
    const movement = await readMovement(ctx);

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
    const { ground, bounds } = await navigation(ctx, client, scene, movement, walls.data);
    const facts = await normalize(undefined, scene, client.source, movement, devices, ground);
    await writeFile(join(dir, 'facts.json'), JSON.stringify(facts));
    ctx.releaseMemoryPack();
    let batches = 0;
    await writePhysicalScene(
      ctx,
      { movement, scene, bounds, output: pack, catalog: devices, jobs },
      async () => {
        await checkSpace(dir, GiB);
        if (++batches % 40 === 0) console.error(scene, 'physical batches', batches);
      },
    );
    return { bounds, devices, movement };
  });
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

  await rmdir(pack);
  await unchanged(client);
}
