import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  Store,
  directory,
  exclusive,
  hash as fingerprint,
  readReceipt as readStored,
  checkSpace as budget,
  cleanup,
  type Entry,
} from '3d-data-builder';
import { z } from 'zod';
export { directory, hash as fingerprint, checksum, lease } from '3d-data-builder';
import { checksum } from '3d-data-builder';
import { download, reserve, treeBytes } from '3d-data-builder/client/storage';
export { GiB, available, reserve } from '3d-data-builder/client/storage';
export const owner = 'ganglia-data';
export const store = (root: string) => new Store(root, { owner, reserveBytes: reserve() });
export type Kind = 'catalog' | 'physics';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const reference = z.object({ key: hash, content: hash });
const selection = z.object({
  catalog: reference,
  physics: reference,
  enabled: reference.optional(),
});

const selectionName = /^([a-f0-9]{64})-([a-z0-9_-]+)\.json$/;
function selectionFile(client: string, scene: string) {
  const name = client + '-' + scene + '.json';
  if (!selectionName.test(name)) throw Error('Invalid world selection name');
  return name;
}

export async function current(root: string, client: string, scene: string) {
  const dir = join(root, 'worlds');
  if (!existsSync(dir)) return;
  const path = join(await directory(dir), selectionFile(client, scene));
  if (!existsSync(path)) return;
  if (!(await lstat(path)).isFile()) throw Error('Unsafe world selection ' + path);
  return selection.parse(JSON.parse(await readFile(path, 'utf8')));
}

// Commit the base pair and any derived traversal together. A late worker can
// extend the same selection but only a refresh may displace a different one.
export async function publish(
  root: string,
  client: string,
  scene: string,
  pair: z.infer<typeof selection>,
  refresh: boolean,
) {
  const dir = await directory(join(root, 'worlds'));
  const path = join(dir, selectionFile(client, scene));
  const tmp = join(dir, randomUUID());
  const value = selection.parse(pair);
  const unlock = await exclusive(root, selectionFile(client, scene));
  try {
    const saved = await current(root, client, scene);
    if (saved) {
      const same =
        fingerprint(saved.catalog) === fingerprint(value.catalog) &&
        fingerprint(saved.physics) === fingerprint(value.physics);
      if (same && !value.enabled) return;
      if (same && saved.enabled && fingerprint(saved.enabled) === fingerprint(value.enabled))
        return;
      if (!refresh && (!same || saved.enabled))
        throw Error('World selection changed during preparation. Retry or use --refresh.');
    }
    await writeFile(tmp, JSON.stringify(value), { flag: 'wx' });
    await rename(tmp, path);
  } finally {
    unlock();
    await rm(tmp, { force: true });
  }
}

const record = z.object({
  kind: z.enum(['catalog', 'physics']),
  inputs: z.record(z.string(), z.unknown()),
  files: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
        size: z.int().nonnegative(),
        sha256: hash,
      }),
    )
    .nonempty(),
});
export type Receipt = z.infer<typeof record>;
export function pairingId(extractor: string) {
  return extractor === 'pc164-v1'
    ? '5bdfd3333036bc75730a10fc21b401cbc473f4c549890ccb8273d3203a02fb3a'
    : extractor;
}

export async function readReceipt(dir: string, expected: string) {
  const path = join(dir, 'receipt.json');
  if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile())
    throw Error('Unsafe cache entry ' + dir);
  const raw = JSON.parse(await readFile(path, 'utf8'));
  if (raw.recipe) {
    const { recipe, files } = await readStored(dir, expected);
    if (recipe.owner !== owner) throw Error('Foreign artifact');
    // The old reader pairs on the extractor field and authenticates the whole
    // receipt. Project only new receipts onto the verified PC 1.6.4 pairing ID.
    // The actual producer and the portable recipe remain in the stored receipt.
    const inputs = { ...recipe.inputs };
    if (typeof inputs.extractor === 'string') inputs.extractor = pairingId(inputs.extractor);
    return record.parse({ kind: recipe.name, inputs, files });
  }
  const receipt = record.parse(raw);
  if (fingerprint({ kind: receipt.kind, inputs: receipt.inputs }) !== expected)
    throw Error('Invalid cache identity ' + dir);
  return receipt;
}

export async function inspect(dir: string, expected: string, deep = false) {
  const receipt = await readReceipt(dir, expected);
  for (const f of receipt.files) {
    const file = join(dir, f.name);
    const s = await lstat(file);
    if (
      !s.isFile() ||
      s.size !== f.size ||
      ((deep || !f.name.endsWith('.bin')) && (await checksum(file)) !== f.sha256)
    )
      throw Error(
        'Damaged cache file ' +
          file +
          '. Check pnpm --filter 3d-data-builder ganglia:clean --key ' +
          expected +
          ' --dry-run, then use --apply and prepare-world --refresh.',
      );
  }
  return receipt;
}
export async function checkSpace(root: string, extra: number) {
  budget(root, extra, reserve());
}

async function describe(
  dir: string,
  entry: string,
  area: 'objects' | 'ranges',
  exclusive: boolean,
): Promise<Entry | undefined> {
  const base = { directory: dir, key: entry };
  const unknown = {
    ...base,
    kind: 'unverified',
    bytes: 0,
    protectedBy: 'Unverified ownership or unmanaged files',
  };
  if (area === 'ranges') return (await download(dir, entry)) ?? unknown;
  if (entry.startsWith('.partial-')) {
    if (!exclusive)
      return { ...base, kind: 'staging', bytes: 0, protectedBy: 'Preparation may still be active' };
    const marker = join(dir, '.building');
    if (!(await lstat(marker)).isFile() || !hash.safeParse(await readFile(marker, 'utf8')).success)
      return;
    return { ...base, kind: 'interrupted', bytes: await treeBytes(dir) };
  }
  // A damaged payload remains reclaimable when the receipt still proves ownership.
  const path = join(dir, 'receipt.json');
  if (!(await lstat(path)).isFile()) return unknown;
  // The Store already accounts for all new receipts, including other owners.
  if (JSON.parse(await readFile(path, 'utf8')).recipe) return;
  const r = await readReceipt(dir, entry);
  const names = new Set(r.files.map((f) => f.name));
  const entries = await readdir(dir, { withFileTypes: true });
  // Unrelated files prevent deleting the directory. The receipt still identifies
  // the artifact, whose own files are checked by inspect before use.
  const unmanaged = entries.some(
    (f) => !f.isFile() || (f.name !== 'receipt.json' && !names.has(f.name)),
  );
  return {
    ...base,
    kind: r.kind,
    inputs: r.inputs,
    bytes: unmanaged ? r.files.reduce((n, f) => n + f.size, 0) : await treeBytes(dir),
    protectedBy: unmanaged
      ? unknown.protectedBy
      : existsSync(join(dir, '../../pins', entry))
        ? 'Pinned snapshot'
        : undefined,
  };
}

async function selectedKeys(root: string) {
  const keys = new Set<string>();
  const dir = join(root, 'worlds');
  if (existsSync(dir))
    for (const name of await readdir(await directory(dir))) {
      const match = selectionName.exec(name);
      if (!match) continue;
      const pair = await current(root, match[1], match[2]);
      if (pair) {
        keys.add(pair.catalog.key);
        keys.add(pair.physics.key);
        if (pair.enabled) keys.add(pair.enabled.key);
      }
    }
  return keys;
}

async function entries(root: string, areas: ('objects' | 'ranges')[], exclusive = false) {
  await directory(root);
  const items: Entry[] = areas.includes('objects') ? await store(root).inventory() : [];
  for (const area of areas) {
    const base = join(root, area);
    if (!existsSync(base)) continue;
    if (!(await lstat(base)).isDirectory()) throw Error('Unsafe storage directory ' + base);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const key = entry.name;
      if (
        !entry.isDirectory() ||
        (!hash.safeParse(key).success && !(area === 'objects' && /^\.partial-[\w-]+$/.test(key)))
      )
        continue;
      const dir = join(base, key);
      try {
        const info = await describe(dir, key, area, exclusive);
        if (info) items.push(info);
      } catch {
        items.push({
          directory: dir,
          key,
          kind: 'unverified',
          bytes: 0,
          protectedBy: 'Receipt unavailable',
        });
      }
    }
  }
  return items;
}

export async function artifacts(root: string, client: string, scene: string) {
  return (await entries(root, ['objects'])).filter(
    (item) => item.inputs?.client === client && item.inputs.scene === scene,
  );
}

export async function inventory(root: string, exclusive = false) {
  const items = await entries(root, ['objects', 'ranges'], exclusive);
  const active = await selectedKeys(root);
  for (const item of items) {
    if (active.has(item.key)) item.selected = true;
    if (existsSync(join(root, 'pins', item.key))) item.protectedBy ??= 'Pinned snapshot';
  }
  return items;
}

export async function clean(root: string, apply: boolean, key?: string) {
  return cleanup(root, { apply, key }, async (exclusive) => {
    const items = await inventory(root, exclusive);
    for (const item of items) {
      if (item.selected && !key)
        item.protectedBy ??= 'Selected world. Use --key explicitly to discard.';
      if (item.kind === 'download' && !key)
        item.protectedBy ??=
          'Resume data. Select --key explicitly to discard it and download again.';
    }
    return items;
  });
}
