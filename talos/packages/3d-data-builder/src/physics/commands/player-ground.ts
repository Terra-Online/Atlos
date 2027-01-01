import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { serialize } from 'node:v8';

import { parseInteger } from '3d-data-builder/cli/helpers';
import {
  isObject,
  objectField,
  stringField,
  numberField,
} from '3d-data-builder/formats/unity/values';
import { buildGroundTiles } from '3d-data-builder/ganglia/build';
import { loadConfig } from '3d-data-builder/install/config';
import { withContext } from '3d-data-builder/install/context';
import { modelStride } from '3d-data-builder/install/layout';

import { groundGeneratorIdentity, groundTileCache } from '../game/ground-tile-cache.ts';
import { openGround } from '../ground.ts';
import { selectWindow, type SupportCatalog } from '../window.ts';
export const summary =
  'build bounded player ground tiles from selected collision sources, including factory floors';
export const usage =
  'usage: endfield-extract player-ground <scene> --bounds <minX,minZ,maxX,maxZ> --scene-state <n> --area <n> --movement-settings <file> -o <ground-file> --collision-output <geometry-file> [--collision-format <json|v8>] [--terminal-scene] [--cell-size <m>] [--tile-cells <n>] [--tiles <x,z;x,z>] [--tile-cache <directory>] --config <config>; player-ground --identity [--movement-settings <file> --config <config>]';

/** V8 snapshots are local Node cache files; metadata retains the exporter bindings. */
export const encodeCollision = (
  value: { positions: number[]; indices: number[]; [key: string]: unknown },
  format: 'json' | 'v8' = 'json',
): string | Buffer => {
  if (format === 'json') return JSON.stringify(value);
  if (value.positions.length % 3 || value.indices.length % 3) {
    throw new Error('invalid collision triangle packing for v8 export');
  }
  for (const position of value.positions) {
    if (!Number.isFinite(position)) throw new Error('invalid collision vertex for v8 export');
  }
  for (const index of value.indices) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index > 0xffffffff ||
      index >= value.positions.length / 3
    ) {
      throw new Error('invalid collision index for v8 export');
    }
  }
  return serialize({
    ...value,
    positions: Float64Array.from(value.positions),
    indices: Uint32Array.from(value.indices),
  });
};

/**
 * @param args source selection, build-bound movement parameters and explicit world bounds
 * @returns after writing physical ground and collision evidence independently of AI navigation coverage
 * @throws on unsupported source geometry, missing selected payloads, mismatched builds or failed tile builds
 */

export async function run(args: string[], log = console.log) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      bounds: { type: 'string' },
      'scene-state': { type: 'string' },
      'terminal-scene': { type: 'boolean' },
      'static-supports': { type: 'string' },
      area: { type: 'string' },
      'movement-settings': { type: 'string' },
      output: { type: 'string', short: 'o' },
      'collision-output': { type: 'string' },
      'collision-format': { type: 'string', default: 'json' },
      'cell-size': { type: 'string', default: '0.15' },
      'tile-cells': { type: 'string', default: '256' },
      tiles: { type: 'string' },
      config: { type: 'string' },
      'input-cache': { type: 'string' },
      'tile-cache': { type: 'string' },
      identity: { type: 'boolean' },
      'model-bytes': { type: 'string' },
    },
  });
  if (values.identity) {
    let modelBytes;
    if (values['movement-settings']) {
      // An already built region can be opened with the saved build and layout
      // even if the PC installation is no longer on this machine.
      const movement: unknown = JSON.parse(await readFile(values['movement-settings'], 'utf8'));
      if (!isObject(movement)) throw Error('Invalid movement source');
      const source = objectField(movement, 'source');
      const config = await loadConfig(values.config);
      modelBytes = modelStride(
        { guid: stringField(source, 'buildGuid'), contentHash: stringField(source, 'contentHash') },
        config.dynamicModel,
      );
    }
    log?.(JSON.stringify({ generator: await groundGeneratorIdentity(), modelBytes }));
    return;
  }
  if (
    positionals.length !== 1 ||
    !values.bounds ||
    values['scene-state'] === undefined ||
    values.area === undefined ||
    !values['movement-settings'] ||
    !values.output ||
    !values['collision-output'] ||
    values.output === values['collision-output']
  ) {
    throw new Error(usage);
  }
  const collisionFormat = values['collision-format'];
  if (collisionFormat !== 'json' && collisionFormat !== 'v8')
    throw new Error('invalid collision format');

  const bounds = values.bounds.split(',').map(Number);

  const cellSize = Number(values['cell-size']);
  const tileCells = parseInteger(values['tile-cells'], '--tile-cells');
  const tiles = values.tiles?.split(';').map((value) => {
    if (!/^-?\d+,-?\d+$/.test(value)) {
      throw new Error('invalid physical tile selection');
    }
    const [x, z] = value.split(',').map(Number);
    return { x, z };
  });

  const window = selectWindow(bounds, cellSize, tileCells, tiles);
  const movement: unknown = JSON.parse(await readFile(values['movement-settings'], 'utf8'));
  const catalog: SupportCatalog | undefined = values['static-supports']
    ? JSON.parse(await readFile(values['static-supports'], 'utf8'))
    : undefined;
  const scene = positionals[0];
  const sceneState = parseInteger(values['scene-state'], '--scene-state'),
    area = parseInteger(values.area, '--area');
  await withContext(values.config, async (ctx) => {
    const build = await openGround(ctx, {
      scene,
      movement,
      catalog,
      sceneState,
      area,
      terminal: !!values['terminal-scene'],
      inputCache: values['input-cache'],
      modelBytes: values['model-bytes'],
    });
    const { profile, settings, locomotion, selection, modelBytes, source } = build;
    const { geometry, options, absent, input } = await build.window(window, false, log);
    const ground = await buildGroundTiles(input, {
      ...options,
      cache: values['tile-cache']
        ? await groundTileCache(resolve(values['tile-cache']), source, modelBytes)
        : undefined,
      onTile: (progress) => log?.(JSON.stringify({ phase: 'ground-tile', ...progress })),
    });
    const generator = await groundGeneratorIdentity();
    await writeFile(
      values['collision-output']!,
      encodeCollision(
        { ...geometry, exportRevision: 2, generator, options, absent },
        collisionFormat,
      ),
    );

    await writeFile(
      values.output!,
      JSON.stringify({
        version: 1,
        exportRevision: 2,
        generator,
        source: geometry.source,
        scene,
        selection,
        coverage: geometry.coverage,
        absent,
        build: options,
        tiles: ground.tiles,
        surfaces: ground.surfaces,
        options: {
          speed: numberField(settings, '_runSpeed'),
          maxVertical: 0.5,
          profile,
          walls: geometry.exclusions,
          portals: ground.portals,
          locomotion,
        },
      }),
    );
    log?.(
      JSON.stringify({
        phase: 'ground',
        tiles: ground.tiles.length,
        surfaces: ground.surfaces.length,
        portals: ground.portals.length,
      }),
    );
  });
}
