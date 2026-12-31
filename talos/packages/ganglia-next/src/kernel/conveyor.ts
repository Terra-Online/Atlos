import type { Surface } from '@opendfieldmap/ganglia-data';
import { distance, shifted, vector } from '@opendfieldmap/ganglia-data/model/placement';
import { supportIntervals } from '@opendfieldmap/ganglia-data/model/support-coverage';
import type { SweptSupport } from '@opendfieldmap/ganglia-data/physical';

import type { Vec3 } from '#@/src/kernel/types.ts';

export const capsAt = (device: SweptSupport, at: number, body?: number) =>
  device.surfaces.filter((_, i) =>
    device.surfacePoses?.[i]?.some(
      (s) => s.fromPose === at && s.toPose === at && (body === undefined || s.body === body),
    ),
  );

function translated(d: SweptSupport, i: number, j: number, body: number, delta: Vec3) {
  const a = d.poses?.[i],
    b = d.poses?.[j];
  if (
    !a ||
    !b ||
    Math.hypot(...delta) < 1e-9 ||
    distance(shifted(a.min, delta), b.min) > 1e-6 ||
    distance(shifted(a.max, delta), b.max) > 1e-6
  )
    return [];
  const source = capsAt(d, i, body),
    target = capsAt(d, j, body);
  const matches = (s: Surface, t: Surface) =>
    s.vertices.length === t.vertices.length &&
    s.vertices.every((v) => t.vertices.some((w) => distance(shifted(v, delta), w) <= 1e-6)) &&
    t.vertices.every((w) => s.vertices.some((v) => distance(shifted(v, delta), w) <= 1e-6));
  return source.every((s) => target.some((t) => matches(s, t))) &&
    target.every((t) => source.some((s) => matches(s, t)))
    ? source
    : [];
}
export function rigidTranslation(d: SweptSupport, i: number, j: number, body: number, delta: Vec3) {
  const bodies = new Set([body]);
  for (const s of d.surfacePoses?.flat() ?? [])
    if (s.fromPose === s.toPose && (s.fromPose === i || s.fromPose === j)) bodies.add(s.body);
  return [...bodies].every((b) => translated(d, i, j, b, delta).length > 0);
}
type Interval = [number, number];
function union(spans: Interval[]) {
  const result: Interval[] = [];
  for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
    if (lo > hi) continue;
    const last = result.at(-1);
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else result.push([lo, hi]);
  }
  return result;
}

// Solve for a single pose fraction over the whole walk. A swept face alone
// would let the player change conveyor phase for free at every step.
export function intermediate(
  devices: SweptSupport[],
  points: Vec3[],
  radius: number,
  slope: number,
  check: (face: Surface) => boolean,
) {
  const up = Math.cos((slope * Math.PI) / 180);
  for (const d of devices) {
    if (d.family !== 'conveyor') continue;
    for (const { fromPose: i, toPose: j, body, from, to } of d.transfers) {
      if (i === undefined || j === undefined || body === undefined) continue;
      const delta = vector((k) => to[k] - from[k]);
      for (const face of translated(d, i, j, body, delta)) {
        const [p, ...rest] = face.vertices;
        const triangles = rest.slice(1).flatMap((r, n) => {
          const q = rest[n],
            u = vector((k) => q[k] - p[k]),
            v = vector((k) => r[k] - p[k]);
          const normal = vector(
            (k) => u[(k + 1) % 3] * v[(k + 2) % 3] - u[(k + 2) % 3] * v[(k + 1) % 3],
          );
          return normal[1] > 0 && normal[1] >= Math.hypot(...normal) * up
            ? [{ points: [p, q, r], normal }]
            : [];
        });
        let feasible: Interval[] = [[0, 1]];
        for (const point of points) {
          const relative = vector((k) => point[k] - delta[k]);
          const intervals = union(
            triangles.flatMap((t) =>
              supportIntervals(point, relative, t.points, t.normal, radius, 0.02),
            ),
          );
          feasible = union(
            feasible.flatMap(([a, b]) =>
              intervals.map(([x, y]): Interval => [Math.max(a, x), Math.min(b, y)]),
            ),
          );
          if (!feasible.length) break;
        }
        for (const [a, b] of feasible) {
          const t = (a + b) / 2,
            offset = vector((k) => delta[k] * t);
          if (!check({ ...face, vertices: face.vertices.map((v) => shifted(v, offset)) })) continue;
          const pose = d.poses![i];
          return {
            device: d.id,
            family: d.family,
            min: shifted(pose.min, offset),
            max: shifted(pose.max, offset),
            role: 'use' as const,
          };
        }
      }
    }
  }
}
