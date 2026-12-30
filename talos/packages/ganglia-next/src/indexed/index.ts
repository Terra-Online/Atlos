import { z } from 'zod';

import { prepareRegional, regionalDefaults, type IndexedRequest } from '#@/src/indexed/solver.ts';
import { buildIndex, openIndex } from '#@/src/indexed/store.ts';
import { openMap } from '#@/src/indexed/world.ts';
import type { Adapter } from '#@/src/solver.ts';

export default {
  async build(config) {
    const world = await openMap(config);
    try {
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
    } finally {
      await world.close();
    }
  },
  async load(config) {
    const options = z
      .partialRecord(z.enum(Object.keys(regionalDefaults)), z.int().nonnegative())
      .parse(config.options ?? {});
    const world = await openMap(config);
    try {
      const index = await openIndex(config.directory, world, config.rules);
      const solver = prepareRegional(world, index, options);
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
