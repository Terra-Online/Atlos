import { isDeepStrictEqual } from 'node:util';

import { createCollisionWorld } from '@opendfieldmap/ganglia-data/model/collision';
import { createCoverage, physicalTileSpan } from '@opendfieldmap/ganglia-data/model/coverage';
import { createWallChecker } from '@opendfieldmap/ganglia-data/model/walls';
import { sha256, tileKey, type Bounds, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import type { World } from '#@/src/data/world.ts';
import type { RouteQuery } from '#@/src/kernel/types.ts';
import type { Vec3 } from '#@/src/kernel/types.ts';

type Loader = World['loader'];
type Endpoint = { position: Vec3; terrain: 'flat' | 'slope' };
type Terrain = Endpoint['terrain'] | 'mixed' | 'layered' | 'unknown';

// Eight-tile regions are fixed in world coordinates, independent of the
// search corridor, exported holes and any solver's navigation components.
const region = ([x, , z]: Vec3) =>
  tileKey({ x: Math.floor(x / (8 * physicalTileSpan)), z: Math.floor(z / (8 * physicalTileSpan)) });

export function stratum(
  from: Vec3,
  to: Vec3,
  sample: 'long-range' | 'open-world',
  terrain: Terrain,
) {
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

export async function buildNavigation(world: World, seed = 'navigation') {
  const cases: { id: string; query: RouteQuery }[] = [];
  const strata: Record<string, ReturnType<typeof stratum>> = {};
  const { source, scene, loader } = world;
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
  return { seed, source, cases: cases.map((c) => ({ ...c, group: strata[c.id] })) };
}
