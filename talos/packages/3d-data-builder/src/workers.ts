import { availableParallelism, totalmem } from 'node:os';
import { parentPort, Worker } from 'node:worker_threads';

// Leave one core and enough memory for the scene reader, the writer and the OS.
export function defaultJobs(limit: number, gibPerWorker: number) {
  return Math.max(
    1,
    Math.min(
      limit,
      availableParallelism() - 1,
      Math.floor((totalmem() / 2 ** 30 - 5) / gibPerWorker),
    ),
  );
}

type Send<I, O> = (input: I, emit: (output: O) => Promise<void>) => Promise<void>;

// The producer can read the next window while jobs run. Bound queued input and
// out-of-order results together, even behind a single unusually slow job.
export async function orderedWorkers<I, O>(
  url: URL,
  size: number,
  produce: (send: Send<I, O>, drain: () => Promise<void>) => Promise<void>,
  workerData?: unknown,
) {
  if (!Number.isInteger(size) || size < 1) throw Error('Invalid build worker count');
  type Job = { input: I; complete: (output: O | Error) => void };
  const workers: Worker[] = [];
  const exits: Promise<void>[] = [];
  let closing = false;
  const idle: Array<() => void> = [];
  const queue: Job[] = [];
  const results: { ready: Promise<O | Error>; emit: (output: O) => Promise<void> }[] = [];
  let failure: Error | undefined;
  function start() {
    // These are standalone file entry points. Inheriting stdin's --input-type
    // prevents Node from importing the worker at all.
    const worker = new Worker(url, { workerData, execArgv: [] });
    workers.push(worker);
    let active: Job | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      active?.complete(failure);
      for (const job of queue.splice(0)) job.complete(failure);
    };
    worker.on('error', stop);
    exits.push(
      new Promise<void>((resolve) =>
        worker.on('exit', (code) => {
          if (!closing || code !== 0) stop(new Error('Build worker stopped (' + code + ')'));
          resolve();
        }),
      ),
    );
    const dispatch = () => {
      active = queue.shift();
      if (!active) {
        idle.push(dispatch);
        return;
      }
      try {
        worker.postMessage(active.input);
      } catch (error) {
        stop(error instanceof Error ? error : new Error(String(error)));
      }
    };
    worker.on('message', (output: O | Error) => {
      if (output instanceof Error) return stop(output);
      active!.complete(output);
      dispatch();
    });
    return dispatch;
  }
  const flush = async () => {
    const { ready, emit } = results.shift()!;
    const output = await ready;
    if (output instanceof Error) throw output;
    await emit(output);
  };
  const send: Send<I, O> = async (input, emit) => {
    if (results.length >= size * 4) await flush();
    if (failure) throw failure;
    const { promise, resolve } = Promise.withResolvers<O | Error>();
    results.push({ ready: promise, emit });
    queue.push({ input, complete: resolve });
    const dispatch = idle.pop() ?? (workers.length < size ? start() : undefined);
    dispatch?.();
  };
  const drain = async () => {
    while (results.length) await flush();
    if (failure) throw failure;
  };
  try {
    await produce(send, drain);
    await drain();
    // A null request lets each idle worker close its own files before exit.
    closing = true;
    for (const worker of workers) worker.postMessage(null);
    await Promise.all(exits);
    if (failure) throw failure;
  } catch (error) {
    await Promise.all(workers.map((worker) => worker.terminate()));
    throw error;
  }
}

export function serve<I, O>(compute: (input: I) => Promise<O>, close?: () => Promise<void>) {
  const port = parentPort!;
  port.on('message', async (input: I | null) => {
    try {
      if (input === null) {
        await close?.();
        port.close();
      } else {
        port.postMessage(await compute(input));
      }
    } catch (error) {
      port.postMessage(error instanceof Error ? error : new Error(String(error)));
      port.close();
    }
  });
}
