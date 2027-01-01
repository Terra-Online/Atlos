import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { sha256 } from '@opendfieldmap/ganglia-data/scene-pack';
import { z } from 'zod';

import { collectionStart } from '#@/src/catalog.ts';
import { sameProjection, targetKey } from '#@/src/indexed/collection.ts';
import type { openIndex } from '#@/src/indexed/store.ts';
import { encode, nativeLibrary } from '#@/src/kernel/binary.ts';
import type { GroundArrival, RouteQuery } from '#@/src/kernel/types.ts';
import type { Catalog } from '#@/src/solver.ts';

type Index = Awaited<ReturnType<typeof openIndex>>;
const maxSize = 64 * 1024 ** 2;
const path = (root: string) => join(root, 'corridors.zst');
function binding({ manifest }: Index) {
  return sha256(
    Buffer.from(JSON.stringify([manifest.binding, manifest.regions.map((r) => r.sha256)])),
  );
}

/** Traverse one compact graph offline. Persist only district numbers and
 * nominal durations for each connected anchor and public interaction. */
export async function buildGuide(root: string, index: Index, catalog: Catalog) {
  const file = path(root);
  if (existsSync(file)) return false;
  const { library } = nativeLibrary();
  const graph = new library.CorridorBuilder(
    encode(catalog.targets.map(({ goal, interaction }) => ({ position: goal, interaction }))),
  );
  for (const [i, block] of index.manifest.regions.entries()) {
    if (block.nodes) graph.add(i, await index.load(block));
  }
  // Each interaction occupies one line so opening a large catalog doesn't
  // allocate the full set of anchor-to-target pairs in the online process.
  const payload = Buffer.from([binding(index), ...graph.finish()].join('\n'));
  if (payload.length > maxSize) throw Error('District corridors exceed the guide size limit');
  const bytes = zstdCompressSync(payload, {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, bytes, { flag: 'wx' });
    await link(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
  return true;
}

export interface Approach {
  origin: GroundArrival;
  regions: readonly number[];
}

export interface Guide {
  digest: string;
  approach(query: RouteQuery): Approach | undefined;
}

export async function readGuide(
  root: string,
  index: Index,
  catalog: Catalog,
): Promise<Guide | undefined> {
  const file = path(root);
  if (!existsSync(file)) return;
  const row = z.array(
    z.object({
      start: z.string(),
      seconds: z.number().nonnegative(),
      regions: z.array(
        z
          .int()
          .min(0)
          .max(index.manifest.regions.length - 1),
      ),
    }),
  );
  const packed = await readFile(file);
  const bytes = zstdDecompressSync(packed, { maxOutputLength: maxSize });
  const [id, ...lines] = bytes.toString().split('\n');
  if (id !== binding(index) || lines.length !== catalog.targets.length)
    throw Error('Corridor guide binding mismatch');
  const targets = new Map(catalog.targets.map((t, i) => [targetKey(t), lines[i]]));
  const anchors = new Map(catalog.anchors.map((a) => [a.id, collectionStart(a)]));
  return {
    digest: sha256(packed),
    approach(query) {
      if (!query.interaction) return;
      const line = targets.get(targetKey(query));
      if (line === undefined) return;
      const hints = row.parse(JSON.parse(line));
      const available = new Map<string, GroundArrival>();
      for (const start of query.starts) {
        if (start.state !== 'available') continue;
        const known = anchors.get(start.id);
        if (known && sameProjection(known, start)) available.set(start.id, start);
      }
      // These estimates ignore conditional moves and the resource clock. They
      // guide I/O and refinement. Only replay can authorize a delivery.
      let best = Infinity;
      let selected: Approach | undefined;
      for (const candidate of hints) {
        const origin = available.get(candidate.start);
        if (!origin) continue;
        const total = origin.cost + candidate.seconds;
        if (total < best) {
          best = total;
          selected = { origin, regions: candidate.regions };
        }
      }
      return selected;
    },
  };
}
