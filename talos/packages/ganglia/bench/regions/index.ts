import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { z } from 'zod';

import { canonicalJson } from '#@/bench/reporting/json.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import type { Rules } from '#@/src/model/plan.ts';
import type { InteractionGoal } from '#@/src/movement.ts';
import { nativeInput, nativeLibrary } from '#@/src/native.ts';
import { sha256, tileKey, type Tile } from '#@/src/scene-pack.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { districts, side, type District } from '#@/src/solver/regions/grid.ts';

export interface DistrictSource {
  inputs: Record<string, string>;
  tiles: readonly Tile[];
  anchors: readonly { id: string; position: Vec3; groundRange?: [number, number] }[];
  targets: readonly { goal: Vec3; interaction: InteractionGoal }[];
  crossings?: readonly [Vec3, Vec3][];
  withWindow<T>(
    window: District['window'],
    use: (physical: PhysicalInput) => Promise<T>,
    signal?: AbortSignal,
    onEmpty?: () => T,
  ): Promise<T>;
}

const count = z.int().nonnegative();
const block = z.strictObject({
  x: z.int(),
  z: z.int(),
  nodes: count,
  links: count,
  seams: count,
  arrivals: count,
  terminals: count,
  bytes: count,
  rawBytes: count,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  buildMs: z.number().nonnegative(),
});
const index = z.strictObject({
  binding: z.string(),
  regions: z.array(block),
  wallMs: z.number().nonnegative(),
  cpuMs: z.number().nonnegative(),
  peakBytes: count,
});
type Block = z.infer<typeof block>;
const file = (directory: string, key: Tile) => join(directory, tileKey(key) + '.json.zst');

export function binding(world: DistrictSource, rules: Rules) {
  // Bind only immutable world facts. Neither the player's unlocks and arrival
  // prices nor the online request order are inputs to candidate discovery.
  return sha256(
    Buffer.from(
      canonicalJson({
        inputs: world.inputs,
        implementation: nativeLibrary().sha256,
        rules: rules === 'default' ? 'v1-reference' : rules,
        side,
        tiles: world.tiles.map(tileKey).sort(),
        anchors: world.anchors.map(({ id, position, groundRange }) => ({
          id,
          position,
          groundRange,
        })),
        targets: world.targets.map(({ goal, interaction }) => ({ goal, interaction })),
        crossings: world.crossings ?? [],
      }),
    ),
  );
}

async function unpack(directory: string, meta: Block, signal?: AbortSignal) {
  const bytes = await readFile(file(directory, meta), { signal });
  if (bytes.length !== meta.bytes || sha256(bytes) !== meta.sha256)
    throw new Error('Corrupt region ' + tileKey(meta));
  const data = zstdDecompressSync(bytes, { maxOutputLength: Math.max(1, meta.rawBytes) });
  if (data.length !== meta.rawBytes) throw new Error('Invalid region length');
  return data;
}

export async function openIndex(
  directory: string,
  world: DistrictSource,
  rules: Rules = 'default',
) {
  const manifest = index.parse(JSON.parse(await readFile(join(directory, 'index.json'), 'utf8')));
  if (manifest.binding !== binding(world, rules)) throw new Error('Region index binding mismatch');
  const keys = districts(world.tiles).map(tileKey);
  if (!keys.length || !isDeepStrictEqual(manifest.regions.map(tileKey), keys))
    throw new Error('Incomplete region index');
  const inventory = new Map(manifest.regions.map((b) => [tileKey(b), b]));
  return {
    manifest,
    rules,
    async load(key: Tile, signal?: AbortSignal) {
      const meta = inventory.get(tileKey(key));
      if (!meta) throw new Error('No indexed district ' + tileKey(key));
      return unpack(directory, meta, signal);
    },
  };
}

export async function buildIndex(
  directory: string,
  world: DistrictSource,
  options: {
    rules?: Rules;
    signal?: AbortSignal;
    onRegion?: (region: Block, completed: number, total: number) => void;
  } = {},
) {
  const { rules = 'default', signal } = options;
  const start = performance.now(),
    cpu = process.cpuUsage();
  const hash = binding(world, rules);
  const { library } = nativeLibrary();
  const work = districts(world.tiles, world.crossings);
  if (!work.length) throw new Error('Empty region source');
  signal?.throwIfAborted();
  await mkdir(directory);
  const regions: Block[] = [];
  for (const { x, z, core, window } of work) {
    signal?.throwIfAborted();
    const before = performance.now();
    const contains = ([x, , z]: Vec3) =>
      x >= window.min[0] && x < window.max[0] && z >= window.min[1] && z < window.max[1];
    const arrivals = world.anchors
      .filter((a) => contains(a.position))
      .map(({ id, position, groundRange }) => ({ id, position, groundRange }));
    const marks = world.targets
      .filter((t) => contains(t.goal))
      .map(({ goal, interaction }) => ({ position: goal, interaction }));
    const { data, ...counts } = await world.withWindow(
      window,
      async (physical) => {
        signal?.throwIfAborted();
        const builder = new library.DistrictBuilder();
        const cancel = () => builder.cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          return await builder.compile(...nativeInput(physical, { core, arrivals, marks }));
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
      },
      signal,
      () => ({ data: Buffer.alloc(0), nodes: 0, links: 0, seams: 0, arrivals: 0, terminals: 0 }),
    );
    signal?.throwIfAborted();
    const bytes = zstdCompressSync(data);
    await writeFile(file(directory, { x, z }), bytes, { flag: 'wx', signal });
    const meta = block.parse({
      x,
      z,
      ...counts,
      buildMs: performance.now() - before,
      bytes: bytes.length,
      rawBytes: data.length,
      sha256: sha256(bytes),
    });
    regions.push(meta);
    options.onRegion?.(meta, regions.length, work.length);
  }
  signal?.throwIfAborted();
  const used = process.cpuUsage(cpu);
  const manifest = index.parse({
    binding: hash,
    regions,
    wallMs: performance.now() - start,
    cpuMs: (used.user + used.system) / 1000,
    peakBytes: process.resourceUsage().maxRSS * 1024,
  });
  const staging = join(directory, 'index.pending');
  await writeFile(staging, JSON.stringify(manifest), { flag: 'wx', signal });
  signal?.throwIfAborted();
  await rename(staging, join(directory, 'index.json'));
  return manifest;
}
