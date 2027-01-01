import { MissingBlock } from '@opendfieldmap/ganglia-data/loader';

import { usage, message, type Command, type Event } from '#@/bench/ipc.ts';
import { nativeLibrary } from '#@/src/kernel/binary.ts';
import type { Solver, Adapter } from '#@/src/solver.ts';

// This process receives one current query at a time. It has no access through
// the protocol to the harness's corpus, scoring decisions or frozen plans.
let solver: Solver | undefined;
let current: { id: number; controller: AbortController } | undefined;
const send = (event: Event) => {
  if (process.connected) process.send!(event);
};
process.on('disconnect', () => process.exit(0));
process.on('message', (cmd: Command) => {
  handle(cmd).catch((error) => send({ type: 'error', reason: message(error), usage: usage() }));
});
async function handle(cmd: Command) {
  if (cmd.type === 'cancel') {
    if (current?.id === cmd.id) current.controller.abort();
    return;
  }
  if (cmd.type === 'close') {
    await solver?.close();
    process.disconnect!();
    return;
  }
  if (cmd.type !== 'query') {
    // A cold restart can follow an in-place rebuild of the native image.
    // Load it once in this process and verify before accepting any query.
    if (cmd.native && cmd.native !== nativeLibrary().sha256)
      throw new Error('Native solver implementation changed since registration');
    const adapter: Adapter = (await import(cmd.module)).default;
    if (cmd.type === 'build') await adapter.build?.(cmd.config);
    else solver = await adapter.load(cmd.config);
    send({ type: 'ready', usage: usage() });
    return;
  }
  if (!solver || current) throw new Error('Invalid solver lifecycle');
  const id = cmd.id,
    controller = new AbortController();
  current = { id, controller };
  const left = Number(cmd.until - process.hrtime.bigint()) / 1e6;
  const deadline = performance.now() + left;
  const stop = setTimeout(() => controller.abort(), Math.max(1, Math.ceil(left)));
  try {
    if (left <= 0) controller.abort();
    const outcome = await solver.solve({
      ...cmd.request,
      deadline,
      signal: controller.signal,
      publish(plan) {
        if (current?.id === id) send({ type: 'plan', id, plan });
      },
      partial(reason) {
        if (current?.id === id) send({ type: 'partial', id, reason });
      },
    });
    send({ type: 'done', id, outcome: outcome ?? undefined, usage: usage() });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError' && controller.signal.aborted)
      send({ type: 'done', id, outcome: { reason: 'cancelled' }, usage: usage() });
    else if (e instanceof MissingBlock)
      send({
        type: 'done',
        id,
        outcome: { failure: 'input-unavailable', reason: e.message },
        usage: usage(),
      });
    else throw e;
  } finally {
    clearTimeout(stop);
    current = undefined;
  }
}
