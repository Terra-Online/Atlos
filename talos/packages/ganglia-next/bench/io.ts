import { createHash } from 'node:crypto';
import { readFile, rename, readdir, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export function digest(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex');
}

export async function sourceHash(...paths: string[]) {
  const hash = createHash('sha256');
  for (const name of paths) {
    const path = join(root, name);
    const files = (await stat(path)).isDirectory()
      ? (await readdir(path, { recursive: true })).filter((f) => /\.(ts|rs)$/.test(f)).sort()
      : [''];
    for (const f of files)
      hash.update(name + '/' + f + '\0').update(await readFile(f ? join(path, f) : path));
  }
  return hash.digest('hex');
}
export async function bytes(directory: string) {
  let sum = 0;
  for (const path of await readdir(directory, { recursive: true })) {
    const f = await stat(join(directory, path));
    if (f.isFile()) sum += f.size;
  }
  return sum;
}
export async function save(path: string, data: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + process.pid + '.tmp';
  await writeFile(tmp, JSON.stringify(data) + '\n');
  await rename(tmp, path);
}
export async function read<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8'));
}
