import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Prefer a runtime capable of a first extraction. A compatible reader can
// still work offline when the checkout has no bundled Node.
export function gameNode(requireExtractor = false) {
  if (Number(process.versions.node.split('.')[0]) >= 26) return process.execPath;

  const root = resolve(import.meta.dirname, '../../../../../.local/toolchain');
  const target = new RegExp(`^node-v26\\.\\d+\\.\\d+-${process.platform}-${process.arch}$`);
  const matches = existsSync(root) ? readdirSync(root).filter((name) => target.test(name)) : [];
  if (matches.length === 1) {
    const node = join(root, matches[0], process.platform === 'win32' ? 'node.exe' : 'bin/node');
    const version = spawnSync(node, ['--version'], { encoding: 'utf8' }).stdout?.trim();
    if (version?.startsWith('v26.')) {
      console.error(
        `Using workspace Node ${version} for game data (shell has ${process.version}).`,
      );
      return node;
    }
  }
  if (!requireExtractor) return process.execPath;
  throw new Error(
    `Game extraction requires Node 26 (current ${process.version}). Switch to Node 26 and retry.`,
  );
}

export function ensureGameNode(requireExtractor = false) {
  const node = gameNode(requireExtractor);
  if (node === process.execPath) return;
  const child = spawnSync(node, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}
