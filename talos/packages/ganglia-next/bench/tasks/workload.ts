import { sha256 } from '@opendfieldmap/ganglia/scene-pack';
import { z } from 'zod';

import type { Catalog } from '#@/bench/tasks/catalog.ts';
import type { GroundArrival } from '#@/src/kernel/types.ts';

import { distance } from '../../../ganglia/src/model/placement.ts';

export const selection = z.object({
  group: z.enum(['pilot', 'census', 'holdout']).default('pilot'),
  variant: z.enum(['all', 'bases', 'nearest-disabled', 'partial', 'few', 'single']).default('all'),
  seed: z.string().min(1).default('gameplay'),
});
const bandLimitsMetres = [50, 100, 150];
const perBand = 16;

function ranked<T extends { id: string }>(items: T[], seed: string) {
  return items
    .map((item) => ({ item, key: sha256(Buffer.from(`${seed}/${item.id}`)) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
}

/** Select requests only after the complete scene catalog is available for indexing. */
export function gameplayWorkload(
  catalog: Catalog,
  options: z.input<typeof selection> = {},
  mechanismTargets?: ReadonlySet<string>,
) {
  const { group, variant, seed } = selection.parse(options);
  if (group === 'holdout' && !mechanismTargets)
    throw new Error('Holdout requires mechanism target identities from the same source');
  const teleports = catalog.anchors.filter((a) => a.kind === 'teleport');
  const anchors = variant === 'bases' ? catalog.anchors : teleports;
  // Unlock once per scene so changing targets cannot move a player's unlocks.
  const limits = { single: 1, few: 3, partial: Math.ceil(anchors.length / 2) };
  const unlocked = new Set(
    variant === 'single' || variant === 'few' || variant === 'partial'
      ? ranked(anchors, `${seed}/${catalog.scene}`).slice(0, limits[variant])
      : anchors,
  );
  const bands = Array.from({ length: bandLimitsMetres.length + 1 }, (): Catalog['targets'] => []);
  for (const target of catalog.targets) {
    const nearest = Math.min(...teleports.map((t) => distance(t.position, target.goal)));
    const index = bandLimitsMetres.filter((limit) => nearest >= limit).length;
    bands[index].push(target);
  }
  if (group === 'pilot' && bands.some((band) => band.length < perBand))
    throw new Error(`Pilot needs ${perBand} targets per distance band for ${catalog.scene}`);
  // Keep development identities fixed across unlock seeds. The census includes
  // every eligible goal, so it overlaps both development and holdout.
  const ordered = bands.map((band) => ranked(band, 'gameplay-pilot'));
  const pilot = new Set(ordered.flatMap((band) => band.slice(0, perBand)));
  const census = ordered.flat();
  const heldOut = (t: Catalog['targets'][number]) => !pilot.has(t) && !mechanismTargets?.has(t.id);
  const holdout = census.filter(heldOut);
  const selected = { census, pilot: [...pilot], holdout }[group];
  const pilotIds = new Set([...pilot].map((t) => t.id));
  const bandById = new Map(ordered.flatMap((band, i) => band.map((t) => [t.id, i] as const)));
  const cases = selected.map(({ id, goal, interaction }) => {
    const ordered = catalog.anchors.toSorted(
      (a, b) =>
        distance(a.position, goal) - distance(b.position, goal) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const closest = ordered.find((a) => a.kind === 'teleport');
    return {
      id,
      group: {
        pilot: pilotIds.has(id),
        holdout: !mechanismTargets?.has(id) && !pilotIds.has(id),
        mechanism: !!mechanismTargets?.has(id),
        airborne: !!interaction.airborne,
        band: bandById.get(id)!,
      },
      // A consumer may normalize its mutable RouteQuery in place. Keep the
      // offline catalog and requests for other trials independent.
      query: structuredClone({
        starts: ordered.map((a): GroundArrival => ({
          id: a.id,
          position: a.position,
          cost: 0,
          state:
            !unlocked.has(a) || (a === closest && variant === 'nearest-disabled')
              ? 'locked'
              : 'available',
          ...(a.requiresGroundProjection ? { groundRange: a.groundRange } : {}),
        })),
        goal,
        interaction,
      }),
    };
  });
  const byTemplate = new Map<string, number>();
  for (const { baseTemplate } of selected)
    byTemplate.set(baseTemplate, (byTemplate.get(baseTemplate) ?? 0) + 1);
  return {
    cases,
    summary: {
      group,
      variant,
      seed,
      bandLimitsMetres: [...bandLimitsMetres],
      populationByBand: bands.map((b) => b.length),
      sampleByTemplate: Object.fromEntries(byTemplate),
      sampleLevels: new Set(selected.map((t) => t.level)).size,
      starts: catalog.anchors.length,
      available: unlocked.size - Number(variant === 'nearest-disabled'),
      overlap: {
        census: cases.length,
        pilot: selected.filter((t) => pilot.has(t)).length,
        holdout: mechanismTargets ? selected.filter(heldOut).length : null,
        mechanisms: mechanismTargets
          ? selected.filter((t) => mechanismTargets.has(t.id)).length
          : null,
      },
    },
  };
}
