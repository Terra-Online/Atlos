import { parseArgs } from 'node:util';

import { formatStatus, status } from '#@/scripts/status.ts';
import { available, clean, directory } from '#@/src/cache.ts';
import { home, register } from '#@/src/client.ts';
import { candidate, install } from '#@/src/install.ts';
import { prepare, preview } from '#@/src/prepare.ts';

const {
  positionals: [cmd, op, version],
  values: v,
} = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string' },
    links: { type: 'string' },
    sha256: { type: 'string' },
    'file-list': { type: 'string' },
    game: { type: 'string' },
    key: { type: 'string' },
    scene: { type: 'string' },
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    pin: { type: 'boolean' },
    deep: { type: 'boolean' },
    json: { type: 'boolean' },
  },
});
const root = home();
async function main() {
  if (cmd === 'prepare-world' && v.game && v.scene) {
    const request = { game: v.game, scene: v.scene, pin: v.pin, deep: v.deep };
    if (v['dry-run']) return preview(request);
    const result = await prepare(request);
    try {
      return result.report;
    } finally {
      result.release();
    }
  }
  if (cmd === 'client' && op === 'versions' && v.links) return candidate(v.links);
  if (
    cmd === 'client' &&
    op === 'install' &&
    version &&
    v.config &&
    v.links &&
    v.sha256 &&
    v['file-list'] &&
    !v['dry-run']
  )
    return install(root, version, v.config, v.links, v.sha256, v['file-list']);
  if (cmd === 'client' && op === 'add' && version && v.config)
    return register(root, version, v.config);
  if (cmd === 'status' || (cmd === 'client' && !op)) {
    const report = await status(root);
    return cmd === 'status' && !v.json ? formatStatus(report) : report;
  }
  if (
    cmd === 'clean' &&
    !op &&
    !(v.apply && v['dry-run']) &&
    Object.keys(v).every((k) => ['key', 'apply', 'dry-run'].includes(k))
  ) {
    const before = await available(await directory(root));
    const { objects, protectedItems } = await clean(root, !!v.apply, v.key);
    return {
      root,
      applied: !!v.apply,
      objects,
      protectedItems,
      estimatedBytes: objects.reduce((sum, i) => sum + i.bytes, 0),
      freeChange: (await available(root)) - before,
    };
  }
  throw Error(
    `pnpm client add VERSION --config FILE
pnpm client versions --links LAUNCHER_RESPONSE
pnpm client install VERSION --config FILE --links LAUNCHER_RESPONSE --sha256 DIGEST --file-list FILE
pnpm prepare-world --game BUILD --scene MAP [--dry-run | --deep] [--pin]
pnpm status [--json]
pnpm clean [--dry-run | --apply] [--key KEY]`,
  );
}
try {
  const result = await main();
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Game data operation failed');
  process.exitCode = 1;
}
