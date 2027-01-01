import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { sha256 } from '@opendfieldmap/ganglia-data/scene-pack';
import { z } from 'zod';

import { buildRoutes, readRoutes, withRoutes } from '#@/src/indexed/collection.ts';
import { buildGuide, readGuide } from '#@/src/indexed/guide.ts';
import { prepareRegional, regionalDefaults, type IndexedRequest } from '#@/src/indexed/solver.ts';
import { buildIndex, openIndex, type DistrictSource } from '#@/src/indexed/store.ts';
import { openMap } from '#@/src/indexed/world.ts';
import type { Adapter, Preparation } from '#@/src/solver.ts';

function settings(config: Pick<Preparation, 'options'>) {
  const { routes, corridors, ...limits } = config.options ?? {};
  return {
    routes: z.boolean().optional().parse(routes),
    corridors: z.boolean().optional().parse(corridors),
    limits: z
      .partialRecord(z.enum(Object.keys(regionalDefaults)), z.int().nonnegative())
      .parse(limits),
  };
}

// Verify exactly the resources this configuration will use. Pin their data
// and routing metadata, leaving timestamps and offline work counters out.
export async function openPrepared(
  config: Pick<Preparation, 'directory' | 'rules' | 'options' | 'indexId'>,
  world: DistrictSource,
) {
  const { routes, corridors, limits } = settings(config);
  const index = await openIndex(config.directory, world, config.rules);
  const guide = corridors === false ? undefined : await readGuide(config.directory, index, world);
  if (corridors && !guide) throw Error('Missing district corridors. Prepare them with --build.');
  const useRoutes = routes ?? Object.keys(limits).length === 0;
  const table = useRoutes
    ? await readRoutes(config.directory, index.manifest.binding, world)
    : undefined;
  if (routes && !table)
    throw Error('Missing prepared collection routes. Use --build with the same routes option.');
  const { binding, regions } = index.manifest;
  const id = sha256(
    Buffer.from(
      JSON.stringify([
        binding,
        regions.map(({ x, z, nodes, seams, bytes, rawBytes, sha256 }) => [
          x,
          z,
          nodes,
          seams,
          bytes,
          rawBytes,
          sha256,
        ]),
        guide?.digest,
        table,
      ]),
    ),
  );
  if (config.indexId !== undefined && config.indexId !== id)
    throw Error('Indexed preparation changed since registration');
  return { id, index, guide, table, limits };
}

export default {
  async build(config) {
    const { routes, corridors, limits } = settings(config);
    const world = await openMap(config);
    try {
      const existing = existsSync(join(config.directory, 'blocks'));
      if (!existing)
        await buildIndex(config.directory, world, {
          rules: config.rules,
          onRegion(region, completed, total) {
            if (completed % 20 === 0 || completed === total)
              console.error(
                world.scene,
                completed + '/' + total,
                'last block',
                region.nodes,
                'nodes',
              );
          },
        });
      const index = await openIndex(config.directory, world, config.rules);
      if (corridors !== false && (await buildGuide(config.directory, index, world)))
        console.error(
          world.scene,
          'prepared district corridors for',
          world.targets.length,
          'interactions',
        );
      else if (existing && !routes)
        throw Error('Index already prepared. Choose a new --index destination to rebuild.');
      if (routes) {
        const guide =
          corridors === false ? undefined : await readGuide(config.directory, index, world);
        const solver = prepareRegional(world, { ...index, guide }, limits);
        try {
          await buildRoutes(
            config.directory,
            index.manifest.binding,
            world,
            solver,
            (n, solved) => {
              if (n % 25 === 0 || n === world.targets.length)
                console.error(
                  world.scene,
                  'collection',
                  n + '/' + world.targets.length,
                  solved,
                  'routes',
                );
            },
          );
        } finally {
          solver.clear();
        }
      }
    } finally {
      await world.close();
    }
  },
  async load(config) {
    const world = await openMap(config);
    try {
      const { index, guide, table, limits } = await openPrepared(config, world);
      const regional = prepareRegional(world, { ...index, guide }, limits);
      const solver = table ? withRoutes(config.directory, table, world, regional) : regional;
      return {
        async solve(request: IndexedRequest) {
          const result = await solver.solve(request);
          const { residentBytes, peakReservedBytes, readBytes } = world.stats();
          return {
            ...result,
            diagnostics: { ...result.diagnostics, residentBytes, peakReservedBytes, readBytes },
          };
        },
        async close() {
          solver.clear();
          await world.close();
        },
      };
    } catch (e) {
      await world.close();
      throw e;
    }
  },
} satisfies Adapter;
