import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Node's exact version participates in the scene key. Pick the runtime before
// planning a build, so the extractor, reader and solver see the same snapshot.
export function gameNode() {
  if (Number(process.versions.node.split('.')[0]) >= 26) return process.execPath;

  const root = resolve(import.meta.dirname, '../../../../.local/toolchain');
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
  throw new Error(
    `Game data requires Node 26 (current ${process.version}). Switch to Node 26 and retry. Use the same patch version to reuse cached scenes.`,
  );
}

export function ensureGameNode() {
  const node = gameNode();
  if (node === process.execPath) return;
  const child = spawnSync(node, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}
