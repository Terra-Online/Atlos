import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { hash } from '3d-data-builder';
import type { Client } from '3d-data-builder/client';
import { z } from 'zod';

import { normalizeRawMarker } from '../../../../scripts/marker-data.mjs';
import {
  applyMarkerOverrides,
  validateManualOverrides,
} from '../../../../src/data/marker/overrides.js';
import { canonicalPointId } from '../../../../src/data/marker/pointId.ts';
import type { Marker } from './points.ts';

const subregion = z.string().regex(/^[A-Z]+_\d+$/);
const id = z.string().regex(/^\d+$/);
const position = z.tuple([z.number(), z.number(), z.number()]);
const binding = z.object({
  source: z.object({ buildGuid: z.string(), contentHash: z.string() }),
  root: z.string().default('.'),
  locator: z.literal('workspace').optional(),
  revision: z.string().min(1),
  coverage: z.enum(['complete', 'development']),
  aliases: z.record(id, id).optional(),
  // Historical locator profiles can differ per level. Only accept coordinates
  // whose owner is explicit. Never execute scripts from a data snapshot.
  positions: z.record(id, z.object({ scene: z.string(), level: z.string(), position })).default({}),
});
const row = z.object({
  id,
  subregId: subregion,
  tier: z.int(),
  type: z.string(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
});
const change = z.object({ id, op: z.enum(['add', 'update', 'delete']).optional() }).passthrough();
const types = z.record(
  z.string(),
  z.object({ category: z.object({ sub: z.string().optional() }).optional() }),
);
async function json(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function readMap(file: string, client: Client, full: boolean) {
  const descriptor = binding.parse(await json(file));
  const { source, revision, coverage, positions } = descriptor;
  if (
    source.buildGuid !== client.source.buildGuid ||
    source.contentHash !== client.source.contentHash
  )
    throw Error('Map snapshot and client belong to different builds');
  if (full && coverage !== 'complete')
    throw Error('A full catalog requires a complete map snapshot');
  const root = resolve(dirname(file), descriptor.root);
  const data = join(root, 'src/data');
  const workspace = root === resolve(import.meta.dirname, '../../../..');
  const regions = z
    .record(z.string(), z.object({ subregions: z.array(subregion) }))
    .parse(await json(join(data, 'map/region.json')));
  const owners = new Map<string, string>();
  for (const [region, r] of Object.entries(regions))
    for (const sub of r.subregions) {
      if (owners.has(sub)) throw Error('Duplicate partition ' + sub);
      owners.set(sub, region);
    }
  const entries: z.infer<typeof row>[] = [];
  const seen = new Set<string>();
  for (const sub of [...owners.keys()].sort((a, b) => a.localeCompare(b))) {
    const rows = z.array(z.unknown()).parse(await json(join(data, 'marker/data', sub + '.json')));
    for (const raw of rows) {
      // World still owns entity references without a 2D icon type.
      const marker = row.parse(
        normalizeRawMarker(
          Array.isArray(raw) && raw.length === 6 && raw[5] === null
            ? [...raw.slice(0, 5), '']
            : raw,
          sub,
        ),
      );
      if (seen.has(marker.id) || marker.subregId !== sub)
        throw Error('Duplicate or misplaced marker ' + marker.id);
      seen.add(marker.id);
      entries.push(marker);
    }
  }
  const typeMap = types.parse(await json(join(data, 'marker/type.json')));
  const changes = change.array().parse(await json(join(data, 'marker/manual/overrides.json')));
  // A historical partition may already have removed a tombstoned row.
  const active = changes.filter((c) => c.op !== 'delete' || seen.has(c.id));
  validateManualOverrides(active, entries, typeMap, new Set(owners.keys()));
  const effective = row.array().parse(applyMarkerOverrides(entries, active));
  const corrected = new Set(
    active.filter((c) => ['pos', 'x', 'y', 'z'].some((k) => k in c)).map((c) => c.id),
  );
  const aliases = descriptor.aliases ?? {};
  const ids = new Set(effective.map((m) => m.id));
  if (ids.size !== effective.length) throw Error('Ambiguous effective marker IDs');
  for (const [alias, destination] of Object.entries(aliases)) {
    if (!ids.has(destination) || Object.hasOwn(aliases, destination))
      throw Error('Invalid alias ' + alias + ' -> ' + destination);
    if (workspace && canonicalPointId(alias) !== alias && canonicalPointId(alias) !== destination)
      throw Error('Conflicting map alias ' + alias);
  }
  const markers: Marker[] = [];
  for (const m of effective) {
    const canonical = aliases[m.id] ?? (workspace ? canonicalPointId(m.id) : m.id);
    if (canonical !== m.id) {
      if (!ids.has(canonical)) throw Error('Missing destination of alias ' + m.id);
      continue;
    }
    const region = owners.get(m.subregId);
    if (!region) throw Error('Missing partition ' + m.subregId);
    const boss = /^680000000\d{2}$/.test(m.id);
    if (boss && (region !== 'Wuling' || typeMap[m.type]?.category?.sub !== 'boss'))
      throw Error('Invalid manual destination ' + m.id);
    const placement = positions[m.id];
    const convert = (boss || corrected.has(m.id)) && !placement;
    if (convert && !workspace && !descriptor.locator)
      throw Error('Missing converted position and level for ' + m.id);
    markers.push({
      id: m.id,
      region,
      subregion: m.subregId,
      tier: m.tier,
      boss,
      ...(convert ? { coordinates: { x: m.x, y: m.y, z: m.z } } : {}),
      ...(placement
        ? {
            position: placement.position,
            location: { scene: placement.scene, level: placement.level },
          }
        : {}),
    });
  }
  for (const id of Object.keys(positions))
    if (!markers.some((m) => m.id === id)) throw Error('Position for missing marker ' + id);
  const refs = markers
    .filter((m) => !m.boss)
    .map(({ id, region, subregion, tier }) => ({ id, region, subregion, tier }));
  return {
    markers,
    refs,
    provenance: {
      revision,
      coverage,
      digest: hash({ source, regions, entries, changes, aliases, markers }),
    },
  };
}
