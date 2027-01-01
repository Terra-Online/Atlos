import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import {
  Store,
  directory,
  hash as fingerprint,
  readReceipt as readStored,
  checkSpace as budget,
  cleanup,
  type Entry,
} from '3d-data-builder';
import { z } from 'zod';
export { directory, hash as fingerprint, checksum, lease } from '3d-data-builder';
import { checksum } from '3d-data-builder';

export const GiB = 1024 ** 3;
export const owner = 'ganglia-data';
export const store = (root: string) => new Store(root, { owner, reserveBytes: reserve() });
export type Kind = 'catalog' | 'physics';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const reference = z.object({ key: hash, content: hash });
const selection = z.object({ catalog: reference, physics: reference });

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

// Read leases exclude cleanup. Only a deliberate refresh may replace another
// process's selection if it finishes while a first build is in progress.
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
  await writeFile(tmp, JSON.stringify(value), { flag: 'wx' });
  try {
    if (refresh) await rename(tmp, path);
    else {
      try {
        await link(tmp, path);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        if (fingerprint(await current(root, client, scene)) !== fingerprint(value))
          throw Error('World selection changed during preparation. Retry.');
      }
    }
  } finally {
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
    if (inputs.extractor === 'pc164-v1')
      inputs.extractor = '5bdfd3333036bc75730a10fc21b401cbc473f4c549890ccb8273d3203a02fb3a';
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
          '. Check pnpm clean --key ' +
          expected +
          ' --dry-run, then use --apply and prepare-world --refresh.',
      );
  }
  return receipt;
}
export async function available(root: string) {
  const { bavail, bsize } = await statfs(root);
  return bavail * bsize;
}
export function reserve() {
  const n = Number(process.env.GANGLIA_RESERVE_GIB ?? 32);
  if (!Number.isFinite(n) || n < 0) throw Error('Invalid GANGLIA_RESERVE_GIB');
  return Math.ceil(n * GiB);
}
export async function checkSpace(root: string, extra: number) {
  budget(root, extra, reserve());
}

async function treeBytes(dir: string) {
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) bytes += await treeBytes(file);
    else if (entry.isFile()) {
      const s = await lstat(file);
      // The split ZIP central directory is a sparse file, not a full archive.
      bytes += Math.min(s.size, s.blocks * 512);
    }
  }
  return bytes;
}

export async function rangeCache(root: string, digest: string) {
  const cache = await directory(join(root, 'ranges'));
  const dir = join(cache, hash.parse(digest));
  const marker = join(dir, '.managed');
  if (!existsSync(dir)) {
    await mkdir(dir, { mode: 0o700 });
    await writeFile(marker, digest, { flag: 'wx' });
  } else if (
    !(await lstat(dir)).isDirectory() ||
    !(await lstat(marker)).isFile() ||
    (await readFile(marker, 'utf8')) !== digest
  ) {
    throw Error('Unmanaged download cache');
  }
  return cache;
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
  if (area === 'ranges') {
    const marker = join(dir, '.managed');
    if (!(await lstat(marker)).isFile() || (await readFile(marker, 'utf8')) !== entry)
      return unknown;
    const names = await readdir(dir, { withFileTypes: true });
    if (
      names.some(
        (f) => !f.isFile() || !/^(?:\.managed|index-\d+-\d+\.zip|\d+-\d+-\d+)$/.test(f.name),
      )
    )
      return unknown;
    return { ...base, kind: 'download', bytes: await treeBytes(dir) };
  }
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
