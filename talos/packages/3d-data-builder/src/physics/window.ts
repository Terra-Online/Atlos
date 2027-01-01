import { createHash } from 'node:crypto';
/* oxlint-disable no-await-in-loop -- retain one selected collision export at a time */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  isObject,
  numberField,
  objectField,
  stringField,
} from '3d-data-builder/formats/unity/values';
import {
  collisionGeometry,
  type CollisionInputs,
  type EmittedActors,
  type MeshGeometry,
} from '3d-data-builder/game/collision-ground';
import { collectCollisionInputs, collisionChunkFiles } from '3d-data-builder/game/collision-inputs';
import { openInkRoadCollision } from '3d-data-builder/game/dynamic/ink-road-collision';
import { bindScene, defaultSceneStates } from '3d-data-builder/game/state/scene-conditions';
import type { Context } from '3d-data-builder/install/context';

import type { Tile, Source, StaticSupportMesh } from '../ganglia/scene-pack.ts';

export interface SupportCatalog {
  scene: string;
  source: Source;
  staticSupports?: (StaticSupportMesh & { sourceId?: string })[];
}
function supportsFor(scene: string, source: Source, catalog?: SupportCatalog) {
  if (catalog === undefined) return [];
  if (
    catalog.scene !== scene ||
    catalog.source?.buildGuid !== source.buildGuid ||
    catalog.source?.contentHash !== source.contentHash
  )
    throw new Error('static support source mismatch');
  return (catalog.staticSupports ?? []).map((support) => {
    if (
      !Array.isArray(support.positions) ||
      support.positions.length % 3 ||
      support.positions.some((v: unknown) => typeof v !== 'number' || !Number.isFinite(v)) ||
      !Array.isArray(support.indices) ||
      support.indices.length % 3 ||
      support.indices.some(
        (v: number) => !Number.isInteger(v) || v < 0 || v >= support.positions.length / 3,
      )
    )
      throw new Error('invalid static support geometry');
    const min: [number, number, number] = [Infinity, Infinity, Infinity],
      max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < support.positions.length; i++) {
      min[i % 3] = Math.min(min[i % 3], support.positions[i]);
      max[i % 3] = Math.max(max[i % 3], support.positions[i]);
    }

    return { support, min, max };
  });
}

export function selectWindow(
  bounds: number[],
  cellSize: number,
  tileCells: number,
  tiles?: Tile[],
) {
  if (
    bounds.length !== 4 ||
    !bounds.every(Number.isFinite) ||
    bounds[0] >= bounds[2] ||
    bounds[1] >= bounds[3]
  ) {
    throw new Error('invalid player ground bounds');
  }
  const minCell = [Math.floor(bounds[0] / 128) - 1, Math.floor(bounds[1] / 128) - 1];
  const maxCell = [Math.floor(bounds[2] / 128) + 1, Math.floor(bounds[3] / 128) + 1];
  const cellCount = (maxCell[0] - minCell[0] + 1) * (maxCell[1] - minCell[1] + 1);
  if (![...minCell, ...maxCell, cellCount].every(Number.isSafeInteger) || cellCount > 512) {
    throw new Error('player ground region exceeds the collision cell budget');
  }
  const tileSpan = cellSize * tileCells;
  const tileRange = [
    Math.floor(bounds[0] / tileSpan),
    Math.floor(bounds[1] / tileSpan),
    Math.ceil(bounds[2] / tileSpan),
    Math.ceil(bounds[3] / tileSpan),
  ];
  const tileCount = tiles?.length ?? (tileRange[2] - tileRange[0]) * (tileRange[3] - tileRange[1]);
  if (
    !Number.isFinite(cellSize) ||
    cellSize <= 0 ||
    tileCells < 1 ||
    ![...tileRange, tileCount].every(Number.isSafeInteger) ||
    tileCount > 512
  ) {
    throw new Error('player ground resolution or tile budget is invalid');
  }

  return { bounds, cellSize, tileCells, tiles, minCell, maxCell };
}

export interface WindowRequest {
  scene: string;
  sceneState: number;
  area: number;
  terminal: boolean;
  movement: unknown;
  catalog?: SupportCatalog;
  inputCache?: string;
  modelBytes?: string;
}

// One scene owns its terminal selection and support meshes. A window owns
// just its padded inputs, including global geometry and the adjacent cells.
export async function openCollision(ctx: Context, request: WindowRequest) {
  const { scene, movement } = request;
  if (
    !isObject(movement) ||
    !isObject(movement.source) ||
    !isObject(movement.defaultProfile) ||
    !Array.isArray(movement.assets)
  ) {
    throw new Error('invalid movement export');
  }
  const asset = movement.assets.find(
    (a) =>
      isObject(a) &&
      typeof a.path === 'string' &&
      a.path.endsWith('/MovementSetting_Default.asset'),
  );
  if (!isObject(asset) || !isObject(asset.settings)) {
    throw new Error('missing default movement settings');
  }
  const settings = asset.settings;
  const source = {
    buildGuid: stringField(movement.source, 'buildGuid'),
    contentHash: stringField(movement.source, 'contentHash'),
  };
  const profile = {
    radius: numberField(movement.defaultProfile, 'radius'),
    height: numberField(movement.defaultProfile, 'height'),
  };
  const selection: {
    sceneState: number;
    sceneStates?: number[];
    area: number;
    layerMask: number;
    solidsOnly: true;
  } = {
    sceneState: request.sceneState,
    area: request.area,
    layerMask: numberField(objectField(settings, '_collidableLayers'), 'm_Bits'),
    solidsOnly: true,
  };
  const manifest = await ctx.world.manifest();
  if (source.buildGuid !== manifest.guid || source.contentHash !== manifest.contentHash) {
    throw new Error('collision and movement sources must share a build');
  }
  const modelBytes = await ctx.world.modelStride();
  if (request.modelBytes !== undefined && request.modelBytes !== String(modelBytes))
    throw Error('Dynamic model layout changed during ground preparation. Restart World.');
  if (request.terminal) {
    const { states, game } = await bindScene(ctx.world, scene);
    // Streaming filenames encode a MapConfig index plus one. Zero is shared base geometry.
    selection.sceneStates = [
      0,
      ...[...defaultSceneStates(states, game)].map((index) => index + 1),
    ].sort((a, b) => a - b);
  }

  const cacheKey = createHash('sha256')
    .update(
      JSON.stringify({
        source,
        scene,
        selection,
        modelBytes,
        format: 2,
      }),
    )
    .digest('hex');
  const cacheDirectory = request.inputCache ? resolve(request.inputCache, cacheKey) : null;
  if (cacheDirectory) {
    await mkdir(cacheDirectory, { recursive: true });
  }

  const supports = supportsFor(scene, source, request.catalog);
  // Placements share local meshes only within this scene and solids policy.
  // Evicting a cell from the strip must still allow its meshes to be collected.
  const meshes = new Map<string, WeakRef<MeshGeometry>>();
  const loadCell = async (cell: CollisionInputs['cell'], key: string) => {
    const files = await collisionChunkFiles(ctx, scene, cell, selection);
    if (!files.length) return null;
    const cacheFile = cacheDirectory ? resolve(cacheDirectory, `${key}.json`) : null;
    let input: CollisionInputs | null = null;
    if (cacheFile) {
      try {
        const cached: CollisionInputs = JSON.parse(await readFile(cacheFile, 'utf8'));
        if (
          cached.version === 1 &&
          cached.scene === scene &&
          cached.source.buildGuid === source.buildGuid &&
          cached.source.contentHash === source.contentHash &&
          isDeepStrictEqual(cached.selection, selection) &&
          isDeepStrictEqual(cached.cell, cell)
        ) {
          input = cached;
        }
      } catch {
        /* Missing or incomplete cache entries are rebuilt from verified source payloads. */
      }
    }
    if (!input) {
      input = await collectCollisionInputs(ctx, scene, cell, selection, files, meshes);
      if (cacheFile) {
        const temporary = `${cacheFile}.${process.pid}.tmp`;
        await writeFile(temporary, JSON.stringify(input));
        await rename(temporary, cacheFile);
      }
    }
    return input;
  };

  // Whole-scene batches advance in Z. Keep only the current strip, including
  // its halo, so neighboring windows share decoded cells without a disk cache.
  const strip = new Map<string, CollisionInputs>();
  const emitted: EmittedActors = new WeakMap();
  const inkRoads = request.terminal ? await openInkRoadCollision(ctx, scene, selection) : null;
  const read = async (
    { bounds, cellSize, minCell, maxCell }: ReturnType<typeof selectWindow>,
    wholeTiles: boolean,
    log?: (s: string) => void,
  ) => {
    // Scene packs build whole tiles. Their ground meshes need the same source
    // geometry in each tile's pad, including supports across a batch edge.
    const pad = wholeTiles ? (Math.ceil(profile.radius / cellSize) + 3) * cellSize : 0;
    const supportBounds = [bounds[0] - pad, bounds[1] - pad, bounds[2] + pad, bounds[3] + pad];

    const cells: CollisionInputs['cell'][] = ['global'];
    // Adjacent cells may own geometry intersecting the region despite an outside actor origin.
    for (let x = minCell[0]; x <= maxCell[0]; x++) {
      for (let z = minCell[1]; z <= maxCell[1]; z++) {
        cells.push({ x, z });
      }
    }

    for (const [key, { cell }] of strip) {
      if (cell !== 'global' && (cell.z < minCell[1] || cell.z > maxCell[1])) strip.delete(key);
    }
    const inputs: CollisionInputs[] = [],
      absent = [];
    for (const cell of cells) {
      const key = cell === 'global' ? 'global' : `${cell.x}_${cell.z}`;
      const input = (wholeTiles ? strip.get(key) : undefined) ?? (await loadCell(cell, key));
      if (!input) {
        absent.push(cell);
        continue;
      }
      if (wholeTiles) strip.set(key, input);
      inputs.push(input);
      log?.(JSON.stringify({ phase: 'collision-inputs', cell, actors: input.actors.length }));
    }
    const inkRoad = inkRoads
      ? await inkRoads({
          minX: bounds[0] - Math.max(pad, profile.radius),
          minZ: bounds[1] - Math.max(pad, profile.radius),
          maxX: bounds[2] + Math.max(pad, profile.radius),
          maxZ: bounds[3] + Math.max(pad, profile.radius),
        })
      : null;
    if (inkRoad) inputs.push(inkRoad);
    const geometry = collisionGeometry(inputs, {
      batch: wholeTiles ? { emitted, bounds: supportBounds } : undefined,
      walkableLayers: numberField(objectField(settings, '_walkableLayers'), 'm_Bits'),
    });
    if (inkRoad)
      Object.assign(geometry.coverage, { inkRoadActors: inkRoad.actors.map((actor) => actor.id) });

    const staticSupports: { id: string; model: string; pose: string }[] = [];
    if (request.catalog) {
      for (const { support, min, max } of supports) {
        if (
          max[0] < supportBounds[0] ||
          min[0] > supportBounds[2] ||
          max[2] < supportBounds[1] ||
          min[2] > supportBounds[3]
        )
          continue;
        const base = geometry.positions.length / 3,
          first = geometry.indices.length / 3;
        for (const value of support.positions) geometry.positions.push(value);
        for (const index of support.indices) geometry.indices.push(base + index);
        geometry.records.push({
          id: Number(support.sourceId ?? support.id),
          component: 0,
          index: 0,
          kind: 'mesh',
          layer: 0,
          bounds: { min, max },
          first,
          count: support.indices.length / 3,
          walkable: true,
        });
        staticSupports.push({ id: support.id, model: support.model, pose: support.pose });
      }
      Object.assign(geometry.coverage, { staticSupports });
    }

    return { geometry, absent, staticSupports };
  };
  return {
    read,
    profile,
    settings,
    source,
    selection,
    modelBytes,
    locomotion: movement.sustainedSprint,
  };
}
