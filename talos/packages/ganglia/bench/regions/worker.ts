import { serveWorker } from '#@/bench/adapters/ganglia-v1/worker-host.ts';
import { openIndex } from '#@/bench/regions/index.ts';
import { openMap } from '#@/bench/regions/world.ts';
import { prepareRegional } from '#@/src/solver/regions/solver.ts';

serveWorker(async (setup, _onRegion, checkpoint) => {
  const started = performance.now();
  if (!setup.map) throw new Error('Missing map resources');
  const { dataRoot, extractor, config } = setup;
  const { limits } = setup.map;
  const map = await openMap({ ...setup.map, dataRoot, extractor }, config.rules, checkpoint);
  const { packed, world, facts, motionBinding } = map;
  const metadata = { ...packed.metadata, motionBinding };
  if (config.algorithm === 'ganglia-v1-ts')
    return { ...packed, metadata, inputLoadMs: performance.now() - started };
  try {
    if (!setup.map.index) throw new Error('Missing regional index');
    const index = await openIndex(setup.map.index, world, config.rules);
    const { regions, wallMs, cpuMs, peakBytes } = index.manifest;
    const construction = {
      binding: index.manifest.binding,
      wallMs,
      cpuMs,
      peakBytes,
      regions: regions.length,
      bytes: regions.reduce((sum, r) => sum + r.bytes, 0),
    };
    return {
      ...packed,
      metadata: { ...metadata, construction },
      inputLoadMs: performance.now() - started,
      async prepareSolver() {
        const solver = prepareRegional(world, index, facts, limits);
        return {
          ...solver,
          async close() {
            try {
              await solver.close();
            } finally {
              await map.close();
            }
          },
        };
      },
    };
  } catch (error) {
    await map.close();
    throw error;
  }
});
