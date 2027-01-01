import type { Vec3 } from '#@/src/geometry.ts';
import type { MovementMode } from '#@/src/movement.ts';
import type { Route } from '#@/src/route.ts';
export { sampleRoute } from '3d-data-builder/ganglia/model/sample';

/** Sample the timed movement after the selected arrival has completed. Entry/teleport
 * overhead stays in route.arrivalCost; no flight is drawn from the player's old position.
 * This interpolates supplied trajectory samples, not a newly fitted parabola or spline.
 */
export function sampleJourney(
  route: Extract<Route, { status: 'complete' }>,
  seconds: number,
): { position: Vec3; mode: MovementMode | 'complete'; connection?: string } {
  if (route.status !== 'complete' || !Number.isFinite(seconds))
    throw new Error('Invalid journey sample');
  let remaining = Math.max(0, seconds);
  for (const segment of route.segments) {
    const duration = segment.times.at(-1)!;
    if (remaining < duration) {
      for (let i = 1; i < segment.times.length; i++) {
        if (remaining < segment.times[i]) {
          const fraction =
            (remaining - segment.times[i - 1]) / (segment.times[i] - segment.times[i - 1]);
          return {
            mode: segment.mode,
            position: [
              segment.points[i - 1][0] +
                (segment.points[i][0] - segment.points[i - 1][0]) * fraction,
              segment.points[i - 1][1] +
                (segment.points[i][1] - segment.points[i - 1][1]) * fraction,
              segment.points[i - 1][2] +
                (segment.points[i][2] - segment.points[i - 1][2]) * fraction,
            ] satisfies Vec3,
            ...(segment.connection === undefined ? {} : { connection: segment.connection }),
          };
        }
      }
    }
    remaining -= duration;
  }
  return { mode: 'complete', position: [...route.points.at(-1)!] };
}
