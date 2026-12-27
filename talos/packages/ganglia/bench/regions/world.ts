import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { z } from 'zod';

import { loadPackedScene } from '#@/bench/adapters/ganglia-v1/packed-scene.ts';
import { arrivalCatalog, sourceSchema, validateArrivals } from '#@/bench/gameplay/catalog.ts';
import { readDataset } from '#@/bench/mechanisms/dataset.ts';
import { routeQuerySchema } from '#@/bench/query-schema.ts';
import { binding, type DistrictSource } from '#@/bench/regions/index.ts';
import { sourceHash } from '#@/bench/source.ts';
import { groundBuildIdentity } from '#@/src/build.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import { physicalTileSpan } from '#@/src/model/coverage.ts';
import { prepareMotion, type Rules } from '#@/src/model/native.ts';
import { nativeLibrary } from '#@/src/native.ts';
import { tileKey } from '#@/src/scene-pack.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { windowFor } from '#@/src/solver/regions/grid.ts';

const point = routeQuerySchema.shape.goal;
const catalog = z.object({
  source: sourceSchema,
  scene: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  anchors: arrivalCatalog,
  targets: z.array(
    z.object({
      id: z.string().min(1),
      goal: point,
      interaction: routeQuerySchema.shape.interaction.unwrap(),
    }),
  ),
});

export function longActions(facts: PhysicalInput['devices']) {
  const pairs: [Vec3, Vec3][] = [];
  if (!facts) return pairs;
  const add = (a: Vec3, b: Vec3) => {
    if (Math.hypot(a[0] - b[0], a[2] - b[2]) + 3 > physicalTileSpan) pairs.push([a, b]);
  };
  const devices = new Map(facts.devices.map((d) => [d.id, d.position]));
  for (const d of facts.devices)
    if (d.resolved && d.fixedLaunch && d.aim) add(d.position, point.parse(d.aim));
  for (const { bottom, top } of facts.ropes) {
    const a = devices.get(bottom),
      b = devices.get(top);
    if (a && b) add(a, b);
  }
  for (const m of facts.movingSupports ?? []) for (const { from, to } of m.transfers) add(from, to);
  return pairs;
}

export interface MapFiles {
  dataRoot: string;
  catalog: string;
  extractor: string;
  memoryBudget: number;
}

/** Load the source pack and the complete offline catalog. This path has no
 * access to a workload selection, player state, case IDs or result evidence. */
export async function openMap(files: MapFiles, rules: Rules = 'default', onProgress?: () => void) {
  const { dataRoot, extractor, memoryBudget } = files;
  const { inputs } = await readDataset(dataRoot);
  const { scene, source, anchors, targets } = catalog.parse(
    JSON.parse(await readFile(files.catalog, 'utf8')),
  );
  if (!Object.hasOwn(inputs, scene)) throw new Error('Unknown scene ' + scene);
  validateArrivals(scene, anchors);
  const directory = resolve(dataRoot, inputs[scene].directory);
  const pipeline = await sourceHash(
    resolve(import.meta.dirname, '../..'),
    [],
    [
      'bench/adapters/ganglia-v1/packed-scene.ts',
      'bench/scene-data/loader.ts',
      'bench/regions/index.ts',
      'bench/regions/world.ts',
      'src/solver/regions/grid.ts',
      'src/native.ts',
      'src/scene-pack.ts',
    ],
  );
  const packed = await loadPackedScene({
    directory,
    routing: join(dataRoot, 'routing'),
    extractor,
    scene,
    source,
    memoryBudget,
    hooks: { motion: (physical) => prepareMotion(physical, rules), onProgress },
  });
  packed.input.scene.walls = packed.input.scene.navigation.options.walls ?? [];
  const { hashes, gameAdapterSha256 } = packed.metadata;
  const close = async () => packed.input.resources.close?.();
  // Normalized traversal facts are global. Read them through the same
  // importer as the solver without retaining the sampled tile's geometry.
  const readFacts = async () => {
    for (const {
      position: [x, , z],
    } of anchors) {
      const tile = { x: Math.floor(x / physicalTileSpan), z: Math.floor(z / physicalTileSpan) };
      if (!Object.hasOwn(packed.manifest.tiles, tileKey(tile))) continue;
      const facts = await packed.prepareSnapshot(
        windowFor([tile]),
        async ({ devices, locomotion, movement, ground }) => ({
          devices,
          locomotion,
          movement,
          profile: ground.options.profile,
        }),
        undefined,
        () => undefined,
      );
      if (facts) return facts;
    }
    throw new Error('No physical coverage for the arrival catalog');
  };
  const facts = await readFacts().catch(async (error) => {
    await close();
    throw error;
  });
  const world: DistrictSource = {
    inputs: {
      scene,
      gameAdapterSha256,
      pipeline,
      ground: await groundBuildIdentity(),
      ...Object.fromEntries(
        Object.entries(hashes).map(([path, digest]) => [basename(path), digest]),
      ),
    },
    tiles: Object.keys(packed.manifest.tiles).map((key) => {
      const [x, z] = key.split(',').map(Number);
      return { x, z };
    }),
    anchors: anchors.map(({ id, position, groundRange, requiresGroundProjection }) => ({
      id,
      position,
      groundRange: requiresGroundProjection ? groundRange : undefined,
    })),
    targets,
    crossings: longActions(facts.devices),
    withWindow: packed.prepareSnapshot,
  };
  const motionBinding = {
    rules: rules === 'default' ? ('v1-reference' as const) : rules,
    implementation: nativeLibrary().sha256,
    snapshot: binding(world, rules),
  };
  return { packed, world, facts, close, motionBinding, targets };
}
