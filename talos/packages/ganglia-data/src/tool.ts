import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
  realpath,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const pkg = resolve(import.meta.dirname, '..');
const script = pathToFileURL(resolve(pkg, '../../scripts/noclip.mjs')).href;
const tools: {
  recipe(
    extra: string[],
  ): Promise<{ identity: string; manifest: { commit: string }; unpack(dir: string): void }>;
  sourceDigest(dir: string): Promise<string>;
} = await import(script);

// Only the offline extractor uses the PC 1.6.4 row layout. Never change the
// workspace's renderer checkout or its pnpm links to switch game versions.
export const toolRecipe = () => tools.recipe(['ganglia-data-1.6.4.patch']);
export async function extractor(recipe: Awaited<ReturnType<typeof toolRecipe>>) {
  const home = join(pkg, '.local');
  const dir = join(home, recipe.identity);
  const links: Record<string, string> = {
    '@endfield/cli': 'packages/cli',
    '@endfield/formats': 'packages/formats',
    '@endfield/install': 'packages/install',
    '@endfield/noclip-format': 'apps/noclip/format',
    '@opendfieldmap/ganglia-data': pkg,
  };
  if (!existsSync(dir)) {
    await mkdir(home, { recursive: true });
    const stage = await mkdtemp(join(home, '.prepare-'));
    try {
      recipe.unpack(stage);
      for (const [name, target] of Object.entries(links)) {
        const file = join(stage, 'node_modules', name);
        await mkdir(resolve(file, '..'), { recursive: true });
        await symlink(resolve(dir, target), file, 'dir');
      }
      await writeFile(
        join(stage, '.generated.json'),
        JSON.stringify({ sourceDigest: await tools.sourceDigest(stage) }),
      );
      try {
        await rename(stage, dir);
      } catch (error) {
        if (!existsSync(dir)) throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  const receipt = JSON.parse(await readFile(join(dir, '.generated.json'), 'utf8'));
  if (receipt.sourceDigest !== (await tools.sourceDigest(dir)))
    throw new Error('Changed extractor at ' + dir + '; remove it and prepare again');
  for (const [name, target] of Object.entries(links)) {
    if (
      (await realpath(join(dir, 'node_modules', name))) !== (await realpath(resolve(dir, target)))
    )
      throw new Error('Unexpected extractor dependency: ' + name);
  }
  return join(dir, 'apps/noclip/packer/src');
}

export function gameModule(root: string, file: string) {
  return pathToFileURL(resolve(root, file + '.ts')).href;
}
export async function run(root: string, config: string, name: string, args: string[]) {
  const cli: { run(args: string[]): Promise<void> } = await import(
    gameModule(root, 'commands/' + name)
  );
  await cli.run([...args, '--config', config]);
}
