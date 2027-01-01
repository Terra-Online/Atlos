import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  artifact,
  defer,
  project,
  hash,
  task,
  type Session,
  type Task,
  type Target,
} from '3d-data-builder';
import { unchanged } from '@atlos/game-client';
import { GiB } from '@atlos/game-client/storage';
import {
  readEntities,
  sceneIds,
  writeCatalog,
  type Entities,
} from '@endfield/noclip-packer/commands/oem';
import { z } from 'zod';

import {
  catalogAt,
  importPack,
  importRelease,
  releaseIn,
  releasePath,
  verifyRelease,
  verifyInputs,
} from './files.ts';
import { layers, type Layers } from './layers.ts';
import { readMap } from './map.ts';
import { pack, sceneId, type Install } from './native.ts';
import { place } from './points.ts';

export interface Release extends Layers {
  target: 'catalog' | 'navigation' | 'preview';
  scenes?: string[];
  map?: string;
  packages?: string;
  from?: string;
  maxTextureSize?: number;
  jobs?: number;
  arrivals?: string;
  points?: string[];
  subregions?: string[];
}

function scope(names: string[]) {
  for (const scene of names)
    if (!sceneIds.includes(sceneId.parse(scene))) throw Error('Unknown scene ' + scene);
  if (!names.length || new Set(names).size !== names.length)
    throw Error('Empty or duplicate scene selection');
  return sceneIds.filter((s) => names.includes(s));
}

async function catalog(
  install: Install,
  req: Release,
  scenes: string[],
  steps: Target[],
  native: Record<string, Target>,
) {
  const { client, root } = install;
  if (!req.map)
    throw Error(
      'Supply --map with a build-bound map snapshot, or --from with an existing release.',
    );
  if (req.packages && req.maxTextureSize) throw Error('A texture limit requires new packages.');
  const map = await readMap(req.map, client, scenes.length === sceneIds.length);
  const owners = artifact({
    name: 'entities',
    version: 1,
    budget: GiB / 4,
    inputs: { client: client.identity, ids: hash(map.refs) },
    deps: { install: defer(install.context, client.identity) },
    async run({ install }, out) {
      const entities = await readEntities(install, map.refs);
      await writeFile(join(out, 'entities.json'), JSON.stringify(entities));
      await unchanged(client);
    },
  });
  steps.push(owners);
  for (const scene of scenes) {
    const target = req.packages
      ? await importPack(root, client, scene, req.packages)
      : pack(install, {
          scene,
          target: 'pack',
          jobs: req.jobs,
          maxTextureSize: req.maxTextureSize,
        });
    native[scene] = target;
    steps.push(target);
  }
  return artifact<Record<string, Target>>({
    name: 'catalog',
    version: 1,
    budget: GiB / 4,
    inputs: { client: client.identity, scenes, map: hash(map.markers) },
    deps: { ...native, owners },
    provenance: () => map.provenance,
    async run(inputs, out) {
      await verifyInputs(...Object.values(inputs));
      const data: Entities = JSON.parse(
        await readFile(join(inputs.owners.directory, 'entities.json'), 'utf8'),
      );
      const project = map.markers.some((m) => m.coordinates)
        ? await (await import('../../../scripts/world-marker-position.mjs')).markerPosition()
        : undefined;
      const position = z.tuple([z.number(), z.number(), z.number()]);
      const points = place(
        map.markers,
        data.points,
        scenes,
        project
          ? (m, s, l) =>
              position.parse(
                project({ id: m.id, subregId: m.subregion, ...m.coordinates }, s, l, m.region),
              )
          : undefined,
      );
      const dirs = new Map(scenes.map((s) => [s, join(inputs[s].directory, 'packages', s)]));
      if (scenes.some((s) => !points.some((p) => p.scene === s)))
        throw Error('Missing points for selected scene');
      const parent = join(out, 'releases');
      const result = await writeCatalog({ ...data, points }, dirs, parent, true);
      await verifyRelease(join(parent, result.release), client, scenes, 'catalog');
    },
  });
}

function navigation(install: Install, scenes: string[], base: Target) {
  const { client } = install;
  return artifact({
    name: 'navigation',
    version: 1,
    budget: GiB / 4,
    inputs: { client: client.identity, scenes },
    deps: { base, install: defer(install.context, client.identity) },
    async run({ base, install }, out) {
      await verifyInputs(base);
      const { writeNavigation } = await import('@endfield/noclip-packer/commands/oem-navigation');
      const parent = join(out, 'releases');
      await mkdir(parent);
      const result = await writeNavigation(install, releasePath(base), parent);
      await verifyRelease(join(parent, result.release), client, scenes, 'navigation');
      await unchanged(client);
    },
  });
}

async function views(
  session: Session,
  install: Install,
  req: Release,
  scenes: string[],
  base: Target,
  packs: Record<string, Target>,
  steps: Target[],
) {
  const { client, root } = install;
  const extras = await layers(install, req, scenes, packs, base);
  steps.push(...Object.values(extras));
  const arrivals = req.arrivals ? resolve(req.arrivals) : undefined;
  const digest = arrivals ? hash(await readFile(arrivals, 'utf8')) : undefined;
  const cache = join(root, 'views', client.identity, 'v7');
  const filter = req.subregions
    ? ['--subregions', req.subregions.join(',')]
    : req.points
      ? ['--points', req.points.join(',')]
      : [];
  const inputs: Record<string, Target> = { base, ...extras };
  const cameras = task({
    name: 'prepare cameras',
    deps: inputs,
    async run({ base, ...layers }) {
      await verifyInputs(base, ...Object.values(layers));
      const { prepareViews, run } = await import('@endfield/noclip-packer/commands/oem-views');
      const args = [
        releasePath(base),
        '--preview',
        '--cache',
        cache,
        '-o',
        cache,
        ...(arrivals ? ['--arrival-routes', arrivals] : []),
        ...Object.entries(layers).flatMap(([kind, a]) => ['--' + kind, a.directory]),
      ];
      const log = (line: string) => {
        if (!line.startsWith('{')) return console.error(line);
        const { points, fallback, checkpointOnly } = JSON.parse(line);
        console.error(
          checkpointOnly ? 'Updated checkpoints' : 'Prepared views',
          points,
          'points,',
          fallback,
          'fallbacks',
        );
      };
      return session.reserve('views-' + client.identity, cameraBudget, async () => {
        if (filter.length) await run([...args, ...filter, '--rebuild'], log);
        const result = await prepareViews(args, log);
        if (!result) throw Error('Incomplete camera selection');
        if (arrivals && hash(await readFile(arrivals, 'utf8')) !== digest)
          throw Error('Arrival routes changed during camera preparation');
        return result;
      });
    },
  });

  const poses = project(cameras, (frames) => frames.digest);
  function assemble(projection: Task<string>) {
    return artifact({
      name: 'preview',
      version: 1,
      budget: 2 * GiB,
      inputs: { client: client.identity, scenes, ...(digest ? { arrivals: digest } : {}) },
      deps: { base, ...extras, poses: projection, prepared: defer(cameras, 'v7') },
      async run({ prepared, poses }, out) {
        if (prepared.digest !== poses) throw Error('Camera inputs changed during assembly');
        const parent = join(out, 'releases');
        await prepared.assemble(parent);
        await verifyRelease(await releaseIn(parent), client, scenes, 'preview');
      },
    });
  }
  // Checkpoints are mutable recovery data. Only reuse a published projection
  // without reading them when the entire requested recipe still matches it.
  if (!filter.length) {
    const saved = await session.selected(previewLabel(client.identity, scenes));
    if (saved) {
      // A damaged former release must not prevent building a different recipe.
      const previous = await session.open(saved.result).catch(() => undefined);
      const digest = previous?.receipt.recipe.edges.poses;
      if (typeof digest === 'string') {
        const candidate = assemble(defer(poses, digest));
        const plan = await session.plan(candidate);
        if (plan.status === 'hit' && plan.key === saved.result) return candidate;
      }
    }
  }
  return assemble(poses);
}

export const cameraBudget = 64 * 1024 ** 2;
export const previewLabel = (client: string, scenes: unknown) =>
  client + '.preview.' + hash(scenes);

export async function release(session: Session, install: Install, req: Release) {
  const { root, client } = install;
  if (req.from && (req.packages || req.map || req.maxTextureSize))
    throw Error('Choose --from or scene and map inputs');
  const from = req.from ? resolve(req.from) : undefined;
  const input = from ? await catalogAt(from, client) : undefined;
  const scenes = scope(req.scenes ?? (input ? Object.keys(input.packages) : sceneIds));
  const steps: Target[] = [];
  const packs: Record<string, Target> = {};
  if (req.points && req.subregions) throw Error('Specify --points or --subregions');
  if (req.points) z.array(z.string().regex(/^\d+$/)).min(1).parse(req.points);
  if (req.subregions)
    z.array(z.string().regex(/^[A-Z]+_\d+$/))
      .min(1)
      .parse(req.subregions);
  const modifiers =
    req.points ||
    req.subregions ||
    req.arrivals ||
    req.probes ||
    req.colours ||
    req.surfaces ||
    req.colourProfile ||
    req.surfaceProfile ||
    req.convertProbes;
  if (modifiers && (input?.framing || req.target !== 'preview'))
    throw Error('View options require a preview build from a native catalog or navigation input');
  let target =
    from && input
      ? await importRelease(root, client, from, input)
      : await catalog(install, req, scenes, steps, packs);
  steps.push(target);
  if (input && scenes.length !== Object.keys(input.packages).length)
    throw Error('Choose a matching release or select scenes with --packages');
  if (input && scenes.some((s) => !Object.hasOwn(input.packages, s)))
    throw Error('Wrong scene selection');
  if (target.name === 'catalog' && req.target !== 'catalog') {
    target = navigation(install, scenes, target);
    steps.push(target);
  }
  if (target.name === 'navigation' && req.target === 'preview') {
    target = await views(session, install, req, scenes, target, packs, steps);
    steps.push(target);
  }
  if (target.name !== req.target) throw Error('Cannot use ' + target.name + ' as ' + req.target);
  return {
    client,
    target,
    steps,
    refresh: req.points || req.subregions ? 'refresh cameras' : undefined,
  };
}
