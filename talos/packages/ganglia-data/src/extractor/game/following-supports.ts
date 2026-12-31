import type { LevelInteractive } from '@endfield/formats/endfield/level-interactives';
import type { MemoryPackValue } from '@endfield/formats/endfield/memory-pack';
import {
  componentOf,
  componentParams,
} from '@endfield/game-data/game/interactives/component-params';
import {
  atomFloat,
  entityProperties,
  entityProperty,
  entityState,
} from '@endfield/game-data/game/interactives/template-data';
import type { Vec3 } from '@opendfieldmap/ganglia-data';

/** One movable support with an authored activity range, independent of its transport choreography. */
export interface FollowingSupport {
  id: string;
  level: string;
  model: string;
  spawn: Vec3;
  bodies: Vec3[][];
  geometryKind: 'box' | 'convex';
  /** Three-dimensional distance from the restored spawn, not an arbitrary endpoint. */
  maxDistance: number;
  initialState: number;
  assumption: 'placement-within-activity-range';
}

/**
 * @param template decoded template with placement and variant overrides
 * @param row placed interactive
 * @returns whether the effective controller belongs to the following-box family
 */
export const isFollowingBox = (template: MemoryPackValue, row: LevelInteractive): boolean => {
  const suffix = '_InteractiveLogicControllerComponentDataForMemoryPack';
  const logic = componentParams(template, row, {
    suffix,
    diffKey: 'Comp_InteractiveLogicController',
    type: 29,
  })?.get('logic_type');
  return logic === undefined
    ? componentOf(template, suffix)?.logicType === 12
    : logic.type === 3 && logic.values.length === 1 && logic.values[0].bits === 12n;
};

/**
 * @param id source identity
 * @param level owning level
 * @param model source model
 * @param template decoded effective interactive template
 * @param row placed box
 * @param bodies solid collider vertices at the authored placement in world space; boxes retain collisionBox face-ring order
 * @param geometryKind decoded solid provenance
 * @returns an activity-range source; the solver must still validate each stationary placement
 * @throws on invalid collision geometry, saved state or activity range
 */
export const followingSupport = (
  id: string,
  level: string,
  model: string,
  template: MemoryPackValue,
  row: LevelInteractive,
  bodies: Vec3[][],
  geometryKind: FollowingSupport['geometryKind'],
): FollowingSupport => {
  const entity = entityProperties(template);
  if (!entity || !isFollowingBox(template, row)) {
    throw new Error('following box controller unresolved');
  }
  const distance = entityProperty(entity, row, 'box_max_distance');
  const maxDistance = distance?.length === 1 ? atomFloat(distance[0].bits) : NaN;
  if (!Number.isFinite(maxDistance) || maxDistance <= 0) {
    throw new Error('invalid following box activity range');
  }
  const initialState = entityState(entity, row);
  if (initialState !== 0 && initialState !== 1) {
    throw new Error('following box saved state unresolved');
  }
  let spawn: Vec3 = [...row.position];
  if (initialState === 1) {
    const values = entityProperty(entity, row, 'end_pos');
    if (!values || values.length !== 3) {
      throw new Error('following box restored position unresolved');
    }
    spawn = [atomFloat(values[0].bits), atomFloat(values[1].bits), atomFloat(values[2].bits)];
  }
  if (
    !spawn.every(Number.isFinite) ||
    !bodies.length ||
    bodies.some(
      (body) =>
        body.length < 8 ||
        (geometryKind === 'box' && body.length !== 8) ||
        body.some((p) => p.length !== 3 || !p.every(Number.isFinite)),
    )
  ) {
    throw new Error('following box solid geometry unresolved');
  }
  return {
    id,
    level,
    model,
    spawn,
    geometryKind,
    bodies: bodies.map((body) =>
      // Only the following-box boundary needs bit-indexed corners. Preserve the
      // indexed mesh/ring order used by static and rotating collider exporters.
      (geometryKind === 'box' ? [0, 1, 3, 2, 4, 5, 7, 6].map((i) => body[i]) : body).map(
        (p): Vec3 => [
          p[0] + (spawn[0] - row.position[0]),
          p[1] + (spawn[1] - row.position[1]),
          p[2] + (spawn[2] - row.position[2]),
        ],
      ),
    ),
    maxDistance,
    initialState,
    assumption: 'placement-within-activity-range',
  };
};
