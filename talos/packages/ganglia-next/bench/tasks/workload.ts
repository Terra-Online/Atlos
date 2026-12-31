import { distance } from '@opendfieldmap/ganglia-data/model/placement';
import { sha256 } from '@opendfieldmap/ganglia-data/scene-pack';
import { z } from 'zod';

import { collectionQuery, type Catalog } from '#@/src/catalog.ts';

export const selection = z.object({
  group: z.enum(['pilot', 'census']).default('pilot'),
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
export function gameplayWorkload(catalog: Catalog, options: z.input<typeof selection> = {}) {
  const { group, variant, seed } = selection.parse(options);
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
  // Keep development identities fixed across unlock seeds. The census includes
  // every eligible goal, including the development sample.
  const ordered = bands.map((band) => ranked(band, 'gameplay-pilot'));
  const pilot = new Set(ordered.flatMap((band) => band.slice(0, perBand)));
  const census = ordered.flat();
  const selected = group === 'pilot' ? [...pilot] : census;
  const pilotIds = new Set([...pilot].map((t) => t.id));
  const bandById = new Map(ordered.flatMap((band, i) => band.map((t) => [t.id, i] as const)));
  const cases = selected.map(({ id, goal, interaction }) => {
    const query = collectionQuery(catalog, { goal, interaction }, (a) => unlocked.has(a));
    if (variant === 'nearest-disabled') {
      const closest = query.starts.find((a) => a.state === 'available');
      if (closest) closest.state = 'locked';
    }
    return {
      id,
      group: {
        pilot: pilotIds.has(id),
        airborne: !!interaction.airborne,
        band: bandById.get(id)!,
      },
      query,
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
      },
    },
  };
}
