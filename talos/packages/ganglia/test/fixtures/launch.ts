import type { Surface } from '#@/src/geometry.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

export function launchScene(
  free: boolean,
  aim: [number, number, number],
  upperY: number,
  upperX: number,
  originX = -1,
) {
  const surfaces: Surface[] = [
    {
      id: 'lower',
      vertices: [
        [originX - 4, 0, -2],
        [originX + 1, 0, -2],
        [originX + 1, 0, 2],
        [originX - 4, 0, 2],
      ],
    },
    {
      id: 'upper',
      vertices: [
        [upperX, upperY, -2],
        [upperX + 8, upperY, -2],
        [upperX + 8, upperY, 2],
        [upperX, upperY, 2],
      ],
    },
  ];
  const triangles = surfaces.flatMap(({ vertices: v }) => [v[0], v[2], v[1], v[0], v[3], v[2]]);
  return {
    ...physical,
    ground: { ...physical.ground, surfaces },
    collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
    devices: {
      devices: [
        {
          id: 'pad',
          kind: 'launch',
          position: [originX, 0, 0] as [number, number, number],
          goal: {
            position: [originX, 0, 0] as [number, number, number],
            interaction: { radius: 0.4 },
          },
          seeds: [[originX, 0, 0] as [number, number, number]],
          unitScale: true,
          resolved: true,
          fixedLaunch: !free,
          freeLaunch: free,
          aim,
          height: 10,
          aimClearance: 1,
          speed: Number.NaN,
          overhead: Number.NaN,
          duration: null,
          boostMultiplier: 1,
        },
      ],
      ropes: [],
    },
  };
}
