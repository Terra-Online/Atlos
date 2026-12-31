import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { z } from 'zod';

import { directory, checksum, fingerprint, lease } from '#@/src/cache.ts';
import { extractor, gameModule, pkg, toolRecipe } from '#@/src/tool.ts';

export const home = () => resolve(process.env.GANGLIA_HOME || join(pkg, '../../../.local/ganglia'));
const source = z.object({ buildGuid: z.string().min(1), contentHash: z.string().min(1) });
const client = z.object({
  version: z.string().min(1),
  platform: z.literal('PC'),
  config: z.string(),
  source,
  identity: z.string(),
  stamp: z.string(),
});
export type Client = z.infer<typeof client>;
export const pc164 = {
  buildGuid: '2954fa80-23c1-1579-2b22-4ecfd6d70418',
  contentHash: '23821a7611be5c0478dc4695d96fd74a',
};
export function supported(c: Pick<Client, 'source'>) {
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
  const stamps = [],
    content = [];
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
    if (deep) content.push([name, String(s.size), await checksum(path)]);
  }
  return { stamp: fingerprint(stamps), digest: fingerprint(content) };
}

export async function register(root: string, version: string, file: string) {
  const config = resolve(file);
  const initial = await inputs(config, false);
  const recipe = await toolRecipe();
  const tool = await extractor(recipe);
  const {
    withContext,
  }: {
    withContext: (
      file: string,
      fn: (ctx: {
        world: { manifest(): Promise<{ guid: string; contentHash: string }> };
      }) => Promise<void>,
    ) => Promise<void>;
  } = await import(gameModule(tool, '../../../../packages/install/src/context'));
  let build: Client['source'] | undefined;
  await withContext(config, async (ctx) => {
    const m = await ctx.world.manifest();
    build = source.parse({ buildGuid: m.guid, contentHash: m.contentHash });
  });
  const info = await inputs(config, true);
  if (initial.stamp !== info.stamp)
    throw Error('Client changed during registration. Run pnpm client add again.');
  const identity = fingerprint(['PC', build, info.digest]);
  const value = client.parse({
    version,
    platform: 'PC',
    source: build,
    identity,
    config,
    stamp: info.stamp,
  });
  if (supported(value) && version !== '1.6.4') throw Error('The selected client is PC 1.6.4');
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
      'PC installation changed. Register this build again with pnpm client add ' +
        value.version +
        ' --config <file>',
    );
}

export function describe({ version, platform, source, identity }: Client) {
  return { version, platform, source, identity, supported: supported({ source }) };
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
    throw Error('Unknown game. Run pnpm client add ' + game + ' --config <file>');
  if (matches.length > 1)
    throw Error('Ambiguous game. Choose --game ' + matches.map((c) => c.identity).join(' or '));
  return matches[0];
}

export async function select(root: string, game: string) {
  const c = await registered(root, game);
  if (!supported(c))
    throw Error('Unverified PC build ' + c.source.buildGuid + '. No compatible extraction recipe.');
  await unchanged(c);
  return c;
}
