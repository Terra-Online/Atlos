import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';

import { z } from 'zod';

export const GiB = 1024 ** 3;
export function fingerprint(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
export async function checksum(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export async function directory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw Error('Unsafe storage directory ' + path);
  return path;
}

class InUse extends Error {}

// SQLite's rollback-journal locks are process scoped and released on crash.
// Readers share the database. BEGIN IMMEDIATE reserves the single writer
// without excluding readers, while cleanup needs an exclusive lock.
export async function lease(root: string, mode: 'read' | 'write' | 'clean' = 'read') {
  const file = join(await directory(root), 'access.sqlite');
  if (existsSync(file) && !(await lstat(file)).isFile()) throw Error('Unsafe lock file');
  const db = new DatabaseSync(file);
  try {
    for (;;) {
      try {
        db.exec(
          mode === 'read'
            ? 'BEGIN; SELECT count(*) FROM sqlite_schema'
            : mode === 'write'
              ? 'BEGIN IMMEDIATE'
              : 'BEGIN EXCLUSIVE',
        );
        return () => db.close();
      } catch (error) {
        if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error;
        if (db.isTransaction) db.exec('ROLLBACK');
        if (mode === 'clean')
          throw new InUse('Cache in use. Stop active builds or benchmarks before cleaning.');
        await pause(200);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface Stage {
  kind: 'catalog' | 'physics';
  inputs: Record<string, unknown>;
  budget: number;
}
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
function key({ kind, inputs }: Pick<Stage, 'kind' | 'inputs'>) {
  return fingerprint({ kind, inputs });
}

export async function readReceipt(dir: string, expected: string) {
  const path = join(dir, 'receipt.json');
  if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile())
    throw Error('Unsafe cache entry ' + dir);
  const receipt = record.parse(JSON.parse(await readFile(path, 'utf8')));
  if (key(receipt) !== expected) throw Error('Invalid cache identity ' + dir);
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
export async function plan(root: string, stage: Stage) {
  const ref = key(stage);
  const dir = join(await directory(join(await directory(root), 'objects')), ref);
  const hit = existsSync(dir);
  const receipt = hit ? await inspect(dir, ref) : undefined;
  return {
    kind: stage.kind,
    key: ref,
    directory: dir,
    hit,
    reason: hit
      ? 'validated existing receipt'
      : 'no published result for this client, scene and recipe',
    content: receipt && fingerprint(receipt),
    storedBytes: receipt?.files.reduce((sum, file) => sum + file.size, 0) ?? 0,
    additionalBytes: hit ? 0 : stage.budget,
  };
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
  const free = await available(root);
  if (!Number.isSafeInteger(extra) || extra < 0 || free < extra + reserve())
    throw Error(
      'Insufficient disk space. Available ' +
        free +
        ' bytes, need ' +
        extra +
        ' additional bytes plus ' +
        reserve() +
        ' reserved',
    );
}
export async function build(root: string, stage: Stage, produce: (dir: string) => Promise<void>) {
  const unlock = await lease(root, 'write');
  try {
    const item = await plan(root, stage);
    if (item.hit) return item;
    await checkSpace(root, stage.budget);
    const dir = await mkdtemp(join(root, 'objects', '.partial-'));
    try {
      await writeFile(join(dir, '.building'), item.key, { flag: 'wx' });
      await produce(dir);
      await checkSpace(root, 0);
      const files = [];
      for (const name of (await readdir(dir)).sort()) {
        if (name === '.building') continue;
        const file = join(dir, name);
        const stat = await lstat(file);
        if (!stat.isFile()) throw Error('Expected a regular output ' + file);
        files.push({ name, size: stat.size, sha256: await checksum(file) });
      }
      const receipt = record.parse({ kind: stage.kind, inputs: stage.inputs, files });
      await writeFile(join(dir, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx' });
      await rm(join(dir, '.building'));
      await rename(dir, item.directory);
      return item;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    unlock();
  }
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

interface Entry {
  key: string;
  directory: string;
  kind: string;
  bytes: number;
  inputs?: Stage['inputs'];
  selected?: boolean;
  protectedBy?: string;
}

async function describe(
  dir: string,
  entry: string,
  area: 'objects' | 'ranges',
  exclusive: boolean,
): Promise<Entry> {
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
      return unknown;
    return { ...base, kind: 'interrupted', bytes: await treeBytes(dir) };
  }
  // A damaged payload remains reclaimable when the receipt still proves ownership.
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
  const items: Entry[] = [];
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
        items.push(await describe(dir, key, area, exclusive));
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
  for (const item of items) if (active.has(item.key)) item.selected = true;
  return items;
}

export async function clean(root: string, apply: boolean, key?: string) {
  let busy = false,
    unlock;
  try {
    unlock = await lease(root, 'clean');
  } catch (e) {
    if (apply || !(e instanceof InUse)) throw e;
    busy = true;
    unlock = await lease(root);
  }
  try {
    const objects: Entry[] = [],
      protectedItems: Entry[] = [];
    for (const item of await inventory(root, !busy)) {
      if (key !== undefined && item.key !== key) continue;
      if (busy) item.protectedBy ??= 'Active readers or preparation';
      if (item.selected && !key)
        item.protectedBy ??= 'Selected world. Use --key explicitly to discard.';
      if (item.kind === 'download' && !key)
        item.protectedBy ??=
          'Resume data. Select --key explicitly to discard it and download again.';
      if (item.protectedBy) protectedItems.push(item);
      else objects.push(item);
    }
    if (apply) for (const item of objects) await rm(item.directory, { recursive: true });
    return { objects, protectedItems };
  } finally {
    unlock();
  }
}
