import type { PhysicalInput, Vec3 } from '#@/src/kernel/types.ts';

export const physical: PhysicalInput = {
  ground: {
    surfaces: [
      {
        id: 'floor',
        vertices: [
          [-5, 0, -5],
          [5, 0, -5],
          [5, 0, 5],
          [-5, 0, 5],
        ],
      },
    ],
    options: { speed: 5, maxVertical: 0.3, profile: { radius: 0.3, height: 1.7 }, walls: [] },
  },
  collision: {
    positions: new Float64Array([-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5]),
    indices: new Uint32Array([0, 2, 1, 0, 3, 2]),
  },
  movement: {
    model: {
      gravity: 10,
      fallingGravity: 10,
      maxJumpHeight: 2,
      maxFallingSpeed: 20,
      apexTime: 0.2,
      maxHorizontalSpeed: 5,
      startHorizontalSpeed: 5,
      airAcceleration: 10,
      airDeceleration: 10,
      airOverspeedDeceleration: 5,
    },
    maxSlope: 46,
    runAirSpeed: 5,
    stepUp: 0.3,
    stepDown: 0.3,
  },
  locomotion: { speed: 5, sprintSpeed: 7, sprintAcceleration: 10 },
};

export function step(h: number): PhysicalInput {
  const rect = (x: number, b: number, y: number): Vec3[] => [
    [x, y, -2],
    [x, y, 2],
    [b, y, 2],
    [b, y, -2],
  ];
  const surfaces = [rect(-2, 0, 0), rect(0, 2, h)].map((vertices, i) => ({
    id: String(i),
    vertices,
  }));
  return {
    ...physical,
    ground: { ...physical.ground, surfaces },
    collision: {
      positions: surfaces.flatMap((s) => s.vertices.flat()),
      indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
    },
  };
}
