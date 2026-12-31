import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { binding, type DistrictSource } from '#@/src/indexed/store.ts';
import type { Rules } from '#@/src/kernel/types.ts';

// A matching directory name is only a hint. openIndex remains authoritative.
export async function indexDirectory(root: string, world: DistrictSource, rules: Rules) {
  const id = binding(world, rules);
  const destination = join(root, id);
  if (!existsSync(root) || existsSync(join(destination, 'blocks'))) return destination;
  // Preserve physics-key paths used by other checkouts and explicit --index.
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'blocks', 'index.json'), 'utf8'));
      if (manifest?.binding === id) return directory;
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      )
        continue;
      throw error;
    }
  }
  return destination;
}
