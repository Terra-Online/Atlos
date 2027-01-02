import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'game-client-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = async (args: string[], world = root) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, '../scripts/cli.ts'), ...args, '--json'],
      { env: { ...process.env, WORLD_DATA_HOME: world, GANGLIA_HOME: join(root, 'fallback') } },
    );
    return JSON.parse(stdout);
  };
  return { root, cli };
}

test('list and status share offline registrations without exposing config paths', async (t) => {
  const { root, cli } = await fixture(t);
  const client = {
    version: 'dev',
    platform: 'PC',
    identity: 'a'.repeat(64),
    source: { buildGuid: 'pc', contentHash: 'build' },
  };
  await mkdir(join(root, 'fallback/clients'), { recursive: true });
  await writeFile(
    join(root, 'fallback/clients', client.identity + '.json'),
    JSON.stringify({ ...client, config: join(root, 'private'), stamp: 'offline' }),
  );
  assert.deepEqual(await cli(['list']), []);
  assert.deepEqual(await cli(['list'], ''), [client]);
  assert.deepEqual(await cli(['status'], ''), [client]);
});

test('add requires a PC config and install checks the selected manifest before any transfer', async (t) => {
  const { root, cli } = await fixture(t);
  const config = join(root, 'client.json');
  await writeFile(config, '{}');
  await assert.rejects(cli(['add', 'dev', '--config', config]), /absolute gameData/);
  const links = join(root, 'links.json');
  const packs = [{ url: 'https://example.invalid/part?token=private', package_size: '123' }];
  const manifest = JSON.stringify({
    proxy_rsps: [{ get_latest_game_rsp: { version: '1.6.4', pkg: { packs } } }],
  });
  await writeFile(links, manifest);
  assert.deepEqual(await cli(['versions', '--links', links]), {
    version: '1.6.4',
    parts: 1,
    archiveBytes: 123,
    sha256: hash('sha256', manifest),
  });
  const args = ['install', '1.6.4', '--config', config, '--links', links, '--file-list', 'files'];
  await assert.rejects(cli(args), /--sha256/);
  await assert.rejects(cli([...args, '--sha256', '0'.repeat(64)]), /launcher response changed/);
  assert.deepEqual(await cli(['status']), []);
});
