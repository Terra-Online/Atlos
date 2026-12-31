import { createHash } from 'node:crypto';
import { readFile, open, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import {
  artifacts,
  available,
  build,
  checkSpace,
  checksum,
  current,
  directory,
  GiB,
  fingerprint,
  inspect,
  lease,
  plan,
  publish,
  readReceipt,
  reserve,
  type Stage,
} from '#@/src/cache.ts';
import { arrivalCatalog, interaction, validateArrivals, vec3 } from '#@/src/catalog.ts';
import { type Client, home, registered, select, unchanged } from '#@/src/client.ts';
import { extractCatalog, extractPhysics, probe, profiles, type Scene } from '#@/src/extract.ts';
import { type Facts } from '#@/src/facts.ts';
import { validateOptions } from '#@/src/model/locomotion.ts';
import { collisionName, groundName, manifestName, type Manifest } from '#@/src/scene-pack.ts';
import { extractor, pkg, toolRecipe } from '#@/src/tool.ts';
import { openWorld } from '#@/src/world.ts';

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
  refresh?: boolean;
  onBuild?: (kind: Stage['kind']) => void;
}
function remedy(client: Client, scene: Scene, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return Error(
    `Cannot reuse ${scene}: ${reason}. Check pnpm prepare-world --game ${client.identity} --scene ${scene} --refresh --dry-run before refreshing.`,
    { cause: error },
  );
}

// A store without a selection can predate the first use of this checkout.
// Never resolve ambiguity by timestamp or silently combine different builds.
async function installed(root: string, client: Client, scene: Scene) {
  const selected = await current(root, client.identity, scene);
  let keys: Record<Stage['kind'], string>;
  if (selected) keys = { catalog: selected.catalog.key, physics: selected.physics.key };
  else {
    const entries = await artifacts(root, client.identity, scene);
    if (!entries.length) return;
    const catalog = entries.filter((e) => e.kind === 'catalog'),
      physics = entries.filter((e) => e.kind === 'physics');
    if (catalog.length !== 1 || physics.length !== 1)
      throw Error('Incomplete or ambiguous local world');
    keys = { catalog: catalog[0].key, physics: physics[0].key };
  }
  const base = await directory(join(root, 'objects'));
  async function stage(kind: Stage['kind']): Promise<Stage> {
    const key = keys[kind];
    const r = await readReceipt(join(base, key), key);
    const { inputs } = r;
    if (
      r.kind !== kind ||
      inputs.client !== client.identity ||
      inputs.scene !== scene ||
      !isDeepStrictEqual(inputs.source, client.source) ||
      (selected && selected[kind].content !== fingerprint(r))
    )
      throw Error('Changed or incompatible ' + kind + ' receipt');
    return { kind, inputs, budget: 0 };
  }
  const catalog = await stage('catalog'),
    physics = await stage('physics');
  const profile = profiles[scene];
  if (
    typeof catalog.inputs.extractor !== 'string' ||
    catalog.inputs.extractor !== physics.inputs.extractor
  )
    throw Error('Different catalog and physics extractors');
  if (
    physics.inputs.navigationMask !== profile.navigationMask ||
    !isDeepStrictEqual(physics.inputs.states, profile.states)
  )
    throw Error('Incompatible navigation or collision states');
  return {
    root,
    client,
    scene,
    catalog,
    physics,
    selected,
    identity: catalog.inputs.extractor,
    tool: undefined,
  };
}

async function resolve(request: Request) {
  const root = request.root ?? home();
  const scene = z.enum(['map01', 'map02']).parse(request.scene);
  const client = await registered(root, request.game);
  if (!request.refresh) {
    try {
      const saved = await installed(root, client, scene);
      if (saved) return saved;
    } catch (error) {
      throw remedy(client, scene, error);
    }
  }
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
  // Repairing a missing catalog must not invalidate a multi-GiB physics
  // artifact just because the producer was on another host.
  if (request.refresh) {
    const entries = await artifacts(root, client.identity, scene);
    for (const stage of [catalog, physics]) {
      const matches = entries.filter(
        ({ kind, inputs }) =>
          kind === stage.kind &&
          inputs &&
          isDeepStrictEqual(
            { ...stage.inputs, node: inputs.node, platform: inputs.platform, arch: inputs.arch },
            inputs,
          ),
      );
      if (!matches.length) continue;
      const selected = matches.length > 1 ? await current(root, client.identity, scene) : undefined;
      const match =
        matches.length === 1
          ? matches[0]
          : matches.find((e) => e.key === selected?.[stage.kind].key);
      if (match?.inputs) stage.inputs = match.inputs;
    }
  }
  return {
    root,
    scene,
    client,
    tool,
    catalog,
    physics,
    identity: tool.identity,
    selected: undefined,
  };
}
type Step = Awaited<ReturnType<typeof plan>>;

async function checkedSnapshot(client: Client, scene: Scene, a: Step, b: Step, deep = false) {
  async function ref(item: Step) {
    if (item.content && !deep)
      return {
        key: item.key,
        content: item.content,
        directory: item.directory,
        bytes: item.storedBytes,
      };
    const r = await inspect(item.directory, item.key, deep);
    return {
      key: item.key,
      content: fingerprint(r),
      directory: item.directory,
      bytes: r.files.reduce((n, f) => n + f.size, 0),
    };
  }

  if (deep && b.hit) await verifyBlocks(b.directory);
  const snapshot = { scene, source: client.source, catalog: await ref(a), physics: await ref(b) };
  try {
    await validate(snapshot, scene);
  } catch (error) {
    throw remedy(client, scene, error);
  }
  return snapshot;
}
export type Snapshot = Awaited<ReturnType<typeof checkedSnapshot>>;

export async function preview(request: Request) {
  const release = await lease(request.root ?? home());
  try {
    const { root, client, scene, catalog, physics } = await resolve(request);
    const stages = await Promise.all([plan(root, catalog), plan(root, physics)]);
    if (stages[0].hit && stages[1].hit) await checkedSnapshot(client, scene, stages[0], stages[1]);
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
  } finally {
    release();
  }
}

const movement = z.object({
  model: z.object({
    gravity: z.number(),
    fallingGravity: z.number(),
    maxJumpHeight: z.number(),
    maxFallingSpeed: z.number(),
    apexTime: z.number(),
    maxHorizontalSpeed: z.number(),
    startHorizontalSpeed: z.number(),
    airAcceleration: z.number(),
    airDeceleration: z.number(),
    airOverspeedDeceleration: z.number(),
  }),
  maxSlope: z.number(),
  runAirSpeed: z.number(),
  stepUp: z.number(),
  stepDown: z.number(),
});
const platform = z.object({ transfers: z.array(z.object({ from: vec3, to: vec3 })) });
const target = z.object({
  id: z.string().min(1),
  level: z.string().min(1),
  goal: vec3,
  interaction,
});

// An intact receipt proves byte identity. Verify the consumer's requirements
// before adopting a pair, including coverage that a faulty extractor can omit.
async function validate(snapshot: Snapshot, scene: Scene) {
  const facts: Facts = JSON.parse(
    await readFile(join(snapshot.physics.directory, 'facts.json'), 'utf8'),
  );
  const profile = profiles[scene];
  if (
    facts.staticSupports?.length !== profile.static ||
    facts.devices?.movingSupports?.length !== profile.moving
  )
    throw Error('Unexpected support coverage');
  if (
    !facts.locomotion?.stamina ||
    !Array.isArray(facts.devices.devices) ||
    !Array.isArray(facts.devices.ropes)
  )
    throw Error('Missing movement or device facts');
  movement.parse(facts.motion);
  validateOptions(facts.locomotion);
  for (const support of facts.devices.movingSupports) {
    if (!platform.safeParse(support).success) throw Error('Invalid moving platform transfers');
  }
  const world = await openWorld({ scene, snapshot });
  try {
    const { selection } = world.loader.manifest;
    if (
      !world.tiles.length ||
      !selection ||
      typeof selection !== 'object' ||
      !('sceneStates' in selection) ||
      !isDeepStrictEqual(selection.sceneStates, profile.states)
    )
      throw Error('Incompatible collision selection');
    const data = world.catalog?.catalog;
    if (!data?.targets.length || !Array.isArray(data.moving))
      throw Error('Incomplete gameplay catalog');
    if (data.moving.some((t) => typeof t.motion?.activation !== 'string'))
      throw Error('Missing motion activation for a moving target');
    validateArrivals(scene, arrivalCatalog.parse(data.anchors));
    for (const item of data.targets) target.parse(item);
  } finally {
    await world.close();
  }
}

export async function prepare(request: Request) {
  const started = performance.now();
  const root = request.root ?? home();
  const release = await lease(root);
  try {
    const { scene, client, tool, catalog, physics, identity, selected } = await resolve(request);
    const steps = await Promise.all([plan(root, catalog), plan(root, physics)]);
    let decoder: string | undefined;
    async function checkedTool() {
      if (!decoder) {
        if (!tool) throw Error('Missing installed snapshot. Run prepare-world --refresh.');
        await select(root, client.identity);
        if (Number(process.versions.node.split('.')[0]) < 26)
          throw Error('Game extraction requires Node 26. Switch to Node 26 and retry.');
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
    if (decoder) await unchanged(client);
    const snapshot = await checkedSnapshot(client, scene, a, b, request.deep);
    for (const item of [a, b]) {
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
    }
    if (!selected) await publish(root, client.identity, scene, snapshot, !!request.refresh);
    return {
      snapshot,
      release,
      report: {
        game: client.version,
        client: client.identity,
        scene,
        extractor: identity,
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
