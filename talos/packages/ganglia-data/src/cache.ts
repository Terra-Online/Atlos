import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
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
export function id(input: unknown) {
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
          throw Error('Cache in use. Stop active builds or benchmarks before cleaning.');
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
  return id({ kind, inputs });
}

async function readReceipt(dir: string, expected: string) {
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
          ' --dry-run, then use --apply and prepare again.',
      );
  }
  return receipt;
}
export async function plan(root: string, stage: Stage) {
  const ref = key(stage);
  const dir = join(await directory(join(await directory(root), 'objects')), ref);
  const hit = existsSync(dir);
  if (hit) await inspect(dir, ref);
  return {
    kind: stage.kind,
    key: ref,
    directory: dir,
    hit,
    reason: hit
      ? 'validated existing receipt'
      : 'no published result for this client, scene and recipe',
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
    else if (entry.isFile()) bytes += (await lstat(file)).size;
  }
  return bytes;
}

export async function inventory(root: string, exclusive = false) {
  const objects = await directory(join(await directory(root), 'objects'));
  const items = [];
  for (const entry of await readdir(objects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const ref = entry.name;
    const dir = join(objects, ref);
    if (/^\.partial-[\w-]+$/.test(ref)) {
      const marker = join(dir, '.building');
      if (
        existsSync(marker) &&
        (await lstat(marker)).isFile() &&
        hash.safeParse(await readFile(marker, 'utf8')).success
      )
        items.push({
          key: ref,
          kind: exclusive ? 'interrupted' : 'staging',
          bytes: exclusive ? await treeBytes(dir) : 0,
          pinned: !exclusive,
        });
      continue;
    }
    if (!hash.safeParse(ref).success) continue;
    try {
      // A damaged payload remains reclaimable when the receipt still proves
      // ownership. Never infer ownership from a directory name alone.
      const r = await readReceipt(dir, ref);
      const names = new Set(r.files.map((f) => f.name));
      const entries = await readdir(dir, { withFileTypes: true });
      if (entries.some((f) => !f.isFile() || (f.name !== 'receipt.json' && !names.has(f.name))))
        throw Error('Unmanaged content');
      items.push({
        key: ref,
        kind: r.kind,
        inputs: r.inputs,
        bytes: await treeBytes(dir),
        pinned: existsSync(join(root, 'pins', ref)),
      });
    } catch {
      items.push({ key: ref, kind: 'unverified', bytes: 0, pinned: true });
    }
  }
  return items;
}

export async function clean(root: string, apply: boolean, key?: string) {
  const unlock = await lease(root, 'clean');
  try {
    const items = (await inventory(root, true)).filter(
      (i) => !i.pinned && (key === undefined || key === i.key),
    );
    if (apply)
      for (const item of items) await rm(join(root, 'objects', item.key), { recursive: true });
    return items;
  } finally {
    unlock();
  }
}
