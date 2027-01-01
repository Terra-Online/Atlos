import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { defaultJobs, orderedWorkers } from './workers.ts';

export const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function checksum(file: string) {
  const digest = createHash('sha256');
  // Scene packs and installed client archives span gigabytes. Amortize
  // asynchronous reads while keeping each checksum stream bounded.
  for await (const chunk of createReadStream(file, { highWaterMark: 256 * 1024 }))
    digest.update(chunk);
  return digest.digest('hex');
}

export async function directory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw Error('Unsafe storage directory ' + path);
  return path;
}

function stable(value: unknown): unknown {
  if (
    (value == null && value !== undefined) ||
    ['string', 'boolean'].includes(typeof value) ||
    Number.isFinite(value)
  )
    return value;
  if (Array.isArray(value)) return Array.from(value, stable);
  if (
    value &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    if (!Object.getOwnPropertySymbols(value).length)
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, stable(v)]),
      );
  }
  throw Error('Unsupported build key input. Supply a stable projection.');
}

export interface Recipe {
  owner: string;
  name: string;
  version: number;
  inputs: Record<string, unknown>;
  edges: Record<string, unknown>;
}

export const keyOf = (recipe: Recipe) => hash(stable(recipe));
export const validKey = (s: string) => /^[a-f0-9]{64}$/.test(s);
export interface Output {
  name: string;
  size: number;
  sha256: string;
}
export interface Receipt {
  recipe: Recipe;
  files: Output[];
  provenance?: Record<string, unknown>;
}
export interface Artifact {
  key: string;
  content: string;
  directory: string;
  bytes: number;
  hit: boolean;
  receipt: Receipt;
}

// Installation manifests use bigint sizes. Only scheduling needs an estimate.
export async function checksumFiles<S extends number | bigint>(
  dir: string,
  inputs: readonly { name: string; size: S }[],
) {
  const files = inputs.map(({ name, size }) => ({ name, size, sha256: '' }));
  const bytes = files.reduce((n, file) => n + Number(file.size), 0);
  // For small receipts worker startup costs more than reading the payload.
  const jobs = Math.min(defaultJobs(4, 1), files.length, Math.ceil(bytes / (128 * 1024 ** 2)));
  if (jobs < 2) {
    for (const file of files) file.sha256 = await checksum(join(dir, file.name));
    return files;
  }
  // Start long reads first, but keep the manifest in its original order.
  const queue = files.toSorted((a, b) => Number(b.size) - Number(a.size));
  await orderedWorkers<string, string>(
    new URL('./checksum-worker.ts', import.meta.url),
    jobs,
    async (send) => {
      for (const file of queue) {
        await send(join(dir, file.name), async (digest) => {
          file.sha256 = digest;
        });
      }
    },
  );
  return files;
}

async function collect(dir: string, prefix = ''): Promise<Omit<Output, 'sha256'>[]> {
  const files: Omit<Output, 'sha256'>[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (!prefix && ['receipt.json', '.building'].includes(name)) continue;
    const path = join(dir, name);
    const s = await lstat(path);
    if (s.isDirectory()) files.push(...(await collect(path, prefix + name + '/')));
    else if (s.isFile()) files.push({ name: prefix + name, size: s.size });
    else throw Error('Expected regular output ' + path);
  }
  return files;
}

export function reference(
  directory: string,
  key: string,
  receipt: Receipt,
  hit: boolean,
): Artifact {
  return {
    directory,
    key,
    receipt,
    hit,
    content: hash(receipt.files),
    bytes: receipt.files.reduce((n, f) => n + f.size, 0),
  };
}
export async function readReceipt(path: string, key: string): Promise<Receipt> {
  const file = join(path, 'receipt.json');
  if (!validKey(key) || !(await lstat(path)).isDirectory() || !(await lstat(file)).isFile())
    throw Error('Unsafe artifact ' + path);
  const receipt: Receipt = JSON.parse(await readFile(file, 'utf8'));
  if (
    !receipt.recipe ||
    keyOf(receipt.recipe) !== key ||
    !Array.isArray(receipt.files) ||
    !receipt.files.length
  )
    throw Error('Invalid artifact receipt ' + key);
  for (const f of receipt.files) {
    if (
      typeof f.name !== 'string' ||
      f.name.split('/').some((n) => !n || n === '.' || n === '..' || n.includes('\\')) ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      !validKey(f.sha256)
    )
      throw Error('Invalid output ' + key);
  }
  return receipt;
}
export async function verifyFiles(path: string, files: Output[], deep: boolean) {
  const dirs = new Set<string>();
  for (const f of files) {
    let parent = path;
    for (const part of f.name.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (dirs.has(parent)) continue;
      if (!(await lstat(parent)).isDirectory()) throw Error('Unsafe artifact directory ' + parent);
      dirs.add(parent);
    }
    const file = join(path, f.name);
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.size !== f.size ||
      ((deep || stat.size <= 1024 * 1024) && (await checksum(file)) !== f.sha256)
    )
      throw Error('Damaged cache file ' + file);
  }
}
export async function lookup(root: string, key: string, deep = false) {
  if (!validKey(key)) throw Error('Invalid artifact key');
  const path = join(await directory(join(root, 'objects')), key);
  if (!existsSync(path)) return;
  const receipt = await readReceipt(path, key);
  await verifyFiles(path, receipt.files, deep);
  return reference(path, key, receipt, true);
}

export async function writeArtifact(
  root: string,
  recipe: Recipe,
  produce: (out: string, published: string) => Promise<void>,
  provenance?: () => Record<string, unknown>,
) {
  const key = keyOf(recipe);
  const base = await directory(join(root, 'objects'));
  const dir = await mkdtemp(join(base, '.partial-'));
  try {
    const marker = join(dir, '.building');
    await writeFile(marker, JSON.stringify({ owner: recipe.owner, key }), { flag: 'wx' });
    const target = join(base, key);
    await produce(dir, target);
    const files = await checksumFiles(dir, await collect(dir));
    if (!files.length) throw Error('No output from ' + recipe.name);
    if (keyOf(recipe) !== key) throw Error('Build inputs changed during production');
    const receipt = {
      recipe,
      files,
      provenance: {
        ...provenance?.(),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
    };
    await writeFile(join(dir, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx' });
    await rm(marker);
    await rename(dir, target);
    return reference(target, key, receipt, false);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
