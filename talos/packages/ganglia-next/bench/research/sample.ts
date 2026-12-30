import { digest } from '#@/bench/io.ts';
import type { PhysicalInput, Vec3 } from '#@/src/kernel/types.ts';

export function random(seed: string) {
  let state = parseInt(digest(seed).slice(0, 8), 16);
  return () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 2 ** 32;
}
export function shuffle<T>(values: readonly T[], next: () => number) {
  const result = values.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
export function nearby(input: PhysicalInput, center: Vec3, radius: number) {
  const sites: Vec3[] = [];
  for (const { vertices } of input.ground.surfaces) {
    const p: Vec3 = [0, 0, 0];
    for (const v of vertices) for (let j = 0; j < 3; j++) p[j] += v[j] / vertices.length;
    if (
      Math.hypot(p[0] - center[0], p[2] - center[2]) <= radius &&
      p[1] <= center[1] + 4 &&
      p[1] >= center[1] - 24
    )
      sites.push(p);
  }
  return sites;
}
export const near = ([x, , z]: Vec3, r: number) => ({
  min: [x - r, z - r] as [number, number],
  max: [x + r, z + r] as [number, number],
});
