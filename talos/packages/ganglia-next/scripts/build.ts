import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';

const target = resolve(process.env.CARGO_TARGET_DIR ?? 'target');
execFileSync('cargo', ['build', '--locked', '--release', '-p', 'ganglia-next-node'], {
  stdio: 'inherit',
});
const image =
  process.platform === 'win32'
    ? 'ganglia_next_node.dll'
    : 'libganglia_next_node.' + (process.platform === 'darwin' ? 'dylib' : 'so');
mkdirSync('.local', { recursive: true });
const tmp = '.local/next-' + process.pid + '.node';
copyFileSync(resolve(target, 'release', image), tmp);
renameSync(tmp, '.local/next.node');
