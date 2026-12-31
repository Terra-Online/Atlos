import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import '#@/src/indexed/native.ts';
import { sha256, tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';
import { z } from 'zod';

import type { World } from '#@/src/data/world.ts';
import { districts, side } from '#@/src/indexed/grid.ts';
import { nativeInput, nativeLibrary } from '#@/src/kernel/binary.ts';
import type { Vec3, Rules } from '#@/src/kernel/types.ts';
import type { Catalog } from '#@/src/solver.ts';

export interface DistrictSource extends Pick<World, 'binding' | 'tiles' | 'withWindow'>, Catalog {
  crossings?: readonly [Vec3, Vec3][];
}

const count = z.int().nonnegative();
const block = z.strictObject({
  x: z.int(),
  z: z.int(),
  nodes: count,
  links: count,
  walkChecks: count,
  flightChecks: count,
  bridges: count,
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
      JSON.stringify({
        inputs: world.binding,
        compiler: [
          './grid.ts',
          './world.ts',
          './store.ts',
          import.meta.resolve('@opendfieldmap/ganglia-data/world'),
          '../data/window.ts',
          '../kernel/binary.ts',
          import.meta.resolve('@opendfieldmap/ganglia-data/loader'),
        ].map((f) => sha256(readFileSync(new URL(f, import.meta.url)))),
        implementation: nativeLibrary().sha256,
        rules,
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

export async function openIndex(root: string, world: DistrictSource, rules: Rules = 'standard') {
  const directory = join(root, 'blocks');
  const manifest = index.parse(JSON.parse(await readFile(join(directory, 'index.json'), 'utf8')));
  if (manifest.binding !== binding(world, rules)) throw new Error('Region index binding mismatch');
  const keys = districts(world.tiles).map(tileKey);
  if (!keys.length || !isDeepStrictEqual(manifest.regions.map(tileKey), keys))
    throw new Error('Incomplete region index');
  const files = new Set(await readdir(directory));
  for (const key of keys)
    if (!files.has(key + '.json.zst')) throw new Error('Missing region ' + key);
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

export async function compile(
  world: DistrictSource,
  { core, window }: Pick<ReturnType<typeof districts>[number], 'core' | 'window'>,
  signal?: AbortSignal,
) {
  const { library } = nativeLibrary();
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
    () => ({
      data: Buffer.alloc(0),
      nodes: 0,
      links: 0,
      seams: 0,
      arrivals: 0,
      terminals: 0,
      walkChecks: 0,
      flightChecks: 0,
      bridges: 0,
    }),
  );
  signal?.throwIfAborted();

  return { data, ...counts };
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
  const { rules = 'standard', signal } = options;
  const start = performance.now(),
    cpu = process.cpuUsage();
  const hash = binding(world, rules);
  const work = districts(world.tiles, world.crossings);
  if (!work.length) throw new Error('Empty region source');
  signal?.throwIfAborted();
  await mkdir(directory, { recursive: true });
  if ((await readdir(directory)).includes('blocks'))
    throw new Error('Choose an empty index destination');
  const workdir = await mkdtemp(join(directory, '.partial-'));
  try {
    const regions: Block[] = [];
    for (const { x, z, core, window } of work) {
      signal?.throwIfAborted();
      const before = performance.now();
      const { data, ...counts } = await compile(world, { core, window }, signal);
      const bytes = zstdCompressSync(data);
      await writeFile(file(workdir, { x, z }), bytes, { flag: 'wx', signal });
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
    const staging = join(workdir, 'index.json');
    await writeFile(staging, JSON.stringify(manifest), { flag: 'wx', signal });
    signal?.throwIfAborted();
    await rename(workdir, join(directory, 'blocks'));
    return manifest;
  } catch (error) {
    await rm(workdir, { recursive: true, force: true });
    throw error;
  }
}
