import type { Vec3 } from '../geometry.ts';

const distance = (a: Vec3, b: Vec3) => Math.hypot(...a.map((v, i) => v - b[i]));
const finitePoint = (p: unknown): p is Vec3 =>
  Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);

/** Arc-length animation stays on the verified polyline; it never rounds through walls. */
export function sampleRoute(points: Vec3[], meters: number): Vec3 {
  if (!points.length || !points.every(finitePoint) || !Number.isFinite(meters))
    throw new Error('Invalid route sample');
  let remaining = Math.max(0, meters);
  for (let i = 1; i < points.length; i++) {
    const length = distance(points[i - 1], points[i]);
    if (length > 0 && remaining < length)
      return [
        points[i - 1][0] + ((points[i][0] - points[i - 1][0]) * remaining) / length,
        points[i - 1][1] + ((points[i][1] - points[i - 1][1]) * remaining) / length,
        points[i - 1][2] + ((points[i][2] - points[i - 1][2]) * remaining) / length,
      ] satisfies Vec3;
    remaining -= length;
  }
  return [...points.at(-1)!];
}
