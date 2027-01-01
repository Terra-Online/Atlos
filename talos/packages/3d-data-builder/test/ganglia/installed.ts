import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { pc164 as source } from '3d-data-builder/ganglia/client';
import { writeScenePack } from '3d-data-builder/ganglia/scene-pack';

import { build } from './legacy.ts';

export async function makePhysics(dir: string, missing?: string) {
  const scene = 'map01';
  const profile = { radius: 0.35, height: 1.66 };
  await writeFile(
    join(dir, 'facts.json'),
    JSON.stringify({
      scene,
      source,
      options: { profile, walls: [] },
      staticSupports: Array.from({ length: 102 }, (_, id) => ({ id: String(id), indices: [] })),
      devices: {
        movingSupports: Array(missing === 'supports' ? 0 : 110).fill(
          missing === 'transfers' ? {} : { transfers: [] },
        ),
        devices: [],
        ropes: [],
      },
      motion: {
        model: {
          gravity: missing === 'gravity' ? undefined : 10,
          fallingGravity: 10,
          maxJumpHeight: 2,
          maxFallingSpeed: 20,
          apexTime: 0.2,
          maxHorizontalSpeed: 5,
          startHorizontalSpeed: 5,
          airAcceleration: 10,
          airDeceleration: 10,
          airOverspeedDeceleration: 5,
        },
        maxSlope: 46,
        runAirSpeed: 5,
        stepUp: 0.3,
        stepDown: 0.3,
      },
      locomotion: {
        speed: 5,
        sprintSpeed: 7,
        sprintAcceleration: 10,
        stamina: { initial: 10, capacity: 10, recoveryRate: 1, recoveryDelay: 1, reserve: 0 },
      },
    }),
  );
  await writeScenePack(
    dir,
    {
      scene,
      source,
      selection: { sceneStates: [0, 1, 4, 5, 8, 11] },
      settings: {
        cellSize: 0.15,
        cellHeight: 0.05,
        tileCells: 256,
        stepUp: 0.4,
        stepDown: 0.6,
        maxSlope: 46,
        profile,
      },
    },
    async (append) =>
      append({ positions: [], indices: [], records: [], coverage: {}, exclusions: [] }, [
        { x: 0, z: 0, surfaces: [] },
      ]),
  );
}

export async function installed(
  t: TestContext,
  missing?: 'supports' | 'motion' | 'transfers' | 'gravity',
) {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-installed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = 'a'.repeat(64),
    scene = 'map01';
  await mkdir(join(root, 'clients'));
  await writeFile(
    join(root, 'clients', client + '.json'),
    JSON.stringify({
      version: '1.6.4',
      platform: 'PC',
      identity: client,
      source,
      stamp: 'offline',
      config: join(root, 'removed'),
    }),
  );
  const inputs = {
    client,
    source,
    scene,
    extractor: 'b'.repeat(64),
    node: 'v26.0.0',
    recipe: ['old'],
  };
  const catalog = await build(root, { kind: 'catalog', inputs, budget: 1024 }, (dir) =>
    writeFile(
      join(dir, 'catalog.json'),
      JSON.stringify({
        catalog: {
          scene,
          source,
          anchors: [{ id: 'start', scene, level: 'level', kind: 'teleport', position: [0, 0, 0] }],
          targets: [{ id: 'goal', level: 'level', goal: [1, 0, 0], interaction: { radius: 1 } }],
          moving: missing === 'motion' ? [{}] : [],
        },
        excluded: {},
      }),
    ),
  );
  const physics = await build(
    root,
    {
      kind: 'physics',
      inputs: { ...inputs, navigationMask: 1177, states: [0, 1, 4, 5, 8, 11] },
      budget: 1024,
    },
    (dir) => makePhysics(dir, missing),
  );
  return { request: { root, game: '1.6.4', scene }, catalog, physics, inputs };
}
