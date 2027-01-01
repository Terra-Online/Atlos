import { join } from 'node:path';

import { artifact, defer, exclusive, task } from '3d-data-builder';
import { unchanged, type Client } from '3d-data-builder/client';
import { GiB } from '3d-data-builder/client/storage';
import { openContext } from '3d-data-builder/install/context';
import { modelStride } from '3d-data-builder/install/layout';
import { z } from 'zod';

import { defaultJobs } from '../workers.ts';

export const sceneId = z.string().regex(/^[a-zA-Z0-9_]+$/, 'Invalid scene identifier');
const size = z.number().int().min(1).max(32768);
export const options = z.object({
  maxTextureSize: size.optional(),
  jobs: z
    .number()
    .int()
    .min(1)
    .max(32)
    .default(() => defaultJobs(6, 2)),
});
export const packRequest = options.extend({
  target: z.literal('pack'),
  scene: sceneId,
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  level: sceneId.optional(),
  noAssets: z.boolean().optional(),
});
export const textureRequest = z.object({
  target: z.literal('texture'),
  asset: z.string().trim().min(1),
  maxTextureSize: size.optional(),
});
export type Pack = z.input<typeof packRequest>;
export type Texture = z.input<typeof textureRequest>;

export function install(root: string, client: Client, jobs: number) {
  const context = task({
    name: 'PC install',
    async run() {
      await unchanged(client);
      const ctx = await openContext(client.config);
      try {
        const m = await ctx.world.manifest();
        if (client.source.buildGuid !== m.guid || client.source.contentHash !== m.contentHash)
          throw Error('The selected manifest is no longer installed');
        return ctx;
      } catch (error) {
        await ctx.vfs.close();
        throw error;
      }
    },
    dispose: (ctx) => ctx.vfs.close(),
  });
  const conversions = task({
    name: 'conversion cache',
    deps: { context },
    async run({ context }) {
      const { PackSession } = await import('3d-data-builder/packer/pipeline/session');
      const unlock = await exclusive(root, 'pack-' + client.identity);
      try {
        const session = await PackSession.open(context, {
          jobs,
          cacheDir: join(root, 'conversions', client.identity),
        });
        return { session, unlock };
      } catch (error) {
        unlock();
        throw error;
      }
    },
    async dispose({ session, unlock }) {
      try {
        await session.close();
      } finally {
        unlock();
      }
    },
  });
  return { root, client, jobs, context, conversions };
}
export type Install = ReturnType<typeof install>;

export function texture(install: Install, request: Texture) {
  const { client, context } = install;
  const input = textureRequest.parse(request);
  return artifact({
    name: 'texture',
    version: 1,
    budget: GiB,
    inputs: {
      client: client.identity,
      asset: input.asset,
      maxTextureSize: input.maxTextureSize ?? null,
    },
    deps: { install: defer(context, client.identity) },
    async run({ install }, out) {
      const { writeTexture } = await import('3d-data-builder/packer/pipeline/texture');
      await writeTexture(install, input.asset, out, input.maxTextureSize);
      await unchanged(client);
    },
  });
}

export function pack(install: Install, request: Pack) {
  const { client, conversions, jobs } = install;
  const { scene, bounds, noAssets, level, maxTextureSize } = packRequest.parse(request);
  if (bounds && (level || bounds[0] >= bounds[1] || bounds[2] >= bounds[3]))
    throw Error('Use one level or bounds xmin,xmax,zmin,zmax');
  const selection = {
    scene,
    bounds: bounds ? { minX: bounds[0], maxX: bounds[1], minZ: bounds[2], maxZ: bounds[3] } : null,
    level: level ?? null,
    convertAssets: !noAssets,
    maxTextureSize: maxTextureSize ?? null,
  };
  const full = !bounds && !level && !noAssets;
  const { buildGuid: guid, contentHash } = client.source;
  const modelBytes = modelStride(
    { guid, contentHash },
    client.modelBytes ? { contentHash, bytes: client.modelBytes } : undefined,
  );
  return artifact({
    name: 'pack',
    version: 1,
    budget: (full ? 24 : 8) * GiB,
    inputs: { client: client.identity, ...selection, full, modelBytes },
    deps: { reader: defer(conversions, client.identity) },
    async run({ reader: { session } }, out, published) {
      if ((await session.context.world.modelStride()) !== modelBytes)
        throw Error('Dynamic model layout changed. Register this client again.');
      const { packScene } = await import('3d-data-builder/packer/pipeline/pack');
      const { readCore } = await import('3d-data-builder/packer/commands/oem');
      const outDir = join(out, 'packages', scene);
      const report = await packScene(session.context, {
        ...selection,
        jobs,
        cacheDir: null,
        session,
        zstdLevel: 19,
        textureZstdLevel: 9,
        outDir,
        publishedDir: join(published, 'packages', scene),
        log: (line) => console.error(scene, line),
      });
      const core = await readCore(outDir);
      if (
        core.source.buildGuid !== client.source.buildGuid ||
        core.source.contentHash !== client.source.contentHash ||
        core.scene.id !== scene ||
        (full && core.subset !== null)
      )
        throw Error('Package coverage or client mismatch for ' + scene);
      if (report.cache)
        console.error(
          scene,
          'reused',
          report.cache.hits.geometries,
          'meshes and',
          report.cache.hits.textures,
          'textures',
        );
      await unchanged(client);
    },
  });
}
