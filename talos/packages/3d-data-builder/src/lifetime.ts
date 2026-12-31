import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, writeFile, rm, rename, link } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { lease, InUse } from './coordination.ts';
import { directory, validKey, readReceipt, type Output } from './storage.ts';

type Selection = Record<string, string>;
const label = (s: string) => {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(s)) throw Error('Invalid selection label');
  return s;
};
async function selectionPath(root: string, owner: string, name: string) {
  const dir = await directory(join(await directory(join(root, 'references')), label(owner)));
  return join(dir, label(name) + '.json');
}
async function read(path: string): Promise<Selection> {
  if (!(await lstat(path)).isFile()) throw Error('Unsafe selection ' + path);
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((k) => typeof k !== 'string' || !validKey(k))
  )
    throw Error('Invalid selection ' + path);
  return value;
}
export async function selections(root: string, owner: string) {
  const dir = await directory(join(await directory(join(root, 'references')), label(owner)));
  return (await readdir(dir))
    .filter((name) => name.endsWith('.json'))
    .map((name) => label(name.slice(0, -5)))
    .sort();
}

export async function selected(root: string, owner: string, name: string) {
  const path = await selectionPath(root, owner, name);
  if (existsSync(path)) return read(path);
}
export async function select(
  root: string,
  owner: string,
  name: string,
  value: Selection,
  replace: boolean,
) {
  const path = await selectionPath(root, owner, name);
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(value), { flag: 'wx' });
  try {
    if (replace) await rename(tmp, path);
    else
      try {
        await link(tmp, path);
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e;
        if (!isDeepStrictEqual(value, await read(path)))
          throw Error('Selection changed during preparation. Retry.');
      }
  } finally {
    await rm(tmp, { force: true });
  }
}

// References are read across all namespaces, even if a consumer isn't installed.
async function retained(root: string) {
  const keys = new Set<string>();
  const dir = join(root, 'references');
  if (!existsSync(dir)) return keys;
  for (const owner of await readdir(await directory(dir), { withFileTypes: true })) {
    if (!owner.isDirectory()) throw Error('Unknown owner in reference directory');
    const base = join(dir, owner.name);
    for (const file of await readdir(base)) {
      if (file.endsWith('.json'))
        for (const key of Object.values(await read(join(base, file)))) keys.add(key);
    }
  }
  return keys;
}

export interface Entry {
  key: string;
  directory: string;
  kind: string;
  bytes: number;
  inputs?: Record<string, unknown>;
  protectedBy?: string;
  selected?: boolean;
}

async function knownFiles(dir: string, files: Output[]) {
  const names = new Set(files.map((f) => f.name));
  const folders = new Set<string>();
  for (const name of names) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  async function visit(path: string, prefix: string): Promise<boolean> {
    for (const f of await readdir(path, { withFileTypes: true })) {
      const name = prefix + f.name;
      if (f.isDirectory() && folders.has(name)) {
        if (!(await visit(join(path, f.name), name + '/'))) return false;
      } else if (!f.isFile() || (!names.has(name) && name !== 'receipt.json')) return false;
    }
    return true;
  }
  return visit(dir, '');
}

export async function inventory(root: string, owner: string): Promise<Entry[]> {
  const base = await directory(join(root, 'objects'));
  const result: Entry[] = [];
  for (const item of await readdir(base, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const key = item.name;
    const dir = join(base, key);
    try {
      if (key.startsWith('.partial-')) {
        const p = join(dir, '.building');
        if (!(await lstat(p)).isFile()) continue;
        const marker = JSON.parse(await readFile(p, 'utf8'));
        if (marker.owner === owner && validKey(marker.key))
          result.push({ key, directory: dir, kind: 'interrupted', bytes: 0 });
      } else if (validKey(key)) {
        const { recipe, files } = await readReceipt(dir, key);
        if (recipe.owner !== owner) continue;
        result.push({
          key,
          directory: dir,
          kind: recipe.name,
          inputs: recipe.inputs,
          bytes: files.reduce((n, f) => n + f.size, 0),
          protectedBy: (await knownFiles(dir, files)) ? undefined : 'Unmanaged files',
        });
      }
    } catch {
      // Other formats, incomplete receipts and unverified directories are never ours to delete.
    }
  }
  return result;
}

export interface CleanOptions {
  apply?: boolean;
  key?: string;
}
export async function cleanup(
  root: string,
  options: CleanOptions,
  owned: (exclusive: boolean) => Promise<Entry[]>,
) {
  let busy = false,
    unlock;
  try {
    unlock = await lease(root, 'clean');
  } catch (e) {
    if (options.apply || !(e instanceof InUse)) throw e;
    busy = true;
    unlock = await lease(root);
  }
  try {
    const keep = await retained(root);
    const objects: Entry[] = [],
      protectedItems: Entry[] = [];
    for (const item of await owned(!busy)) {
      if (options.key !== undefined && options.key !== item.key) continue;
      if (busy) item.protectedBy ??= 'Active readers or preparation';
      if (keep.has(item.key)) item.protectedBy ??= 'Selected artifact';
      if (item.protectedBy) protectedItems.push(item);
      else objects.push(item);
    }
    if (options.apply) for (const item of objects) await rm(item.directory, { recursive: true });
    return { objects, protectedItems };
  } finally {
    unlock();
  }
}
