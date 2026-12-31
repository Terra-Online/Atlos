import type { Surface } from '@opendfieldmap/ganglia-data';
import type { Capsule } from '@opendfieldmap/ganglia-data/collision';
import { createWallChecker, projectPoint } from '@opendfieldmap/ganglia-data/model';
import { distance, trianglesOf, vector } from '@opendfieldmap/ganglia-data/model/placement';

import { coverage } from '#@/src/kernel/coverage.ts';
import { Failure, reject } from '#@/src/kernel/failure.ts';
import { contactSurface, continuous, mesh, solids } from '#@/src/kernel/support.ts';
import type { GroundArrival, PhysicalInput, Vec3 } from '#@/src/kernel/types.ts';

export const clearance = 0.005;
const interpolate = (a: Vec3, b: Vec3, t: number) => vector((i) => a[i] + (b[i] - a[i]) * t);
export function tessellate(surfaces: Surface[]) {
  const positions: number[] = [],
    indices: number[] = [];
  for (const { vertices } of surfaces) {
    const start = positions.length / 3;
    for (const p of vertices) positions.push(...p);
    for (let j = 2; j < vertices.length; j++) indices.push(start, start + j - 1, start + j);
  }
  return mesh({ positions, indices });
}
type Floor = { feet: Vec3; surface: number };
export type Terrain = ReturnType<typeof terrain>;

export function terrain(input: PhysicalInput, boxes: Vec3[][] = []) {
  const { ground, movement, collision } = input;
  const { profile, maxVertical } = ground.options;
  const { radius } = profile;
  const envelope = Math.max(0.02, (ground.build?.cellHeight ?? 0.1) * 3 + 0.01);
  const check = coverage(ground);
  const obstacles = mesh(collision);
  const inside = solids(collision, boxes);
  const walls = createWallChecker(input.roundedWalls ?? ground.options.walls, profile);
  const moving = input.devices?.movingSupports ?? [];
  const movingMesh = tessellate(moving.filter((s) => !s.circular).flatMap((s) => s.surfaces));
  const rims = moving.filter((s) => s.circular).flatMap((s) => s.surfaces);
  const navigationOnly =
    !ground.tiles &&
    !collision.indices.length &&
    !moving.length &&
    !input.devices?.followingSupports?.length;
  const supports = [obstacles, movingMesh];
  const rimMesh = rims.length ? tessellate(rims) : undefined;
  if (rimMesh) supports.push(rimMesh);
  function sweepCapsule(a: Vec3, b: Vec3, body: Capsule) {
    const extra = body.inflation ?? 0;
    check(a, b, body.radius + extra);
    if (
      walls(a, b, extra) ||
      [a, b].some((p) => [radius, body.height - radius].some((y) => inside([p[0], p[1] + y, p[2]])))
    )
      return { triangle: -1, distance: 0 };
    return obstacles.index.sweepCapsule(a, b, body);
  }
  const blocked = (a: Vec3, b: Vec3) => sweepCapsule(a, b, profile) !== null;
  const options = { radius, maxSlope: movement.maxSlope };
  const groundAt: typeof obstacles.index.groundAt = (p, settings) => {
    check(p, p, settings.radius ?? 0);
    const fixed = obstacles.index.groundAt(p, settings);
    const mobile = movingMesh.index.groundAt(p, settings);
    if (!mobile) return fixed;
    return !fixed || mobile.position[1] > fixed.position[1] ? mobile : fixed;
  };
  function support(p: Vec3, up = envelope, down = envelope): Floor | undefined {
    if (navigationOnly) {
      const feet = projectPoint(ground.surfaces, p, { maxVertical: Math.max(up, down) })?.position;
      return feet && { feet, surface: feet[1] };
    }
    if (rims.length) {
      const rim = projectPoint(rims, p, { maxVertical: 0.02 })?.position;
      if (rim && p[1] >= rim[1] - 1e-6) {
        return {
          feet: p[1] - rim[1] >= clearance - 1e-6 ? p : [p[0], rim[1] + 0.01, p[2]],
          surface: rim[1],
        };
      }
    }
    const settings = { ...options, maxUp: up, maxDown: down };
    const fixed = obstacles.index.groundAt(p, settings);
    const mobile = movingMesh.index.groundAt(p, settings);
    // A phase-free platform can be at the requested contact even if a
    // different pose in its swept surface is above it.
    const pose = movingMesh.index.groundAt(p, { ...options, maxUp: 1e-6, maxDown: 0.01 + 1e-6 });
    const useMoving = pose || (mobile && (!fixed || mobile.position[1] > fixed.position[1]));
    const hit = useMoving ? (pose ?? mobile) : fixed;
    if (!hit) return;
    const y = hit.position[1],
      gap = p[1] - y;
    const feet: Vec3 =
      gap <= 0.01 + 1e-6 && gap >= -1e-6 && (gap > 1e-6 || useMoving)
        ? p
        : [p[0], y + clearance, p[2]];
    const geometry = useMoving ? movingMesh.geometry : collision;
    const surface = contactSurface(
      hit.position,
      hit.normal,
      trianglesOf(geometry, [hit.triangle])[0],
      radius,
    );
    return { feet, surface };
  }
  function contact(p: Vec3): Floor {
    check(p, p);
    const hit = support(p) ?? reject('support');
    if (blocked(hit.feet, hit.feet)) reject('collision');
    return hit;
  }
  function project(p: Vec3, limit = maxVertical) {
    check(p, p);
    let floor = support(p);
    if (!floor || Math.abs(floor.feet[1] - p[1]) > limit + 1e-6) {
      floor = support(p, Math.max(0, limit - clearance), limit + clearance);
    }
    if (!floor || Math.abs(floor.feet[1] - p[1]) > limit + 1e-6) {
      const nav = projectPoint(ground.surfaces, p, { maxVertical: limit });
      if (!nav) reject('support');
      floor = support(nav.position);
    }
    if (!floor || Math.abs(floor.feet[1] - p[1]) > limit + 1e-6) reject('support');
    if (blocked(floor.feet, floor.feet)) reject('collision');
    return floor.feet;
  }
  function arrival(start: GroundArrival) {
    const p = start.position;
    if (start.state !== 'available' || start.cost < 0 || !Number.isFinite(start.cost))
      reject('start');
    check(p, p);
    const [min, max] = start.groundRange ?? [
      p[1] - Math.max(0.5, movement.stepDown + (ground.build?.cellHeight ?? 0)),
      p[1] + 0.5,
    ];
    if (min > max) reject('start');
    let failure = 'support';
    if (!start.groundRange) {
      try {
        return project(p, Math.min(maxVertical, 0.5));
      } catch (e) {
        if (!(e instanceof Failure) || e.status !== 'rejected') throw e;
        failure = e.message;
      }
    }
    const options = { maxVertical: Math.max(Math.abs(min - p[1]), Math.abs(max - p[1])) };
    let nav = projectPoint(ground.surfaces, p, options)?.position;
    // A nearer storey outside an asymmetric teleport volume cannot mask its floor.
    if (nav && (nav[1] < min || nav[1] > max)) {
      nav = undefined;
      for (const surface of ground.surfaces) {
        const hit = projectPoint([surface], p, options)?.position;
        if (
          hit &&
          hit[1] >= min &&
          hit[1] <= max &&
          (!nav || Math.abs(p[1] - hit[1]) < Math.abs(p[1] - nav[1]))
        )
          nav = hit;
      }
    }
    if (!nav) reject(failure);
    const floor = support([p[0], nav[1] + clearance, p[2]]);
    if (
      !floor ||
      floor.surface < min - 1e-6 ||
      floor.surface > max + 1e-6 ||
      (failure === 'collision' && floor.surface <= p[1] + 1e-6) ||
      (!start.groundRange && floor.feet[1] > max + 1e-6)
    )
      reject(failure);
    if (blocked(floor.feet, floor.feet)) reject('collision');
    return floor.feet;
  }
  function standing(p: Vec3) {
    try {
      return contact(p).feet;
    } catch (error) {
      if (error instanceof Failure && error.status === 'rejected') return null;
      throw error;
    }
  }
  function landing(p: Vec3) {
    const feet = contact(p).feet;
    return distance(feet, p) <= 0.025 ? feet : reject('support');
  }
  const allowed = (rise: number) =>
    rise <= movement.stepUp + 1e-6 && -rise <= movement.stepDown + 1e-6;
  const span = (a: Vec3, b: Vec3, faces = false) =>
    continuous(supports, a, b, radius, movement.maxSlope, envelope, faces);
  function joined(a: Vec3, b: Vec3): boolean {
    if (span(a, b, true)) return true;
    if (Math.hypot(b[0] - a[0], b[2] - a[2]) <= clearance) return false;
    const m = standing(interpolate(a, b, 0.5));
    return !!m && joined(a, m) && joined(m, b);
  }
  function walk(a: Vec3, target: Vec3) {
    const end = contact(target),
      b = end.feet;
    if (Math.hypot(b[0] - a[0], b[2] - a[2]) < 1e-9 && Math.abs(a[1] - b[1]) > 1e-7) reject('step');
    if (!navigationOnly && span(a, b, true)) {
      try {
        if (!blocked(a, b)) return [a, b];
      } catch (e) {
        if (!(e instanceof Failure) || e.status !== 'missing') throw e;
      }
    }
    const points = [a];
    const count = Math.max(1, Math.ceil(distance(a, b) / Math.max(0.025, radius / 4)));
    let prev = contact(a);
    for (let i = 1; i <= count; i++) {
      const next = i === count ? end : contact(interpolate(a, b, i / count));
      const { feet } = next;
      if (!allowed(next.surface - prev.surface) && !joined(prev.feet, feet)) reject('step');
      if (blocked(prev.feet, feet)) {
        const rise = feet[1] - prev.feet[1];
        if (!allowed(rise)) reject('step');
        const corner: Vec3 =
          rise > 0 ? [prev.feet[0], feet[1], prev.feet[2]] : [feet[0], prev.feet[1], feet[2]];
        if (Math.abs(rise) <= 1e-6 || blocked(prev.feet, corner) || blocked(corner, feet))
          reject('collision');
        points.push(corner);
      }
      while (points.length > 1) {
        const x = points.at(-2)!,
          y = points.at(-1)!;
        if (distance(x, y) + distance(y, feet) - distance(x, feet) >= 1e-10) break;
        points.pop();
      }
      points.push(feet);
      prev = next;
    }
    if (!navigationOnly && !span(a, b)) reject('support');
    return points;
  }
  return {
    input,
    check,
    obstacles,
    rimMesh,
    contact,
    project,
    arrival,
    landing,
    standing,
    walk,
    world: { groundAt, sweepCapsule },
    blocked,
  };
}
