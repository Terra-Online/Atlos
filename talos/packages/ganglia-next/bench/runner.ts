import { fork } from 'node:child_process';
import { once } from 'node:events';

import type { Command, Event, Usage } from '#@/bench/ipc.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import type { Plan } from '#@/src/kernel/index.ts';
import type { Outcome, Preparation } from '#@/src/solver.ts';

export type Delivery = { ms: number; plan: Plan };
export type Trial = {
  status: 'published' | 'empty' | 'timeout' | 'error' | 'input-unavailable';
  deliveries: Delivery[];
  partial?: string;
  reason?: string;
  diagnostics?: Outcome['diagnostics'];
  elapsedMs: number;
  tailMs: number;
  usage?: Usage;
  forced?: boolean;
};
export type Session = Awaited<ReturnType<typeof start>>;
export type Participant = { module: string; config: Preparation };
const elapsed = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;

export async function start(
  participant: Participant,
  mode: 'load' | 'build' = 'load',
  timeoutMs = 120000,
  graceMs = 500,
) {
  const launched = process.hrtime.bigint();
  const proc = fork(new URL('./worker.ts', import.meta.url), [], {
    execArgv: ['--max-old-space-size=5120'],
    serialization: 'advanced',
    // The solver receives only explicit preparation inputs, not experiment paths.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  let sequence = 0,
    closed = false;
  const exit = once(proc, 'exit').catch(() => []);
  let receive: ((event: Event) => void) | undefined;
  function error(reason: string) {
    receive?.({ type: 'error', reason, usage: { rss: 0, peak: 0, cpuMs: 0 } });
  }
  proc.on('error', (e) => error(e.message));
  proc.on('message', (e: Event) => receive?.(e));
  proc.on('exit', (code, signal) => {
    closed = true;
    error('Worker exited ' + (signal ?? code));
  });
  const send = (cmd: Command) => {
    if (proc.connected)
      proc.send(cmd, (e) => {
        if (e) error(e.message);
      });
    else error('Disconnected worker');
  };
  function kill() {
    if (!closed) proc.kill('SIGKILL');
    closed = true;
  }
  const ready = await new Promise<Usage>((resolve, reject) => {
    const timer = setTimeout(() => {
      kill();
      reject(new Error('Preparation timeout'));
    }, timeoutMs);
    receive = (event) => {
      clearTimeout(timer);
      receive = undefined;
      if (event.type === 'ready') resolve(event.usage);
      else {
        kill();
        reject(new Error(event.type === 'error' ? event.reason : 'Expected ready'));
      }
    };
    send({ type: mode, ...participant });
  }).catch(async (e) => {
    await exit;
    throw e;
  });
  const startup = { ms: elapsed(launched), ...ready };
  function query(task: Task, budgetMs: number): Promise<Trial> {
    if (closed || receive || mode !== 'load') throw new Error('Solver unavailable or busy');
    if (!(Number.isSafeInteger(budgetMs) && budgetMs > 0 && budgetMs < 2 ** 31 - graceMs))
      throw new Error('Invalid time budget');
    const id = ++sequence;
    return new Promise((resolve) => {
      const deliveries: Delivery[] = [];
      let partial: string | undefined;
      const request = { query: task.query, conditions: task.conditions ?? {}, budgetMs };
      const began = process.hrtime.bigint();
      const until = began + BigInt(budgetMs) * 1000000n;
      function cancel() {
        const left = budgetMs - elapsed(began);
        if (left > 0) timer = setTimeout(cancel, Math.ceil(left));
        else send({ type: 'cancel', id });
      }
      let timer = setTimeout(cancel, budgetMs);
      const limit = setTimeout(() => {
        kill();
        finish(
          { status: 'timeout', forced: true, reason: 'cancellation grace exceeded' },
          elapsed(began),
        );
      }, budgetMs + graceMs);
      function finish(
        result: Omit<Trial, 'elapsedMs' | 'tailMs' | 'deliveries' | 'partial'>,
        ms: number,
      ) {
        clearTimeout(timer);
        clearTimeout(limit);
        receive = undefined;
        const trial = {
          ...result,
          deliveries,
          partial,
          elapsedMs: ms,
          tailMs: Math.max(0, ms - budgetMs),
        };
        if (closed) void exit.then(() => resolve(trial));
        else resolve(trial);
      }
      receive = (event) => {
        const ms = elapsed(began);
        if ('id' in event && id !== event.id) return;
        if (event.type === 'plan') deliveries.push({ ms, plan: event.plan });
        if (event.type === 'partial' && ms <= budgetMs) partial = event.reason;
        if (event.type === 'error') {
          kill();
          finish({ status: 'error', reason: event.reason, usage: event.usage }, ms);
        }
        if (event.type === 'done')
          finish(
            {
              status:
                ms > budgetMs
                  ? 'timeout'
                  : deliveries.length
                    ? 'published'
                    : event.outcome?.reason?.startsWith('input-unavailable:')
                      ? 'input-unavailable'
                      : 'empty',
              reason: event.outcome?.reason,
              diagnostics: event.outcome?.diagnostics,
              usage: event.usage,
            },
            ms,
          );
      };
      send({ type: 'query', id, until, request });
    });
  }
  async function close() {
    if (!closed) send({ type: 'close' });
    const timeout = setTimeout(kill, Math.max(graceMs, 2000));
    await exit;
    clearTimeout(timeout);
  }
  return {
    startup,
    query,
    close,
    get closed() {
      return closed;
    },
  };
}
