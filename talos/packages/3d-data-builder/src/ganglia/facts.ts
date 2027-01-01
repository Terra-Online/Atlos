import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import type { Surface } from '3d-data-builder/ganglia/geometry';
import type { PhysicalInput, PhysicalMovement } from '3d-data-builder/ganglia/physical';
import type { Source, StaticSupportMesh } from '3d-data-builder/ganglia/scene-pack';
import type { Input } from '3d-data-builder/physics/game/traversal-links';
import { z } from 'zod';

export interface Movement {
  source: Source;
  assets: { path: string; settings: Record<string, unknown> }[];
  defaultProfile: { radius: number; height: number };
  sustainedSprint: PhysicalInput['locomotion'];
}
export type Traversal = Input & {
  scene: string;
  source: Source;
  staticSupports: StaticSupportMesh[];
  movingSupports: NonNullable<PhysicalInput['devices']>['movingSupports'];
  followingSupports: NonNullable<PhysicalInput['devices']>['followingSupports'];
  unsupportedMovingSupports?: unknown[];
  unsupportedStructures?: unknown[];
};
export type Navigation = {
  scene: string;
  source: Source;
  options: PhysicalInput['ground']['options'];
  surfaces: Surface[];
};

export async function normalize(
  external: string | undefined,
  scene: string,
  source: Source,
  movement: Movement,
  devices: Traversal,
  nav: Navigation,
) {
  if (
    nav.scene !== scene ||
    devices.scene !== scene ||
    ![movement.source, devices.source, nav.source].every((s) => isDeepStrictEqual(s, source)) ||
    !isDeepStrictEqual(nav.options.profile, movement.defaultProfile)
  )
    throw Error('Scene, body profile or game build mismatch');
  const settings = movement.assets.find((a) =>
    a.path.endsWith('/MovementSetting_Default.asset'),
  )?.settings;
  const field = (name: string) => z.number().parse(settings?.['_' + name]);
  const motion: PhysicalMovement = {
    model: {
      gravity: field('gravity'),
      fallingGravity: field('fallingGravity'),
      maxJumpHeight: field('maxJumpHeight'),
      maxFallingSpeed: field('maxFallingSpeed'),
      apexTime: field('apexTime'),
      maxHorizontalSpeed: field('inAirMaxHorizontalSpeedSprint'),
      startHorizontalSpeed: Math.min(
        field('startHorizontalSpeedSprint'),
        field('inAirMaxInitHorizontalSpeed'),
      ),
      airOverspeedDeceleration: field('inAirDecelerationWithInputSprint'),
      airAcceleration: field('inAirAcceleration'),
      airDeceleration: field('inAirDecelerationNoInputSprint'),
    },
    maxSlope: field('slopeLimit'),
    runAirSpeed: field('inAirMaxHorizontalSpeedRun'),
    stepUp: field('stepOffset'),
    stepDown: field('stepDownOffset'),
  };
  const { normalizeDevices }: typeof import('../physics/game/traversal-links.ts') = external
    ? await import(pathToFileURL(external).href)
    : await import('../physics/game/traversal-links.ts');
  const { initial, capacity } = z
    .object({ initial: z.number(), capacity: z.number() })
    .parse(movement.sustainedSprint.stamina);
  if (!(initial >= 0 && capacity >= initial)) throw Error('Invalid stamina');
  const { speed, maxVertical, profile, walls = [] } = nav.options;
  return {
    scene,
    source,
    options: { speed, maxVertical, profile, walls },
    motion,
    locomotion: movement.sustainedSprint,
    staticSupports: devices.staticSupports,
    devices: {
      ...normalizeDevices(devices, { scene, source }, profile.radius),
      movingSupports: devices.movingSupports,
      followingSupports: devices.followingSupports,
    },
    unsupported: {
      moving: devices.unsupportedMovingSupports?.length ?? 0,
      structures: devices.unsupportedStructures?.length ?? 0,
    },
  };
}
export type Facts = Awaited<ReturnType<typeof normalize>>;
