import { join, resolve } from 'node:path';

import { prepare, type Request } from '@opendfieldmap/ganglia-data/prepare';

import { openWorld, type MapOptions } from './data/world.ts';
import { indexDirectory } from './indexed/directory.ts';
import indexed, { openPrepared } from './indexed/index.ts';
import { openMap } from './indexed/world.ts';
import type { Preparation } from './solver.ts';

type Ready = Awaited<ReturnType<typeof prepare>>;
export type Inputs = Pick<Request, 'scene' | 'readyOnly' | 'progression' | 'root'> & {
  game?: string;
  pack?: string;
  extractor?: string;
  travel?: string;
  memoryBytes?: number;
};
export async function sceneInputs(options: Inputs): Promise<{
  map: MapOptions;
  report?: Ready['report'];
  state?: Ready['state'];
  release: () => void;
}> {
  const { game, scene, memoryBytes } = options;
  const pack = options.pack ?? process.env.GANGLIA_PACK;
  const extractor = options.extractor ?? process.env.GANGLIA_EXTRACTOR;
  const travel = options.travel ?? process.env.GANGLIA_TRAVEL;
  if (game !== undefined) {
    if (pack || extractor || travel)
      throw Error(
        'Choose --game or explicit pack, extractor and travel paths. Unset GANGLIA_PACK, GANGLIA_EXTRACTOR and GANGLIA_TRAVEL before using --game.',
      );
    const { snapshot, report, release, state } = await prepare({
      game,
      scene,
      root: options.root,
      progression: options.progression,
      readyOnly: options.readyOnly,
    });
    return { map: { scene, snapshot, memoryBytes }, report, state, release };
  }
  if (options.progression || options.readyOnly)
    throw Error('Selecting a traversal policy requires --game');
  if (!pack || !extractor || !travel)
    throw Error('Choose --game <registered build> or provide pack, extractor and travel paths');
  return {
    map: {
      scene,
      dataRoot: resolve(pack),
      extractor: resolve(extractor),
      travelPoints: resolve(travel),
      memoryBytes,
    },
    release() {},
  };
}

// Resolve relative configuration from the Next package even when the server is
// launched elsewhere. Explicit CLI arguments retain normal shell semantics.
export function runsRoot(runs?: string) {
  return runs !== undefined
    ? resolve(runs)
    : resolve(import.meta.dirname, '..', process.env.GANGLIA_RUNS ?? '.local/runs');
}
type Selection = { existing?: boolean; index?: string };
async function select(config: Preparation, options: Selection) {
  const world = await openMap(config);
  try {
    const directory =
      options.index !== undefined
        ? resolve(options.index)
        : await indexDirectory(config.directory, world, config.rules);
    const chosen = { ...config, directory };
    if (options.existing) chosen.indexId = (await openPrepared(chosen, world)).id;
    return chosen;
  } finally {
    await world.close();
  }
}

export async function indexedDirectory(config: Preparation, options: Selection = {}) {
  return (await select(config, options)).directory;
}

/** Keep every load of an explicit preparation on the same set of artifacts. */
export function pinIndex(config: Preparation) {
  return select(config, { existing: true, index: config.directory });
}

export async function openIndexed({
  game,
  scene,
  index,
  runs,
  root,
}: {
  game: string;
  scene: string;
  index?: string;
  runs?: string;
  root?: string;
}) {
  const inputs = await sceneInputs({
    game,
    scene,
    root,
    readyOnly: true,
    progression: 'fully-enabled',
  });
  try {
    const { map, state, report } = inputs;
    if (!report || !state || !('snapshot' in map))
      throw Error('Missing managed traversal evidence');
    const missing = state.unsupported;
    if (!state.wallCount || state.unknownWalls || missing.structures || missing.moving)
      throw Error(
        scene +
          ' traversal is not verified: ' +
          state.unknownWalls +
          ' unresolved barriers, ' +
          missing.structures +
          ' unsupported structures, ' +
          missing.moving +
          ' unsupported moving supports',
      );
    const world = await openWorld(map);
    try {
      if (!world.catalog) throw Error('Missing gameplay catalog');
      const { catalog } = world.catalog;
      const rules = 'standard';
      let config: Preparation = {
        map: { ...map, source: world.source },
        catalog: { anchors: catalog.anchors, targets: catalog.targets },
        rules,
        directory: join(runsRoot(runs), 'indexed', scene),
      };
      try {
        config = await select(config, { index, existing: true });
      } catch (e) {
        throw Error(
          'Cannot open ' +
            (index ?? config.directory) +
            ': ' +
            String(e) +
            '. Prepare with pnpm benchmark --game ' +
            game +
            ' --scene ' +
            scene +
            ' --progression fully-enabled --solver indexed --build',
          { cause: e },
        );
      }
      return {
        scene,
        catalog,
        source: world.source,
        binding: world.binding,
        report,
        state,
        directory: config.directory,
        rules,
        physics: map.snapshot.physics.key,
        load: () => indexed.load(config),
        release: inputs.release,
      };
    } finally {
      await world.close();
    }
  } catch (e) {
    inputs.release();
    throw e;
  }
}
