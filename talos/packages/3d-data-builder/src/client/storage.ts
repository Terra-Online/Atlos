import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { directory } from '3d-data-builder';
import { z } from 'zod';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const GiB = 1024 ** 3;
export async function available(root: string) {
  const { bavail, bsize } = await statfs(root);
  return bavail * bsize;
}
export function reserve() {
  const n = Number(process.env.GANGLIA_RESERVE_GIB ?? 32);
  if (!Number.isFinite(n) || n < 0) throw Error('Invalid GANGLIA_RESERVE_GIB');
  return Math.ceil(n * GiB);
}
export async function treeBytes(dir: string) {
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

export async function download(dir: string, entry: string) {
  const marker = join(dir, '.managed');
  if (!(await lstat(marker)).isFile() || (await readFile(marker, 'utf8')) !== entry) return;
  const names = await readdir(dir, { withFileTypes: true });
  if (
    names.some((f) => !f.isFile() || !/^(?:\.managed|index-\d+-\d+\.zip|\d+-\d+-\d+)$/.test(f.name))
  )
    return;
  return { key: entry, directory: dir, kind: 'download', bytes: await treeBytes(dir) };
}

export function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${Number(bytes.toFixed(2))} ${units[unit]}`;
}
