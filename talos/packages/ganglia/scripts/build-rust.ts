import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, realpathSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const checkout = createHash('sha256').update(root).digest('hex').slice(0, 16);
const target =
  process.env.CARGO_TARGET_DIR ??
  resolve(root, '../../../.local/cache/rust-targets', checkout, 'ganglia-v2');
execFileSync(
  'cargo',
  [
    'build',
    '--release',
    '--locked',
    '--features',
    'napi',
    '--manifest-path',
    'crates/ganglia-v2/Cargo.toml',
  ],
  { cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: target } },
);
const library =
  process.platform === 'darwin'
    ? 'libganglia_v2.dylib'
    : process.platform === 'win32'
      ? 'ganglia_v2.dll'
      : 'libganglia_v2.so';
const destination =
  process.env.GANGLIA_V2_RUST_LIBRARY ??
  resolve(root, '../../../.local/cache/ganglia-v2/ganglia-v2.node');
mkdirSync(dirname(destination), { recursive: true });
// Keep the inode of an artifact already loaded by another Node process intact.
const staged = `${destination}.${process.pid}.tmp`;
copyFileSync(resolve(target, 'release', library), staged);
renameSync(staged, destination);
console.log(destination);
