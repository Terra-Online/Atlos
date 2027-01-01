import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A fixture in the original on-disk format, independent of the new writer.
export async function build(
  root: string,
  stage: { kind: string; inputs: Record<string, unknown>; budget: number },
  produce: (dir: string) => Promise<void>,
) {
  const { kind, inputs } = stage;
  const key = createHash('sha256').update(JSON.stringify({ kind, inputs })).digest('hex');
  const directory = join(root, 'objects', key);
  await mkdir(directory, { recursive: true });
  await produce(directory);
  const files = [];
  for (const name of (await readdir(directory)).sort()) {
    const data = await readFile(join(directory, name));
    files.push({
      name,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    });
  }
  await writeFile(join(directory, 'receipt.json'), JSON.stringify({ kind, inputs, files }));
  return { directory, key };
}
