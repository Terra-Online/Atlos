import { serialize } from 'node:v8';
import { workerData } from 'node:worker_threads';

import { bakePatch, type Patch } from '../ganglia/terrain/build.ts';
import { serve } from '../workers.ts';
import { nativeField } from './native.ts';

const field = typeof workerData === 'string' ? nativeField(workerData) : undefined;

export interface Result {
  x: number;
  z: number;
  bytes: Uint8Array;
  surfaces: number;
  elapsedMs: number;
}

serve<Patch, Result>(async (patch) => {
  const start = performance.now();
  const {
    tile: { x, z, surfaces },
  } = await bakePatch(patch, undefined, field);
  // Write the same range-readable payload as the single-threaded packer.
  // Returning the object graph would clone millions of short-lived arrays.
  const bytes = serialize({ x, z, surfaces });
  return {
    x,
    z,
    bytes,
    surfaces: surfaces.length,
    elapsedMs: performance.now() - start,
  };
});
