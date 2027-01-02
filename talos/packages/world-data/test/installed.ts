import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { pc164 } from '@atlos/endfield-install/layout';
import { registered, type Client } from '@atlos/game-client';

/** Offline registration only. Opening a cached release must never need the client files. */
export async function installed(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'world-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry: Client = {
    identity: 'a'.repeat(64),
    version: '1.6.4',
    platform: 'PC',
    source: pc164,
    stamp: 'offline',
    config: join(root, 'missing'),
  };
  await mkdir(join(root, 'clients'));
  await writeFile(join(root, 'clients', entry.identity + '.json'), JSON.stringify(entry));
  const client = await registered(root, entry.version);
  return { root, game: client.version, client: client.identity };
}
