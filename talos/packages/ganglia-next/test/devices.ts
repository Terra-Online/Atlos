import type { Surface } from '@opendfieldmap/ganglia-data';
import { circularSupport } from '@opendfieldmap/ganglia-data/model/circular-support';
import type { DeviceFacts } from '@opendfieldmap/ganglia-data/physical';

import type { Vec3, PhysicalInput, Request, Action } from '#@/src/kernel/index.ts';
import { physical } from '#@/test/scene.ts';

export function lift() {
  const roof = (y: number): Surface => ({
    id: `lift/${y}`,
    vertices: [
      [-1, y, -1],
      [-1, y, 1],
      [1, y, 1],
      [1, y, -1],
    ],
  });
  const input: PhysicalInput = {
    ...physical,
    devices: {
      devices: [],
      ropes: [],
      movingSupports: [
        {
          id: 'lift',
          family: 'platform',
          level: 'test',
          model: 'lift',
          assumption: 'phase-free-swept-support',
          surfaces: [roof(1), roof(9)],
          surfacePoses: [
            [{ body: 0, fromPose: 0, toPose: 0 }],
            [{ body: 0, fromPose: 1, toPose: 1 }],
          ],
          poses: [
            { min: [-1, 0.8, -1], max: [1, 1, 1] },
            { min: [-1, 8.8, -1], max: [1, 9, 1] },
          ],
          transfers: [{ from: [0, 1, 0], to: [0, 9, 0], speed: 2, fromPose: 0, toPose: 1 }],
        },
      ],
    },
  };
  return input;
}

export function wheel(): PhysicalInput {
  return {
    ...physical,
    ground: { ...physical.ground, surfaces: [] },
    collision: { positions: [], indices: [] },
    movement: {
      ...physical.movement,
      runAirSpeed: 0,
      model: {
        ...physical.movement.model,
        maxJumpHeight: 0,
        maxHorizontalSpeed: 0,
        startHorizontalSpeed: 0,
      },
    },
    devices: {
      devices: [],
      ropes: [],
      movingSupports: [
        circularSupport({
          id: 'wheel',
          level: 'test',
          model: 'rotor',
          center: [0, 5, 0],
          axis: [0, 0, 1],
          radius: 4,
          halfWidth: 0.5,
          speed: 2,
        }),
      ],
    },
  };
}

export const point = (x: number, y = 0.005): Vec3 => [x, y, 0];
export const walk = (x: number, y?: number): Action => ({
  mode: 'walk',
  to: point(x, y),
  sprint: false,
  dash: false,
});
export function trip(position: Vec3, actions: Action[]): Request {
  return {
    query: {
      starts: [{ id: 'p', state: 'available', cost: 0, position }],
      goal: actions.at(-1)?.to ?? position,
    },
    plan: { start: 'p', actions },
  };
}
export function device(id: string, kind: string, position: Vec3): DeviceFacts['devices'][number] {
  return {
    id,
    kind,
    position,
    goal: { position, interaction: { radius: 0.1 } },
    seeds: [],
    unitScale: true,
    resolved: true,
    speed: 3,
    overhead: 0.2,
    duration: 0.1,
    fixedLaunch: false,
    aim: null,
    height: 2,
    aimClearance: 0,
    boostMultiplier: 2,
  };
}
export const liftRide = trip(point(0, 1), [
  { mode: 'ride', to: point(0, 9), connection: 'moving-ride/lift/0', sprint: false, dash: false },
]);
