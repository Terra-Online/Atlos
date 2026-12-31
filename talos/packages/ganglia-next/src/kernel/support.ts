import type { CollisionGeometry } from '@opendfieldmap/ganglia-data/geometry';
import { createCollisionWorld, projectPoint } from '@opendfieldmap/ganglia-data/model';
import { distance, trianglesOf, vector } from '@opendfieldmap/ganglia-data/model/placement';
import { supportIntervals } from '@opendfieldmap/ganglia-data/model/support-coverage';

import type { PhysicalInput, Vec3 } from '#@/src/kernel/types.ts';

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec3, b: Vec3) => vector((i) => a[i] - b[i]);
const cross = (a: Vec3, b: Vec3) =>
  vector((i) => a[(i + 1) % 3] * b[(i + 2) % 3] - a[(i + 2) % 3] * b[(i + 1) % 3]);

// A foot rolling around a lip changes height gradually. Step limits apply to
// the actual point of contact, which can be above the bottom of the sphere.
export function contactSurface(feet: Vec3, normal: Vec3, triangle: Vec3[], radius: number) {
  const center: Vec3 = [feet[0], feet[1] + radius, feet[2]];
  const tangent = vector((i) => center[i] - radius * normal[i]);
  if (projectPoint([{ id: '', vertices: triangle }], tangent, { maxVertical: 1e-6 }))
    return tangent[1];
  let nearest = Infinity,
    height = feet[1];
  for (const [i, a] of triangle.entries()) {
    const u = sub(triangle[(i + 1) % 3], a);
    const t = Math.max(0, Math.min(1, dot(sub(center, a), u) / dot(u, u)));
    const q = vector((j) => a[j] + t * u[j]);
    const d = distance(q, center);
    if (d < nearest) {
      nearest = d;
      height = q[1];
    }
  }
  return height;
}

// A continuous slope may change supporting triangles without taking a step.
// Clip the sphere tangent to all three edges and the allowed vertical band.
function faceInterval(
  a: Vec3,
  b: Vec3,
  vertices: Vec3[],
  n: Vec3,
  radius: number,
): [number, number] {
  let lo = 0,
    hi = 1;
  function clip(x: number, y: number) {
    if (x < 0 && y < 0) hi = -1;
    else if (x < 0) lo = Math.max(lo, x / (x - y));
    else if (y < 0) hi = Math.min(hi, x / (x - y));
  }
  const gap = (p: Vec3) => dot(sub(p, vertices[0]), n) + radius * (n[1] - 1);
  const x = gap(a),
    y = gap(b);
  clip(x, y);
  clip(0.01 * n[1] - x, 0.01 * n[1] - y);
  for (const [i, p] of vertices.entries()) {
    const edge = sub(vertices[(i + 1) % 3], p);
    const side = (q: Vec3) =>
      edge[2] * (q[0] - radius * n[0] - p[0]) - edge[0] * (q[2] - radius * n[2] - p[2]) + 1e-10;
    clip(side(a), side(b));
  }
  return [lo, hi];
}

export function mesh(geometry: CollisionGeometry) {
  return { geometry, index: createCollisionWorld(geometry) };
}

export function continuous(
  meshes: ReturnType<typeof mesh>[],
  a: Vec3,
  b: Vec3,
  radius: number,
  maxSlope: number,
  envelope: number,
  facesOnly = false,
) {
  const spans: [number, number][] = [];
  const minUp = Math.cos((maxSlope * Math.PI) / 180);
  for (const { geometry, index } of meshes) {
    const candidates = index.trianglesInBounds!({
      min: [Math.min(a[0], b[0]) - radius, Math.min(a[2], b[2]) - radius],
      max: [Math.max(a[0], b[0]) + radius, Math.max(a[2], b[2]) + radius],
    });
    for (const tri of trianglesOf(geometry, candidates)) {
      const normal = cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]));
      const len = Math.hypot(...normal);
      if (!len || normal[1] < minUp * len) continue;
      const part = facesOnly
        ? [
            faceInterval(
              a,
              b,
              tri,
              vector((i) => normal[i] / len),
              radius,
            ),
          ]
        : supportIntervals(a, b, tri, normal, radius, envelope);
      for (const [lo, hi] of part) {
        if (lo <= 0 && hi >= 1) return true;
        if (lo <= hi) spans.push([lo, hi]);
      }
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let end = 0;
  for (const [lo, hi] of spans) {
    if (lo > end + 1e-8) return false;
    end = Math.max(end, hi);
    if (end >= 1 - 1e-8) return true;
  }
  return false;
}

// Triangle sweeps alone cannot detect a capsule entirely inside a solid box.
export function solids(
  { records, indices, positions }: PhysicalInput['collision'],
  additional: Vec3[][],
) {
  const boxes: { origin: Vec3; axes: Vec3[]; min: Vec3; max: Vec3 }[] = [];
  for (const body of additional)
    boxes.push({
      origin: body[0],
      axes: [1, 2, 4].map((i) => sub(body[i], body[0])),
      min: vector((j) => Math.min(...body.map((p) => p[j]))),
      max: vector((j) => Math.max(...body.map((p) => p[j]))),
    });
  for (const { kind, first, count } of records ?? []) {
    if (kind !== 'box' || count !== 12) continue;
    const ids = [...new Set(indices.slice(3 * first, 3 * first + 36))].sort((a, b) => a - b);
    if (ids.length !== 8) continue;
    const body = [0, 1, 3, 2, 4, 5, 7, 6].map((j) => vector((k) => positions[ids[j] * 3 + k]));
    const axes = [1, 2, 4].map((i) => sub(body[i], body[0]));
    if (
      axes.some(
        (a, i) =>
          Math.hypot(...a) < 1e-6 ||
          axes
            .slice(0, i)
            .some((b) => Math.abs(dot(a, b)) > 1e-6 * Math.hypot(...a) * Math.hypot(...b)),
      )
    )
      continue;
    if (
      body.some(
        (p, bits) =>
          distance(
            p,
            vector((j) => axes.reduce((v, u, i) => (bits & (1 << i) ? v + u[j] : v), body[0][j])),
          ) > 1e-5,
      )
    )
      continue;
    boxes.push({
      origin: body[0],
      axes,
      min: vector((j) => Math.min(...body.map((p) => p[j]))),
      max: vector((j) => Math.max(...body.map((p) => p[j]))),
    });
  }
  return (p: Vec3) =>
    boxes.some(({ origin, axes, min, max }) => {
      if (
        p[0] < min[0] ||
        p[0] > max[0] ||
        p[2] < min[2] ||
        p[2] > max[2] ||
        p[1] < min[1] ||
        p[1] > max[1]
      )
        return false;
      const v = sub(p, origin);
      return axes.every((u) => dot(v, u) > 1e-6 && dot(v, u) < dot(u, u) - 1e-6);
    });
}
