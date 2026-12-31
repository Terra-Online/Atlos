import { createHash } from 'node:crypto';
import { readFile, open, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { z } from 'zod';

import {
  available,
  build,
  checkSpace,
  checksum,
  directory,
  GiB,
  fingerprint,
  inspect,
  lease,
  plan,
  reserve,
  type Stage,
} from '#@/src/cache.ts';
import { home, select, unchanged } from '#@/src/client.ts';
import { extractCatalog, extractPhysics, probe, profiles } from '#@/src/extract.ts';
import { collisionName, groundName, manifestName, type Manifest } from '#@/src/scene-pack.ts';
import { extractor, pkg, toolRecipe } from '#@/src/tool.ts';

// Check the writer's original block digests before accepting file checksums
// as the durable receipt. A later deep check can also audit a shared store.
export async function verifyBlocks(directory: string) {
  const manifest: Manifest = JSON.parse(await readFile(join(directory, manifestName), 'utf8'));
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const [name, blocks] of [
    [collisionName, manifest.collisionBlocks],
    [groundName, Object.values(manifest.tiles)],
  ] as const) {
    const file = await open(join(directory, name), 'r');
    try {
      for (const block of blocks.sort((a, b) => a.offset - b.offset)) {
        const hash = createHash('sha256');
        for (let offset = 0; offset < block.length;) {
          const { bytesRead } = await file.read(
            buffer,
            0,
            Math.min(buffer.length, block.length - offset),
            block.offset + offset,
          );
          if (!bytesRead) throw Error('Truncated physical block ' + name + '@' + block.offset);
          hash.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if (hash.digest('hex') !== block.sha256)
          throw Error('Physical block digest mismatch ' + name + '@' + block.offset);
      }
    } finally {
      await file.close();
    }
  }
}

export interface Request {
  game: string;
  scene: string;
  root?: string;
  deep?: boolean;
  pin?: boolean;
  onBuild?: (kind: Stage['kind']) => void;
}
async function resolve(request: Request) {
  const root = request.root ?? home();
  const scene = z.enum(['map01', 'map02']).parse(request.scene);
  const client = await select(root, request.game);
  const tool = await toolRecipe();
  const files = async (...names: string[]) => Promise.all(names.map((n) => checksum(join(pkg, n))));
  const inputs = {
    client: client.identity,
    source: client.source,
    scene,
    extractor: tool.identity,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    recipe: await files('package.json', 'src/extract.ts', 'src/tool.ts'),
  };
  const catalog: Stage = {
    kind: 'catalog',
    inputs: {
      ...inputs,
      selection: await files('src/catalog.ts', 'src/model/goals.ts', 'src/model/placement.ts'),
    },
    budget: GiB,
  };
  const physics: Stage = {
    kind: 'physics',
    inputs: {
      ...inputs,
      navigationMask: profiles[scene].navigationMask,
      states: profiles[scene].states,
      build: await files(
        'src/facts.ts',
        'src/scene-pack.ts',
        'src/build.ts',
        'src/model/circular-support.ts',
        'src/model/supports.ts',
        'src/model/coverage.ts',
        'src/model/bounds.ts',
        'src/terrain/build.ts',
        'src/terrain/clip-surface.ts',
        'src/terrain/build-identity.ts',
        'src/terrain/support-field.ts',
      ),
    },
    budget: (scene === 'map01' ? 12 : 32) * GiB,
  };
  return { root, scene, client, tool, catalog, physics };
}
export async function preview(request: Request) {
  const { root, scene, catalog, physics } = await resolve(request);
  const stages = await Promise.all([plan(root, catalog), plan(root, physics)]);
  const free = await available(root),
    additionalBytes = stages.reduce((n, s) => n + s.additionalBytes, 0);
  return {
    scene,
    stages,
    free,
    additionalBytes,
    reserve: reserve(),
    fits: !additionalBytes || free >= reserve() + additionalBytes,
    estimate:
      'Conservative PC 1.6.4 allowances include temporary files and final output. Existing snapshots are already deducted from free space. Actual sizes vary with geometry.',
  };
}

export async function prepare(request: Request) {
  const started = performance.now();
  const root = request.root ?? home();
  const release = await lease(root);
  try {
    const { scene, client, tool, catalog, physics } = await resolve(request);
    const steps = await Promise.all([plan(root, catalog), plan(root, physics)]);
    let decoder: string | undefined;
    async function checkedTool() {
      if (!decoder) {
        decoder = await extractor(tool);
        await probe(decoder, client, scene);
      }
      return decoder;
    }
    // A shared read lease already protects hits, even during another map build.
    const a = steps[0].hit
      ? steps[0]
      : await build(root, catalog, async (dir) => {
          // Only the producer reserves space. A waiter may find the result
          // published after another process has already consumed that space.
          await checkSpace(root, catalog.budget + (await plan(root, physics)).additionalBytes);
          request.onBuild?.('catalog');
          await extractCatalog(await checkedTool(), client, scene, dir);
        });
    const b = steps[1].hit
      ? steps[1]
      : await build(root, physics, async (dir) => {
          request.onBuild?.('physics');
          await extractPhysics(await checkedTool(), client, scene, dir);
          await verifyBlocks(dir);
        });
    await unchanged(client);
    async function ref(item: typeof a) {
      const r = await inspect(item.directory, item.key, request.deep);
      if (request.pin) {
        const path = join(await directory(join(root, 'pins')), item.key);
        try {
          await writeFile(path, '', { flag: 'wx' });
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'EEXIST' &&
              (await lstat(path)).isFile()
            )
          )
            throw error;
        }
      }
      return {
        key: item.key,
        content: fingerprint(r),
        directory: item.directory,
        bytes: r.files.reduce((n, f) => n + f.size, 0),
      };
    }
    if (request.deep && b.hit) await verifyBlocks(b.directory);
    const snapshot = { scene, source: client.source, catalog: await ref(a), physics: await ref(b) };
    return {
      snapshot,
      release,
      report: {
        game: client.version,
        client: client.identity,
        scene,
        extractor: tool.identity,
        elapsedMs: performance.now() - started,
        additionalBytes: a.additionalBytes + b.additionalBytes,
        peakProcessBytes: process.resourceUsage().maxRSS * 1024,
        stages: [a, b].map((x) => ({
          kind: x.kind,
          key: x.key,
          content: snapshot[x.kind].content,
          hit: x.hit,
          bytes: snapshot[x.kind].bytes,
        })),
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
export type Snapshot = Awaited<ReturnType<typeof prepare>>['snapshot'];
