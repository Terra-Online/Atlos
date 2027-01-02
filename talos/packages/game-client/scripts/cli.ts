import { parseArgs } from 'node:util';

import { clients, describe, home, register } from '@atlos/game-client';
import { candidate, install } from '@atlos/game-client/install';
import { ensureGameNode } from '@atlos/game-client/runtime';
import { size } from '@atlos/game-client/storage';

const usage = `pnpm world:client list|status
pnpm world:client add VERSION --config FILE
pnpm world:client versions --links LAUNCHER_RESPONSE
pnpm world:client install VERSION --config FILE --links LAUNCHER_RESPONSE --sha256 DIGEST --file-list FILE

Use --json for machine output.`;

async function main() {
  const {
    positionals: [command = 'list', version, ...extra],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      links: { type: 'string' },
      sha256: { type: 'string' },
      'file-list': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(usage);
  const { config, links, sha256, 'file-list': files, json } = values;
  const show = (data: unknown, text: string) =>
    console.log(json ? JSON.stringify(data, null, 2) : text);
  const line = (c: ReturnType<typeof describe>) => [c.platform, c.version, c.identity].join('   ');
  if (extra.length) throw Error(usage);
  if (command === 'list' || command === 'status') {
    if (version || config || links || sha256 || files) throw Error(usage);
    const all = (await clients(home())).map(describe);
    return show(
      all,
      all.map(line).join('\n') || 'No clients registered. Run pnpm world:client --help.',
    );
  }
  if (command === 'versions') {
    if (!links || version || config || sha256 || files) throw Error(usage);
    const c = await candidate(links);
    return show(
      c,
      `PC ${c.version}   ${c.parts} parts   ${size(c.archiveBytes)}\nManifest SHA-256   ${c.sha256}`,
    );
  }
  if (!version || !config) throw Error(usage);
  if (command === 'add' && !links && !sha256 && !files) {
    ensureGameNode(true);
    const added = await register(home(), version, config);
    return show(added, line(added));
  }
  if (command === 'install' && links && sha256 && files) {
    ensureGameNode(true);
    const added = await install(
      home(),
      version,
      config,
      links,
      sha256,
      files,
      json ? undefined : (count, bytes) => console.error(`${count} files   ${size(bytes)} added`),
    );
    return show(added, line(added));
  }
  throw Error(usage);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(process.argv.includes('--json') ? JSON.stringify({ error: message }) : message);
  process.exitCode = 1;
}
