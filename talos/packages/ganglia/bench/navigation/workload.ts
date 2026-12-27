import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { readDataset } from '#@/bench/mechanisms/dataset.ts';
import { readSuite } from '#@/bench/mechanisms/suite.ts';
import { openSceneLoader } from '#@/bench/scene-data/loader.ts';
import { cases as longRange, connectedLongCases } from '#@/bench/scenes/map02-long-range.ts';
import type { Case, Suite } from '#@/bench/suite.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import { createCollisionWorld } from '#@/src/model/collision.ts';
import { createCoverage, physicalTileSpan } from '#@/src/model/coverage.ts';
import { createWallChecker } from '#@/src/model/walls.ts';
import { sha256, tileKey, type Bounds, type Tile } from '#@/src/scene-pack.ts';

type Loader = Awaited<ReturnType<typeof openSceneLoader>>;
type Endpoint = { position: Vec3; terrain: 'flat' | 'slope' };
type Terrain = Endpoint['terrain'] | 'mixed' | 'layered' | 'unknown';
export type NavigationSetup = { scene: string; manifest: string };

// Eight-tile regions are fixed in world coordinates, independent of the
// search corridor, exported holes and any solver's navigation components.
const region = ([x, , z]: Vec3) =>
  tileKey({ x: Math.floor(x / (8 * physicalTileSpan)), z: Math.floor(z / (8 * physicalTileSpan)) });

function stratum(from: Vec3, to: Vec3, sample: 'long-range' | 'open-world', terrain: Terrain) {
  const horizontal = Math.hypot(to[0] - from[0], to[2] - from[2]);
  const rise = to[1] - from[1];
  return {
    sample,
    horizontal,
    rise,
    distance: horizontal < 50 ? 'local' : horizontal < 500 ? 'regional' : 'long',
    relief: Math.abs(rise) < 1 ? 'low' : Math.abs(rise) < 20 ? 'moderate' : 'high',
    direction: rise > 0 ? 'up' : rise < 0 ? 'down' : 'level',
    terrain,
    fromRegion: region(from),
    toRegion: region(to),
  } as const;
}

async function endpoints(loader: Loader, tile: Tile) {
  const { profile, maxSlope, cellHeight } = loader.manifest.settings;
  const { x, z } = tile;
  const bounds: Bounds = {
    min: [x * physicalTileSpan, z * physicalTileSpan],
    max: [(x + 1) * physicalTileSpan, (z + 1) * physicalTileSpan],
  };
  const window = { ...bounds, tiles: [tile] };
  const covered = createCoverage(
    { bounds, tiles: [tile], tileSpan: physicalTileSpan },
    profile.radius,
  );
  return loader.withWindow(window, undefined, ({ ground, collision }) => {
    if (!ground.surfaces.length) return [];
    const world = createCollisionWorld(collision, { bounds });
    const blocked = createWallChecker(collision.walls, profile);
    // Probe the lowest and highest clear contacts to include layered terrain.
    // The pack has no movement policy for createPhysicalWorld, so check static
    // support and clearance directly with the same collision and wall queries.
    const candidates = ground.surfaces
      .map(({ vertices }) => {
        const p: Vec3 = [0, 0, 0];
        for (const v of vertices) for (let k = 0; k < 3; k++) p[k] += v[k] / vertices.length;
        return p;
      })
      .sort((a, b) => a[1] - b[1]);
    const contacts: Endpoint[] = [];
    const tolerance = Math.max(0.02, cellHeight * 3 + 0.01);
    for (const order of [candidates, candidates.toReversed()]) {
      for (const p of order) {
        if (!covered(p, p)) continue;
        const hit = world.groundAt(p, {
          maxUp: tolerance,
          maxDown: tolerance,
          maxSlope,
          radius: profile.radius,
        });
        if (!hit) continue;
        const position: Vec3 = [p[0], hit.position[1] + 0.005, p[2]];
        if (blocked(position, position) || world.sweepCapsule(position, position, profile))
          continue;
        if (contacts.some((c) => isDeepStrictEqual(c.position, position))) continue;
        contacts.push({
          position,
          terrain: hit.normal[1] < Math.cos(Math.PI / 36) ? 'slope' : 'flat',
        });
        break;
      }
    }
    return contacts;
  });
}

async function sample(loader: Loader, seed: string) {
  const tiles = Object.keys(loader.manifest.tiles)
    .map((key) => {
      const [x, z] = key.split(',').map(Number);
      return { tile: { x, z }, rank: sha256(Buffer.from(seed + '/' + key)) };
    })
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  const regions = new Set<string>();
  const points: Endpoint[] = [];
  // Bound disk reads even on sparse maps. Selection never observes a solver result.
  for (const { tile } of tiles.slice(0, 32)) {
    const key = region([tile.x * physicalTileSpan, 0, tile.z * physicalTileSpan]);
    if (regions.has(key)) continue;
    const contacts = await endpoints(loader, tile);
    if (!contacts.length) continue;
    points.push(...contacts);
    regions.add(key);
    if (regions.size === 4) break;
  }
  if (points.length < 2)
    throw new Error(`Insufficient legal endpoints in ${loader.manifest.scene}`);
  return points;
}

export async function buildNavigation(root: string, seed = 'navigation') {
  const dataset = await readDataset(root);
  const { source, sources } = await readSuite(
    fileURLToPath(new URL('../scenes/mechanisms/suite.json', import.meta.url)),
  );
  const scenarios = [];
  const strata: Record<string, ReturnType<typeof stratum>> = {};
  for (const scene of ['map01', 'map02']) {
    const entry = dataset.inputs[scene];
    if (!entry) throw new Error(`Missing physical pack registration for ${scene}`);
    const loader = await openSceneLoader(
      join(root, entry.directory),
      scene,
      source,
      512 * 1024 ** 2,
    );
    try {
      const { settings } = loader.manifest;
      if (
        !isDeepStrictEqual(settings.profile, sources[scene].profile) ||
        settings.cellSize * settings.tileCells !== physicalTileSpan
      )
        throw new Error(`Incompatible physical pack settings for ${scene}`);
      const cases: Case[] = [];
      if (scene === 'map02') {
        for (const item of longRange) {
          const { id, query } = item;
          cases.push({ id, query: structuredClone(query) });
          strata[id] = stratum(
            query.starts[0].position,
            query.goal,
            'long-range',
            connectedLongCases.includes(item) ? 'layered' : 'unknown',
          );
        }
      }
      const points = await sample(loader, seed + '/' + scene);
      const selected = new Set<string>();
      for (const [i, a] of points.entries()) {
        for (const b of points.slice(i + 1)) {
          const terrain = a.terrain === b.terrain ? a.terrain : 'mixed';
          const s = stratum(a.position, b.position, 'open-world', terrain);
          const key = [s.fromRegion, s.toRegion, s.distance, s.relief, terrain].join('/');
          if (selected.has(key)) continue;
          selected.add(key);
          const pair = sha256(Buffer.from(JSON.stringify([a.position, b.position]))).slice(0, 16);
          for (const [direction, from, to] of [
            ['forward', a, b],
            ['reverse', b, a],
          ] as const) {
            const id = `${scene}-open-${pair}-${direction}`;
            cases.push({
              id,
              query: {
                starts: [{ id: 'player', position: from.position, state: 'available', cost: 0 }],
                goal: to.position,
              },
            });
            strata[id] = stratum(from.position, to.position, 'open-world', terrain);
          }
        }
      }
      scenarios.push({ id: scene, setup: { scene, manifest: loader.digest }, cases, training: [] });
    } finally {
      await loader.close();
    }
  }
  const suite: Suite<NavigationSetup> = { id: 'navigation', scenarios };
  return { seed, source, suite, strata };
}
