import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../apps/layers/', import.meta.url));
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

if (!existsSync(new URL('../apps/layers/public/regions/index.json', import.meta.url))) {
    const result = spawnSync(pnpm, ['run', 'data'], { cwd, stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
}

const result = spawnSync(pnpm, ['run', 'dev'], { cwd, stdio: 'inherit' });
process.exitCode = result.status ?? 1;
