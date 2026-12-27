import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { serveWorker } from '#@/bench/adapters/ganglia-v1/worker-host.ts';
import { readWorld } from '#@/bench/scoring/world.ts';
import { sourceHash } from '#@/bench/source.ts';
import { createTimings } from '#@/bench/timings.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import { sha256 } from '#@/src/scene-pack.ts';
import {
  gangliaV2Defaults,
  gangliaV2LibraryPath,
  prepareGangliaV2,
} from '#@/src/solver/ganglia-v2-rust.ts';

serveWorker(async (setup) => {
  const started = performance.now();
  const { physical, scene, source, digest, inputBytes } = await readWorld(setup.dataRoot);
  const { binding: motionBinding } = prepareMotion(physical);
  const inputLoadMs = performance.now() - started;
  const v2 = setup.config.algorithm === 'ganglia-v2';
  const root = fileURLToPath(new URL('../../', import.meta.url));
  return {
    input: { kind: 'physical', input: physical },
    inputLoadMs,
    timings: createTimings(),
    ...(v2
      ? {
          nativeLibrary: gangliaV2LibraryPath(),
          prepareSolver: () => prepareGangliaV2(gangliaV2Defaults, physical, []),
        }
      : {}),
    verifyInputs() {},
    metadata: {
      motionBinding,
      scene,
      source,
      hashes: { physical: digest },
      inputBytes,
      gameAdapterSha256: sha256(await readFile(import.meta.filename)),
      kernelSha256: await sourceHash(root, ['src']),
      resolvedKernel: root,
      rules: { maxVertical: physical.ground.options.maxVertical },
      execution: { mode: 'inline', workers: 0, lanes: 1 },
    },
  };
});
