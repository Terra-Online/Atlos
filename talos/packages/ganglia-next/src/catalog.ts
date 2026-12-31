import type { Catalog } from '@opendfieldmap/ganglia-data/catalog';
import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import type { GroundArrival } from '#@/src/kernel/types.ts';
export {
  gameplayCatalog,
  sourceSchema,
  targetId,
  validateArrivals,
  arrivalCatalog,
  type Catalog,
} from '@opendfieldmap/ganglia-data/catalog';
export function collectionQuery(
  catalog: Catalog,
  { goal, interaction }: Pick<Catalog['targets'][number], 'goal' | 'interaction'>,
  available = (a: Catalog['anchors'][number]) => a.kind === 'teleport',
) {
  const ordered = catalog.anchors.toSorted(
    (a, b) =>
      distance(a.position, goal) - distance(b.position, goal) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  // Solvers may normalize their query in place. Keep the catalog immutable.
  return structuredClone({
    starts: ordered.map((a): GroundArrival => ({
      id: a.id,
      position: a.position,
      cost: 0,
      state: available(a) ? 'available' : 'locked',
      ...(a.requiresGroundProjection ? { groundRange: a.groundRange } : {}),
    })),
    goal,
    interaction,
  });
}
