import { zstdCompressSync } from 'node:zlib';

import { tileKey } from '@opendfieldmap/ganglia/scene-pack';

import { population } from '#@/bench/tasks/suite.ts';
import { districtAt, districts } from '#@/src/indexed/grid.ts';
import { compile } from '#@/src/indexed/store.ts';
import { openMap } from '#@/src/indexed/world.ts';

const [scene] = process.argv.slice(2);
const {
  GANGLIA_PACK: dataRoot,
  GANGLIA_EXTRACTOR: extractor,
  GANGLIA_TRAVEL: travel,
} = process.env;
if (!dataRoot || !extractor || !travel || !scene)
  throw new Error('Configure map inputs and pass the scene name');
const map = { scene, dataRoot, extractor, memoryBytes: 3072 * 1024 ** 2 };
const { offline: catalog } = await population(map, travel);
const source = await openMap({ map, catalog, rules: 'standard', directory: '' });
try {
  const groups = Map.groupBy(source.targets, (t) => tileKey(districtAt(t.goal)));
  const work = districts(source.tiles, source.crossings).sort(
    (a, b) => a.window.tiles.length - b.window.tiles.length,
  );
  const populated = work.filter((w) => groups.has(tileKey(w)));
  const dense = populated.toSorted(
    (a, b) => groups.get(tileKey(b))!.length - groups.get(tileKey(a))!.length,
  );
  const picks = new Set([
    work[Math.floor(work.length * 0.25)],
    work[Math.floor(work.length * 0.75)],
    populated[Math.floor(populated.length * 0.5)],
    dense[0],
  ]);
  const samples = [];
  for (const block of picks) {
    const began = performance.now(),
      cpu = process.cpuUsage();
    const { data, ...metrics } = await compile(source, block);
    const bytes = zstdCompressSync(data).length;
    const used = process.cpuUsage(cpu);
    samples.push({
      key: tileKey(block),
      tiles: block.window.tiles.length,
      targets: groups.get(tileKey(block))?.length ?? 0,
      ...metrics,
      rawBytes: data.length,
      bytes,
      ms: performance.now() - began,
      cpuMs: (used.user + used.system) / 1000,
    });
  }
  console.log(
    JSON.stringify({
      scene,
      blocks: work.length,
      populated: populated.length,
      peak: process.resourceUsage().maxRSS * 1024,
      samples,
      cache: source.stats(),
    }),
  );
} finally {
  await source.close();
}
