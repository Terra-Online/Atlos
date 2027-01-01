import { collectRaftTransports } from '3d-data-builder/game/raft-transports';
import { loadScriptSets, type LevelScripts } from '3d-data-builder/game/script-drivers';
import { ropePairs } from '3d-data-builder/game/traversal-devices';
import type { Context } from '3d-data-builder/install/context';

import { collectMovingSupports } from '../physics/game/moving-supports.ts';
import { collectStaticSupports } from '../physics/game/static-supports.ts';
import { barriers } from './barriers.ts';
import { facilities, type Facilities } from './facilities.ts';
import type { Source } from './source.ts';

async function resolveDevices(
  ctx: Context,
  scene: string,
  input: Source,
  { levels, devices, files, templates, autoSpawnedReferences, water }: Facilities,
  waterScripts?: LevelScripts,
) {
  const ropes = ropePairs(devices),
    source = input.identity;
  const conveyors = (await ctx.world.dynamicEntities(scene)).flatMap((entity) => {
    const conveyor = entity.conveyor;
    if (!conveyor) {
      return [];
    }
    return [
      {
        id: entity.uid?.toString() ?? null,
        grid: entity.grid,
        ...conveyor,
        ...(conveyor.kind === 'group' ? {} : { group: conveyor.group.toString() }),
        resources: entity.resourceGroups,
        gates: entity.gates,
        motionValidation: 'unresolved',
      },
    ];
  });
  const moving = await collectMovingSupports(ctx, scene, input, levels, water, waterScripts);
  const structures = await collectStaticSupports(
    ctx,
    scene,
    levels,
    new Set(
      [...moving.supports, ...moving.following, ...moving.staticSupports].map((value) => value.id),
    ),
  );
  const rafts = await collectRaftTransports(input, levels);

  const data = {
    version: 1,
    exportRevision: 2,

    scene,
    source,
    coverage: {
      levels: levels.length,
      files,
      autoSpawnedReferences,
      scope: 'authored-interactives',
      conveyorRecords: conveyors.length,
    },
    devices,
    conveyors,
    movingSupports: [...moving.supports, ...structures.circularSupports],
    transports: rafts.transports,
    unsupportedTransports: rafts.unsupported,
    staticSupports: [...moving.staticSupports, ...structures.supports],
    structuralObjects: structures.objects,
    unsupportedStructures: structures.unsupported,
    followingSupports: moving.following,
    unsupportedMovingSupports: moving.unsupported,
    templates: Object.fromEntries(templates),
    ropes,
  };
  return { data, moving: moving.supports.length };
}

export type Devices = Awaited<ReturnType<typeof resolveDevices>>;
export type Walls = ReturnType<ReturnType<Awaited<ReturnType<typeof barriers>>>['resolve']>;

// The scene is a script scope. Different consumers can depend on disjoint sets
// of scripts outside that scope even when they read the same level files.
export async function collectScene(
  ctx: Context,
  input: Source,
  scene: string,
  request: { devices?: string; walls?: string },
) {
  const placements =
    request.devices === scene
      ? await facilities(input, scene, await ctx.world.partition(scene))
      : undefined;
  const collectWalls = request.walls === scene ? await barriers(input, scene) : undefined;
  return async () => {
    const controls = collectWalls?.(),
      placed = placements?.();
    const water = placed?.water.volumes.length
      ? new Set(placed.water.volumes.map((v) => v.id))
      : undefined;
    const targets = [controls?.targets, water].filter((t) => t !== undefined);
    const scripts = await loadScriptSets(ctx, scene, targets);
    const walls = controls?.resolve(scripts[0]);
    const devices = placed
      ? await resolveDevices(ctx, scene, input, placed, water ? scripts.at(-1) : undefined)
      : undefined;
    return { ...(walls && { walls }), ...(devices && { devices }) };
  };
}
