import { createHash } from 'node:crypto';
import { readFile, open, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';

import { artifact, task, defer, type Session, type Target } from '3d-data-builder';
import { type Client, home, registered } from '3d-data-builder/client';
import {
  artifacts,
  available,
  store,
  current,
  directory,
  GiB,
  fingerprint,
  inspect,
  lease,
  pairingId,
  publish,
  reserve,
  type Kind,
} from '3d-data-builder/ganglia/cache';
import {
  gameplayCatalog,
  arrivalCatalog,
  interaction,
  validateArrivals,
  vec3,
} from '3d-data-builder/ganglia/catalog';
import { game, type Producer, profiles, type Scene } from '3d-data-builder/ganglia/extract';
import { type Facts } from '3d-data-builder/ganglia/facts';
import { validateOptions } from '3d-data-builder/ganglia/model/locomotion';
import {
  collisionName,
  groundName,
  manifestName,
  type Manifest,
} from '3d-data-builder/ganglia/scene-pack';
import { z } from 'zod';

import { traversal, traversalBudget, traversalState } from './traversal.ts';
export type { Producer } from '3d-data-builder/ganglia/extract';
import { openWorld } from '3d-data-builder/ganglia/world';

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
  progression?: 'completed' | 'fully-enabled';
  /** Open an already selected snapshot without changing selections or starting extraction. */
  readyOnly?: boolean;
  producer?: Producer;
  onBuild?: (kind: Kind) => void;
}
function remedy(client: Client, scene: Scene, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return Error(
    `Cannot reuse ${scene}: ${reason}. Check pnpm --filter 3d-data-builder ganglia:prepare-world --game ${client.identity} --scene ${scene} --refresh --dry-run before refreshing.`,
    { cause: error },
  );
}

const travelSchema = z
  .object({
    source: z.object({ buildGuid: z.string(), contentHash: z.string() }),
    points: arrivalCatalog,
  })
  .passthrough();

// Independent recipe versions: bump only when a previously produced result
// is no longer a valid implementation of the same request.
const versions = { catalog: 1, physics: 1, travel: 1 };
function graph(client: Client, root: string, scene: Scene, request: Request, together = false) {
  const producer = request.producer ?? game;
  const adapter = task({ name: 'client', run: () => producer.open(client, root, scene, together) });
  function arrivals(raw: unknown) {
    const data = travelSchema.parse(raw);
    if (!isDeepStrictEqual(data.source, client.source)) throw Error('Travel source mismatch');
    return data;
  }
  const travel = task({
    name: 'travel',
    deps: { adapter },
    // Resolving this edge must not scan before the catalog can request both outputs.
    run({ adapter }) {
      return async () => arrivals(await adapter.travel());
    },
  });
  const common = {
    client: client.identity,
    source: client.source,
    scene,
    extractor: producer.compatibility,
  };
  const reader = defer(adapter, { client: client.identity, extractor: producer.compatibility });
  const catalog = artifact({
    name: 'catalog',
    version: versions.catalog,
    inputs: common,
    budget: GiB,
    deps: {
      reader,
      travel: defer(travel, {
        client: client.identity,
        version: versions.travel,
        extractor: producer.compatibility,
      }),
    },
    provenance: ({ reader }) => reader.provenance ?? {},
    async run({ reader, travel }, dir) {
      request.onBuild?.('catalog');
      const batch = await reader.catalog?.();
      const anchors = batch ? arrivals(batch.travel) : await travel();
      const points = batch ? batch.interactions : await reader.interactions();
      const data = gameplayCatalog(scene, client.source, points, anchors);
      if (!data.catalog.targets.length) throw Error('Empty interaction catalog for ' + scene);
      await writeFile(join(dir, 'catalog.json'), JSON.stringify(data));
      await reader.check();
    },
  });
  const { navigationMask, states } = profiles[scene];
  const physics = artifact({
    name: 'physics',
    version: versions.physics,
    inputs: { ...common, navigationMask, states },
    budget: (scene === 'map01' ? 12 : 32) * GiB,
    deps: { reader },
    provenance: ({ reader }) => reader.provenance ?? {},
    async run({ reader }, dir) {
      request.onBuild?.('physics');
      await reader.physics(dir);
      await verifyBlocks(dir);
      await validateFacts(dir, scene);
      await reader.check();
    },
  });
  return { catalog, physics, travel };
}

export async function travelPoints(request: Request) {
  const root = request.root ?? home();
  return store(root).use(async (session) => {
    const client = await registered(root, request.game);
    const { travel } = graph(
      client,
      root,
      z.enum(['map01', 'map02']).parse(request.scene),
      request,
    );
    return (await session.build({ travel })).travel();
  });
}

interface Step {
  kind: Kind;
  key: string;
  directory: string;
  hit: boolean;
  content?: string;
  storedBytes: number;
  additionalBytes: number;
  reason: string;
}

// Accept only the audited pre-builder recipes. Their inputs include host
// metadata, so the receipt hash itself cannot serve as a portable content key.
const legacy = {
  catalog: 'f701ee30174ec1ea892f008437d81310360328c3fab10d875768edcd88e66c39',
  physics: 'c90a792cd4391f0907ddbec243a9b88774359033ccb082c8d3daa8249d37838a',
};
function compatible(kind: Kind, inputs: Record<string, unknown>) {
  const { recipe, build, selection, extractor } = inputs;
  return (
    versions[kind] === 1 &&
    (kind === 'physics' || versions.travel === 1) &&
    fingerprint([recipe, build, selection, extractor]) === legacy[kind]
  );
}

async function resolve(request: Request, session: Session) {
  const root = request.root ?? home();
  const scene = z.enum(['map01', 'map02']).parse(request.scene);
  const client = await registered(root, request.game);
  const producer = request.producer ?? game;
  const targets = graph(client, root, scene, request);
  const selected = await current(root, client.identity, scene);
  if (request.readyOnly && (!selected || request.refresh || request.pin))
    throw Error(
      'No selected snapshot. Run pnpm --filter 3d-data-builder ganglia:prepare-world --game ' +
        request.game +
        ' --scene ' +
        scene,
    );
  const entries =
    selected && !request.refresh
      ? []
      : (await artifacts(root, client.identity, scene)).filter(
          (e) => e.inputs?.progression === undefined,
        );
  let identity: string | undefined;
  const stages: Step[] = [];
  try {
    for (const kind of ['catalog', 'physics'] as const) {
      const candidates = entries.filter((e) => e.kind === kind);
      let key = request.refresh ? undefined : selected?.[kind].key;
      if (!request.refresh && !selected) {
        if (candidates.length > 1) throw Error('Ambiguous local world');
        if (entries.some((e) => e.kind === 'catalog') && entries.some((e) => e.kind === 'physics'))
          key = candidates[0]?.key;
      }
      const target = targets[kind];
      if (!key) {
        const planned = await session.plan(target);
        if (planned.status === 'pending-upstream') throw Error('Missing client identity');
        if (planned.status === 'hit') key = planned.key;
        else if (producer === game) {
          const old = candidates.filter((e) => e.inputs && compatible(kind, e.inputs));
          key =
            old.length === 1 ? old[0].key : old.find((e) => e.key === selected?.[kind].key)?.key;
        }
        if (!key) {
          stages.push({
            kind,
            key: planned.key,
            hit: false,
            directory: join(root, 'objects', planned.key),
            storedBytes: 0,
            additionalBytes: target.budget,
            reason: 'no compatible result for this client, scene and recipe',
          });
          continue;
        }
      }
      const path = join(root, 'objects', key);
      const receipt = await inspect(path, key);
      const { inputs } = receipt;
      if (
        receipt.kind !== kind ||
        inputs.progression !== undefined ||
        inputs.client !== client.identity ||
        inputs.scene !== scene ||
        !isDeepStrictEqual(inputs.source, client.source) ||
        (selected && !request.refresh && selected[kind].content !== fingerprint(receipt))
      )
        throw Error('Changed or incompatible ' + kind + ' receipt');
      if (
        typeof inputs.extractor !== 'string' ||
        (identity !== undefined && identity !== inputs.extractor)
      )
        throw Error('Different catalog and physics extractors');
      identity = inputs.extractor;
      if (
        kind === 'physics' &&
        (inputs.navigationMask !== profiles[scene].navigationMask ||
          !isDeepStrictEqual(inputs.states, profiles[scene].states))
      )
        throw Error('Incompatible navigation or collision states');
      stages.push({
        kind,
        key,
        hit: true,
        directory: path,
        storedBytes: receipt.files.reduce((n, f) => n + f.size, 0),
        additionalBytes: 0,
        content: fingerprint(receipt),
        reason: 'validated existing receipt',
      });
    }
  } catch (error) {
    throw remedy(client, scene, error);
  }
  return {
    root,
    scene,
    client,
    identity: identity ?? pairingId(producer.compatibility),
    stages,
    selected: request.refresh ? undefined : selected,
  };
}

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
    const { root, client, scene, stages, identity } = await store(request.root ?? home()).use(
      (session) => resolve(request, session),
    );
    const base =
      stages[0].hit && stages[1].hit
        ? await checkedSnapshot(client, scene, stages[0], stages[1])
        : undefined;
    if (request.progression === 'fully-enabled') {
      const plan = base
        ? await store(root).use((s) => s.plan(traversal(client, scene, identity, base)))
        : undefined;
      const stage = stages[1];
      stage.additionalBytes += plan?.budget ?? traversalBudget;
      if (plan?.status === 'hit') {
        stage.key = plan.key;
        stage.content = fingerprint(await inspect(plan.artifact.directory, plan.key));
        stage.directory = plan.artifact.directory;
        stage.storedBytes = plan.artifact.bytes;
      } else {
        stage.hit = false;
        stage.reason = 'derive fully enabled traversal constraints from the selected geometry';
        if (plan?.status === 'build') {
          stage.key = plan.key;
          stage.directory = join(root, 'objects', plan.key);
        }
        delete stage.content;
      }
    }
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
async function validateFacts(dir: string, scene: Scene) {
  const facts: Facts = JSON.parse(await readFile(join(dir, 'facts.json'), 'utf8'));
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
}

async function validate(snapshot: Snapshot, scene: Scene) {
  await validateFacts(snapshot.physics.directory, scene);
  const profile = profiles[scene];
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
    const { scene, client, identity, selected, stages } = await store(root).use(async (session) => {
      const state = await resolve(request, session);
      // Only combine the projections of planned misses. Both artifacts still
      // resolve their own keys and acquire their own publication locks.
      const targets = graph(
        state.client,
        root,
        state.scene,
        request,
        state.stages.every((step) => !step.hit),
      );
      const needed: Record<string, Target> = {};
      for (const step of state.stages) {
        if (!step.hit) needed[step.kind] = targets[step.kind];
      }
      const built = await session.build(needed);
      for (const step of state.stages) {
        const result = built[step.kind];
        if (result) {
          step.hit = result.hit;
          step.additionalBytes = result.hit ? 0 : step.additionalBytes;
        }
      }
      return state;
    });
    const [a, b] = stages;
    const base = await checkedSnapshot(client, scene, a, b, request.deep);
    let snapshot = base;
    const enabled = request.progression === 'fully-enabled';
    if (enabled) {
      const target = traversal(client, scene, identity, base);
      const overlay = await store(root).use(async (session) => {
        const saved = selected?.enabled;
        if (saved || request.readyOnly) {
          const plan = await session.plan(target);
          if (plan.status !== 'hit' || saved?.key !== plan.key)
            throw Error(
              'Run pnpm --filter 3d-data-builder ganglia:prepare-world --game ' +
                request.game +
                ' --scene ' +
                scene +
                ' --progression fully-enabled' +
                (saved ? ' --refresh' : ''),
            );
          if (saved.content !== fingerprint(await inspect(plan.artifact.directory, plan.key)))
            throw Error('Changed fully-enabled physics receipt');
          return plan.artifact;
        }
        return (await session.build({ target })).target;
      });
      b.key = overlay.key;
      b.directory = overlay.directory;
      b.hit = overlay.hit;
      b.additionalBytes += overlay.hit ? 0 : target.budget;
      delete b.content;
      snapshot = await checkedSnapshot(client, scene, a, b, request.deep);
    }
    const state = enabled ? await traversalState(snapshot) : undefined;
    for (const item of enabled ? [a, base.physics, b] : [a, b]) {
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
    if ((!selected || (enabled && !selected.enabled)) && !request.readyOnly)
      await publish(
        root,
        client.identity,
        scene,
        enabled ? { ...base, enabled: snapshot.physics } : base,
        !!request.refresh,
      );
    return {
      snapshot,
      state,
      release,
      report: {
        game: client.version,
        progression: request.progression ?? 'completed',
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
