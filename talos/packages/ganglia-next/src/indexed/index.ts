import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { buildRoutes, withRoutes } from '#@/src/indexed/collection.ts';
import { buildGuide, readGuide } from '#@/src/indexed/guide.ts';
import { prepareRegional, regionalDefaults, type IndexedRequest } from '#@/src/indexed/solver.ts';
import { buildIndex, openIndex } from '#@/src/indexed/store.ts';
import { openMap } from '#@/src/indexed/world.ts';
import type { Adapter, Preparation } from '#@/src/solver.ts';

function settings(config: Preparation) {
  const { routes, corridors, ...limits } = config.options ?? {};
  return {
    routes: z.boolean().optional().parse(routes),
    corridors: z.boolean().optional().parse(corridors),
    limits: z
      .partialRecord(z.enum(Object.keys(regionalDefaults)), z.int().nonnegative())
      .parse(limits),
  };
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
    const { routes, corridors, limits } = settings(config);
    const world = await openMap(config);
    try {
      const index = await openIndex(config.directory, world, config.rules);
      const guide =
        corridors === false ? undefined : await readGuide(config.directory, index, world);
      if (corridors && !guide)
        throw Error('Missing district corridors. Prepare them with --build.');
      const regional = prepareRegional(world, { ...index, guide }, limits);
      const useRoutes = routes ?? Object.keys(limits).length === 0;
      const solver = useRoutes
        ? await withRoutes(config.directory, index.manifest.binding, world, regional)
        : regional;
      if (routes && solver === regional)
        throw Error('Missing prepared collection routes. Use --build with the same routes option.');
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
