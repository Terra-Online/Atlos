import {
  corners,
  distance,
  flatCuboid,
  joinedGeometry,
  footprintOf,
  flatSupport,
  blockedBody,
  trianglesOf,
  overlaps,
  roofContains,
  shifted,
  vector,
} from '@opendfieldmap/ganglia-data/model/placement';
import { supportBounds } from '@opendfieldmap/ganglia-data/model/supports';
import type { FollowingSupport, PoseBounds } from '@opendfieldmap/ganglia-data/physical';

import { coverage } from '#@/src/kernel/coverage.ts';
import { Failure, reject } from '#@/src/kernel/failure.ts';
import { terrain } from '#@/src/kernel/ground.ts';
import { mesh } from '#@/src/kernel/support.ts';
import type { PhysicalInput, Plan, Execution, Vec3 } from '#@/src/kernel/types.ts';

// A placement can clear a path without supporting the player. Display only
// roofs touched by grounded samples in the validated layout. The native
// receipts separately bind moving devices to their selected poses.
export function recordUsedBoxes(
  outcome: Extract<Execution, { status: 'valid' }>,
  supports: FollowingSupport[],
) {
  const points = [outcome.arrival.position];
  for (const segment of outcome.segments)
    if (segment.mode === 'walk') points.push(...segment.points);
  for (const step of outcome.steps) if (step.contact === 'ground') points.push(step.position);
  for (const { device, position } of outcome.placements) {
    const source = supports.find((box) => box.id === device);
    if (!source) continue;
    const delta = vector((axis) => position[axis] - source.spawn[axis]);
    const bodies = source.bodies.map((body) => body.map((point) => shifted(point, delta)));
    if (
      bodies.some((body) => {
        const height = Math.max(...body.map((point) => point[1]));
        return points.some(
          (point) => Math.abs(point[1] - height) <= 0.02 && roofContains(body, point),
        );
      })
    )
      outcome.supportBoxes.push({
        device,
        family: 'following-box',
        role: 'use',
        ...supportBounds(bodies),
      });
  }
}

export function layouts(input: PhysicalInput) {
  const following = input.devices?.followingSupports ?? [];
  if (!following.length) {
    const world = terrain(input);
    return (placements: Plan['placements'] = []) =>
      placements.length ? reject('placement') : world;
  }
  // Static spawn layouts need no separate placement index. Local search
  // can test many windows without ever moving a box.
  let original: ReturnType<typeof mesh> | undefined;
  const check = coverage(input.ground);
  function select(body: Vec3[]) {
    const { min, max } = supportBounds([body]);
    try {
      check(min, max, 0);
    } catch (e) {
      if (e instanceof Failure) reject('placement');
      throw e;
    }
    original ??= mesh(input.collision);
    const ids = original.index.trianglesInBounds!({
      min: [min[0] - 1e-5, min[2] - 1e-5],
      max: [max[0] + 1e-5, max[2] + 1e-5],
    });
    const faces = trianglesOf(input.collision, ids);
    if (blockedBody(body, min[1], faces)) reject('placement');
    return faces;
  }
  function build(placements: NonNullable<Plan['placements']>) {
    const known = new Set(following.map((s) => s.id));
    if (
      known.size !== following.length ||
      following.some(
        (s) =>
          s.assumption !== 'placement-within-activity-range' ||
          s.maxDistance < 0 ||
          !s.bodies.length,
      )
    )
      throw new Failure('placement-facts', 'missing');
    if (
      placements.some((p) => !known.has(p.device)) ||
      new Set(placements.map((p) => p.device)).size !== placements.length
    )
      reject('placement');
    const solids: { id: string; bounds: PoseBounds; selected: boolean }[] = [];
    const bodies: Vec3[][] = [];
    const walls = [...(input.roundedWalls ?? input.ground.options.walls)];
    for (const support of following) {
      const selected = placements.find((p) => p.device === support.id);
      if (selected && support.geometryKind !== 'box')
        throw new Failure('placement-shape', 'unsupported');
      const position = selected?.position ?? support.spawn;
      if (distance(position, support.spawn) > support.maxDistance + 1e-5) reject('placement');
      const delta = vector((i) => position[i] - support.spawn[i]);
      for (const source of support.bodies) {
        const supported = support.geometryKind === 'box' && flatCuboid(source);
        if (!supported && selected) reject('placement');
        const body = supported
          ? source.map((p) => shifted(p, delta))
          : corners(supportBounds([source]));
        const bounds = supportBounds([body]);
        for (const other of solids) {
          if (
            (selected || other.selected) &&
            other.id !== support.id &&
            [0, 1, 2].every(
              (k) =>
                Math.min(other.bounds.max[k], bounds.max[k]) -
                  Math.max(other.bounds.min[k], bounds.min[k]) >
                1e-5,
            )
          )
            reject('placement');
        }
        solids.push({ id: support.id, bounds, selected: !!selected });
        if (!supported) {
          walls.push({ ...bounds, state: 'active' });
          continue;
        }
        if (selected) {
          const height = bounds.min[1];
          if (
            walls.some((w) => w.state !== 'inactive' && overlaps(bounds, w)) ||
            !flatSupport(footprintOf(body, height), height, select(body))
          )
            reject('placement');
          if (Math.hypot(...delta) > 1e-5) select(source);
        }
        bodies.push(body);
      }
    }
    // Preserve the order of source triangle records. Box vertices supplied to
    // joinedGeometry use binary corner order, unlike the static export.
    const collision = joinedGeometry(input.collision, bodies);
    return terrain(
      {
        ...input,
        roundedWalls: walls,
        collision: { ...collision, records: input.collision.records },
      },
      bodies,
    );
  }
  let last: { key: string; world: ReturnType<typeof terrain> } | undefined;
  return (placements: Plan['placements'] = []) => {
    const key = JSON.stringify(placements);
    if (last?.key !== key) last = { key, world: build(placements) };
    return last.world;
  };
}
