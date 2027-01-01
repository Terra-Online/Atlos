import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { interaction } from '@opendfieldmap/ganglia-data/catalog';
import { sha256 } from '@opendfieldmap/ganglia-data/scene-pack';
import { z } from 'zod';

import { collectionQuery, collectionStart } from '#@/src/catalog.ts';
import type { IndexedRequest, prepareRegional } from '#@/src/indexed/solver.ts';
import type { Execution, Plan, RouteQuery } from '#@/src/kernel/types.ts';
import { planSchema } from '#@/src/schema.ts';
import type { Catalog } from '#@/src/solver.ts';

type Regional = ReturnType<typeof prepareRegional>;
type Proof = { plan: Plan; replay: Extract<Execution, { status: 'valid' }> };
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const table = z.object({
  binding: hex,
  entries: z.record(hex, z.object({ start: z.string(), digest: hex })),
});
const maxProof = 8 * 1024 ** 2;
const checksum = (binding: string, key: string, bytes: Buffer) =>
  sha256(Buffer.concat([Buffer.from(binding + key), bytes]));
const digest = (value: unknown) => sha256(Buffer.from(JSON.stringify(value)));
// Offline approaches assume catalog contacts and the map's default rules.
// Actual unlocks and arrival prices are always supplied by the live query.
export function catalogRequest(query: RouteQuery, conditions: IndexedRequest['conditions']) {
  return (
    !!query.interaction &&
    !query.initial &&
    !query.waypoints?.length &&
    !conditions.bounds &&
    !conditions.locomotion &&
    !conditions.movable
  );
}

type Origin = Pick<RouteQuery['starts'][number], 'position' | 'groundRange'>;
export function sameProjection(a: Origin, b: Origin) {
  return (
    isDeepStrictEqual(a.position, b.position) && isDeepStrictEqual(a.groundRange, b.groundRange)
  );
}
export function targetKey({ goal, interaction: rule }: Pick<RouteQuery, 'goal' | 'interaction'>) {
  return digest([goal, interaction.parse(rule)]);
}

// Only public teleports participate in the nominal query. The district binding
// covers geometry and movement semantics. Kinds affect the nominal starts.
function identity(binding: string, catalog: Catalog) {
  return digest([
    binding,
    catalog.anchors.map((a) => [a.id, a.kind, Boolean(collectionStart(a).groundRange)]),
  ]);
}

/** Explore the complete public catalog with zero arrival prices. Store exactly
 * one verified trajectory and its controls per solved interaction. No online
 * input, benchmark selection or reference route is available during this pass. */
export async function buildRoutes(
  root: string,
  binding: string,
  catalog: Catalog,
  solver: Regional,
  progress?: (done: number, solved: number) => void,
) {
  const dir = join(root, 'routes');
  if (existsSync(dir)) throw Error('Prepared routes already exist in ' + dir);
  const staging = await mkdtemp(join(root, '.routes-'));
  const signature = identity(binding, catalog);
  const entries: z.infer<typeof table>['entries'] = {};
  let done = 0,
    solved = 0;
  const signal = new AbortController().signal;
  try {
    for (const target of catalog.targets) {
      const key = targetKey(target);
      if (!entries[key]) {
        const query = collectionQuery(catalog, target);
        let best: Proof | undefined;
        const result = await solver.solve({
          query,
          conditions: {},
          signal,
          budgetMs: Infinity,
          deadline: Infinity,
          partial() {},
          publish(plan, replay) {
            best = { plan, replay };
          },
        });
        if (result.failure === 'error') throw Error(result.reason);
        if (best) {
          const bytes = Buffer.from(JSON.stringify(best));
          if (bytes.length > maxProof) throw Error('Collection trajectory too large');
          const packed = zstdCompressSync(bytes);
          await writeFile(join(staging, key + '.zst'), packed, { flag: 'wx' });
          entries[key] = { start: best.plan.start, digest: checksum(signature, key, packed) };
          solved++;
        }
      }
      progress?.(++done, solved);
    }
    await writeFile(join(staging, 'index.json'), JSON.stringify({ binding: signature, entries }));
    await rename(staging, dir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function readRoutes(root: string, binding: string, catalog: Catalog) {
  const dir = join(root, 'routes');
  if (!existsSync(dir)) return;
  const record = table.parse(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')));
  if (record.binding !== identity(binding, catalog))
    throw Error('Collection route index binding mismatch');
  return record;
}

export function withRoutes(
  root: string,
  { binding: stored, entries }: z.infer<typeof table>,
  catalog: Catalog,
  regional: Regional,
): Regional {
  const dir = join(root, 'routes');
  const origins = new Map(
    catalog.anchors
      .map((a) => collectionStart(a))
      .filter((a) => a.state === 'available')
      .map((a) => [a.id, a]),
  );
  function find({ query, conditions }: IndexedRequest) {
    if (!catalogRequest(query, conditions)) return;
    const key = targetKey(query);
    const record = entries[key];
    if (!record) return;
    const starts = query.starts.filter((a) => a.id === record.start);
    if (starts.length !== 1 || starts[0].state !== 'available') return;
    // Removing other starts cannot make a recorded route illegal. Preserve the
    // nominal competition unless a different origin becomes relatively cheaper.
    const { cost } = starts[0];
    for (const a of query.starts) {
      if (a.state !== 'available') continue;
      const known = origins.get(a.id);
      if (
        !known ||
        !Number.isFinite(a.cost) ||
        a.cost < 0 ||
        a.cost < cost ||
        !sameProjection(known, a)
      )
        return;
    }
    return { key, record, cost };
  }
  return {
    clear: regional.clear,
    async solve(request) {
      const { signal, deadline } = request;
      signal.throwIfAborted();
      const hit = find(request);
      if (!hit) return regional.solve(request);
      if (performance.now() >= deadline) return { reason: 'budget' };
      const { key, record, cost } = hit;
      let bytes: Buffer;
      try {
        bytes = await readFile(join(dir, key + '.zst'), { signal });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return {
            failure: 'input-unavailable',
            reason: 'input-unavailable: missing prepared route ' + key,
          };
        throw error;
      }
      if (checksum(stored, key, bytes) !== record.digest)
        throw Error('Corrupt prepared route ' + key);
      const { plan, replay }: Proof = JSON.parse(
        zstdDecompressSync(bytes, { maxOutputLength: maxProof }).toString(),
      );
      if (
        plan.start !== record.start ||
        replay.status !== 'valid' ||
        replay.arrival.id !== record.start ||
        replay.arrival.cost !== 0 ||
        !Number.isFinite(replay.cost + cost)
      )
        throw Error('Invalid prepared route ' + key);
      const controls = planSchema.parse(plan);
      signal.throwIfAborted();
      if (performance.now() >= deadline) return { reason: 'budget' };
      // Elapsed time in the trajectory starts at arrival. The price is charged
      // once at the boundary, exactly as in complete-plan execution.
      request.publish(controls, {
        ...replay,
        arrival: { ...replay.arrival, cost },
        cost: replay.cost + cost,
      });
      return { diagnostics: { preparedRoute: true, routeBytes: bytes.length } };
    },
  };
}
