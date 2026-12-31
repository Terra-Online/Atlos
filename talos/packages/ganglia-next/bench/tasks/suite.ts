import { isDeepStrictEqual } from 'node:util';

import type { z } from 'zod';

import { generateGameplay } from '#@/bench/tasks/generate.ts';
import { buildNavigation } from '#@/bench/tasks/navigation.ts';
import type { Task, Workload } from '#@/bench/tasks/types.ts';
import { gameplayWorkload, type selection } from '#@/bench/tasks/workload.ts';
import type { World } from '#@/src/data/world.ts';
import { routeQuerySchema } from '#@/src/schema.ts';
import type { Catalog, Preparation } from '#@/src/solver.ts';

export type Selection = z.input<typeof selection>;
export function validate(tasks: Task[]) {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task.id || ids.has(task.id)) throw new Error('Duplicate or empty case ' + task.id);
    ids.add(task.id);
    const query = routeQuerySchema.parse(task.query);
    if (!query.starts.length || new Set(query.starts.map((s) => s.id)).size !== query.starts.length)
      throw new Error('Missing or duplicate origins for ' + task.id);
  }
  return tasks;
}
export async function population(map: Preparation['map'], travelPoints: string) {
  const data = await generateGameplay({ ...map, travelPoints }, { group: 'census' });
  if (map.source && !isDeepStrictEqual(map.source, data.catalog.source))
    throw new Error('Catalog and physical world differ');
  const { anchors, targets } = data.catalog;
  const offline: Catalog = { anchors, targets };
  return {
    offline,
    summary: data.summary,
    collection: (options: Selection) => gameplayWorkload(data.catalog, options),
  };
}
export async function tasksFor(
  world: World,
  populationData: Awaited<ReturnType<typeof population>>,
  kind: Workload,
  options: Selection = {},
): Promise<Task[]> {
  switch (kind) {
    case 'collection':
      return validate(populationData.collection(options).cases);
    case 'navigation': {
      const navigation = await buildNavigation(world);
      if (!isDeepStrictEqual(world.source, navigation.source))
        throw new Error('Navigation source mismatch');
      return validate(navigation.cases);
    }
    default:
      throw new Error('Generate witnesses against the frozen index before dispatch');
  }
}
