import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { binding, openIndex, type DistrictSource } from '#@/src/indexed/store.ts';
import type { Rules } from '#@/src/kernel/types.ts';

// A matching directory name is only a hint. openIndex remains authoritative.
export async function indexDirectory(root: string, world: DistrictSource, rules: Rules) {
  const id = binding(world, rules);
  const destination = join(root, id);
  if (!existsSync(root)) return destination;
  // Preserve physics-key paths used by other checkouts and explicit --index.
  const entries = await readdir(root, { withFileTypes: true });
  const candidates = entries
    .filter((e) => e.isDirectory() && /^[0-9a-f]{64}$/.test(e.name))
    .map((e) => e.name)
    .sort();
  const matches: string[] = [];
  for (const key of [id, ...candidates.filter((k) => k !== id)]) {
    const directory = join(root, key);
    if (!existsSync(join(directory, 'blocks'))) continue;
    try {
      await openIndex(directory, world, rules);
      if (key === id) return directory;
      matches.push(directory);
    } catch {
      // An incomplete or incompatible candidate cannot disqualify a sibling.
      // The adapter still validates the actual directory on load.
      continue;
    }
  }
  if (matches.length > 1)
    throw Error('Ambiguous compatible indexes. Choose --index ' + matches.join(' or '));
  return matches[0] ?? destination;
}
