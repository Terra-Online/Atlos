import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { gameNode } from '3d-data-builder/client/runtime';

import type { Environment } from '#@/bench/experiment.ts';
import { root } from '#@/bench/io.ts';
import { ms } from '#@/scripts/terminal.ts';

// The benchmark protocol fingerprints the entire bench/ directory. Consume the
// existing JSON and JSONL commands so display choices don't change that identity.
export async function harness(
  command: 'cli' | 'study',
  args: string[],
  onLine: (line: string) => void,
) {
  const managed = args.some((arg) => arg === '--game' || arg.startsWith('--game='));
  const proc = spawn(
    managed && !args.includes('--help') && !args.includes('-h') ? gameNode() : process.execPath,
    ['--max-old-space-size=6144', join(root, 'bench', command + '.ts'), ...args],
    { stdio: ['inherit', 'pipe', 'pipe'] },
  );
  const closed = once(proc, 'close');
  const prefix = 'Scene preparation ';
  const diagnostics = createInterface({ input: proc.stderr });
  diagnostics.on('line', (line) => {
    if (!line.startsWith(prefix)) return console.error(line);
    const report: NonNullable<Environment['preparation']> = JSON.parse(line.slice(prefix.length));
    const stages = report.stages.map((s) => s.kind + ' ' + (s.hit ? 'hit' : 'built'));
    console.error(
      `Prepared ${report.game} / ${report.scene} / ${report.progression}   ${stages.join(', ')}   ${ms(report.elapsedMs)}`,
    );
  });
  const stdout = createInterface({ input: proc.stdout });
  const interrupt = () => proc.kill('SIGINT');
  const stop = () => proc.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', stop);
  try {
    for await (const line of stdout) onLine(line);
    await closed;
    process.exitCode = proc.signalCode
      ? 128 + constants.signals[proc.signalCode]
      : (proc.exitCode ?? 1);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', stop);
    if (proc.exitCode === null && proc.signalCode === null) stop();
  }
}
