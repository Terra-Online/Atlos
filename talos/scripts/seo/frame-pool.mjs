import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { availableParallelism } from 'node:os';

const shared = new WeakMap();
export function share(input) {
  if (!shared.has(input)) {
    const output = new Uint8Array(new SharedArrayBuffer(input.length));
    output.set(input);
    shared.set(input, output);
  }
  return shared.get(input);
}

// Slots stay pinned until all workers reading that tile have finished their
// batch. Recycle idle storage to avoid allocating another large shared buffer.
function tileSlots(size) {
  const active = new Map(), idle = new Map();
  const reserve = 128;
  return jobs => {
    const batch = new Map();
    for (const job of jobs) for (const tile of job.tiles) {
      const key = tile.source;
      let entry = batch.get(key);
      if (!entry) {
        entry = active.get(key) ?? idle.get(key);
        idle.delete(key);
        if (!entry) {
          const oldest = idle.keys().next().value;
          if (oldest !== undefined && active.size + idle.size >= reserve) {
            entry = idle.get(oldest);
            idle.delete(oldest);
            Atomics.store(new Int32Array(entry.slot, 0, 1), 0, 0);
          } else entry = { slot: new SharedArrayBuffer(4 + size * size * 4), users: 0 };
        }
        entry.users++;
        active.set(key, entry);
        batch.set(key, entry);
      }
      tile.slot = entry.slot;
    }
    return () => {
      for (const [key, entry] of batch) if (--entry.users === 0) {
        active.delete(key);
        idle.set(key, entry);
      }
      while (idle.size > reserve) idle.delete(idle.keys().next().value);
    };
  };
}

// Nearby frames share immutable artwork and decoded tiles. Each lane owns its working frame.
export async function renderBatches(ordered, limit, options, prepare, generated) {
  const count = Math.min(availableParallelism(), limit, Math.ceil(ordered.length / 64), 10);
  const batchSize = Math.min(options.nativePath && !options.repack ? 48 : 256, Math.ceil(ordered.length / (count * 4)));
  const retry = [];
  const pin = options.nativePath && !options.repack ? tileSlots(options.tileSize) : null;
  let next = 0, stopped = false;
  async function lane() {
    const worker = new Worker(new URL('./frame-worker.mjs', import.meta.url), { workerData: options });
    const failure = new Promise((_, reject) => {
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error('OG frame worker exited: ' + code)));
    });
    async function consume() {
      while (!stopped && next < ordered.length) {
        const batch = ordered.slice(next, next + batchSize);
        next += batchSize;
        const jobs = await Promise.all(batch.map(prepare));
        if (stopped) return;
        const release = pin?.(jobs);
        let results;
        try {
          const reply = once(worker, 'message');
          worker.postMessage(jobs);
          [results] = await reply;
          if (!Array.isArray(results)) throw results;
          if (results.length !== batch.length) throw new Error('Incomplete OG frame batch');
        } finally { release?.(); }
        for (const [index, point] of batch.entries()) {
          if (results[index] === false) retry.push(point);
          else await generated(point, results[index]);
        }
      }
    }
    try { await Promise.race([consume(), failure]); }
    catch (error) { stopped = true; throw error; }
    finally { await worker.terminate(); }
  }
  const results = await Promise.allSettled(Array.from({ length: count }, lane));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return retry;
}
