import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { directory, hash as fingerprint, lease } from '3d-data-builder';
import { withContext } from '3d-data-builder/install/context';
import { pc164 } from '3d-data-builder/install/layout';
import { z } from 'zod';

import { checksumFiles } from '../storage.ts';

export const home = () =>
  resolve(process.env.GANGLIA_HOME || join(import.meta.dirname, '../../../../../.local/ganglia'));
const source = z.object({ buildGuid: z.string().min(1), contentHash: z.string().min(1) });
const client = z.object({
  version: z.string().min(1),
  platform: z.literal('PC'),
  config: z.string(),
  source,
  identity: z.string(),
  stamp: z.string(),
  modelBytes: z.union([z.literal(96), z.literal(104)]).optional(),
});
export type Client = z.infer<typeof client>;
function matches164(c: Pick<Client, 'source'>) {
  return c.source.buildGuid === pc164.buildGuid && c.source.contentHash === pc164.contentHash;
}

export async function gameData(file: string) {
  const raw = await readFile(file, 'utf8');
  try {
    return z.object({ gameData: z.string().refine(isAbsolute) }).parse(JSON.parse(raw)).gameData;
  } catch {
    throw Error(
      'Invalid private configuration. Supply a JSON file with an absolute gameData path.',
    );
  }
}
async function inputs(file: string, deep: boolean) {
  const gameRoot = await gameData(file);
  const files = ['../GameAssembly.dll', 'il2cpp_data/Metadata/global-metadata.dat'];
  for (const layer of ['StreamingAssets/VFS', 'Persistent/VFS']) {
    const path = join(gameRoot, layer);
    if (layer.startsWith('Persistent') && !existsSync(path)) continue;
    for (const f of (await readdir(path, { recursive: true })).sort())
      if (/\.(blc|chk)$/i.test(f)) files.push(join(layer, f));
  }
  if (!files.some((f) => f.endsWith('.blc')))
    throw Error('Missing VFS catalogs. Check the PC installation before registration.');
  const stamps = [];
  const selected = [];
  for (const name of files) {
    const path = join(gameRoot, name);
    const s = await lstat(path, { bigint: true });
    if (!s.isFile() || !s.size) throw Error('Missing client input ' + name);
    stamps.push([
      name,
      String(s.dev),
      String(s.ino),
      String(s.mtimeNs),
      String(s.ctimeNs),
      String(s.size),
    ]);
    if (deep) selected.push({ name, size: s.size });
  }
  const digests = await checksumFiles(gameRoot, selected);
  const content = digests.map(({ name, size, sha256 }) => [name, String(size), sha256]);
  return { stamp: fingerprint(stamps), digest: fingerprint(content) };
}

export async function register(root: string, version: string, file: string) {
  const config = resolve(file);
  const initial = await inputs(config, false);
  const { build, modelBytes } = await withContext(config, async (ctx) => {
    const m = await ctx.world.manifest();
    const build = source.parse({ buildGuid: m.guid, contentHash: m.contentHash });
    // A build without a declared layout can still serve textures and raw manifests.
    const modelBytes =
      ctx.config.dynamicModel === undefined ? undefined : await ctx.world.modelStride();
    return { build, modelBytes };
  });
  const info = await inputs(config, true);
  if (initial.stamp !== info.stamp)
    throw Error(
      'Client changed during registration. Run pnpm --filter 3d-data-builder ganglia:client add again.',
    );
  const identity = fingerprint(['PC', build, info.digest]);
  const value = client.parse({
    version,
    platform: 'PC',
    source: build,
    identity,
    config,
    stamp: info.stamp,
    modelBytes,
  });
  if (matches164(value) && version !== '1.6.4') throw Error('The selected client is PC 1.6.4');
  await unchanged(value);
  const unlock = await lease(root, 'write');
  try {
    const dir = await directory(join(root, 'clients'));
    const tmp = join(dir, randomUUID());
    await writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(tmp, join(dir, identity + '.json'));
  } finally {
    unlock();
  }
  return describe(value);
}

export async function unchanged(value: Client) {
  if ((await inputs(value.config, false)).stamp !== value.stamp)
    throw Error(
      'PC installation changed. Register this build again with pnpm --filter 3d-data-builder ganglia:client add ' +
        value.version +
        ' --config <file>',
    );
}

export function describe({
  version,
  platform,
  source,
  identity,
}: Pick<Client, 'source' | 'version' | 'platform' | 'identity'>) {
  return { version, platform, source, identity };
}
export async function clients(root: string) {
  const dir = await directory(join(await directory(root), 'clients'));
  const list = [];
  for (const name of await readdir(dir)) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = join(dir, name);
    if (!(await lstat(file)).isFile()) throw Error('Unsafe client registration');
    const c = client.parse(JSON.parse(await readFile(file, 'utf8')));
    if (c.identity + '.json' !== name) throw Error('Invalid client registration');
    list.push(c);
  }
  return list;
}
export async function registered(root: string, game: string) {
  const all = await clients(root);
  const exact = all.find((c) => c.identity === game);
  const matches = exact ? [exact] : all.filter((c) => c.version === game);
  if (!matches.length)
    throw Error(
      'Unknown game. Run pnpm --filter 3d-data-builder ganglia:client add ' +
        game +
        ' --config <file>',
    );
  if (matches.length > 1)
    throw Error('Ambiguous game. Choose --game ' + matches.map((c) => c.identity).join(' or '));
  return matches[0];
}
