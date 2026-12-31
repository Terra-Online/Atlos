import { projectPoint } from '@opendfieldmap/ganglia-data/model';
import {
  vector,
  shifted,
  distance,
  trianglesOf,
} from '@opendfieldmap/ganglia-data/model/placement';
import type { SweptSupport, PoseBounds } from '@opendfieldmap/ganglia-data/physical';

import { capsAt as surfaces, rigidTranslation, intermediate } from '#@/src/kernel/conveyor.ts';
import { reject, Failure } from '#@/src/kernel/failure.ts';
import { tessellate, type Terrain } from '#@/src/kernel/ground.ts';
import { continuous } from '#@/src/kernel/support.ts';
import type { Vec3, Segment, Execution } from '#@/src/kernel/types.ts';

type Receipts = Extract<Execution, { status: 'valid' }>['supportBoxes'];
type Pose = { device: SweptSupport; at: number; mesh: ReturnType<typeof tessellate> };
const minus = (p: Vec3, b: Vec3) => vector((i) => p[i] - b[i]);
const dot = (p: Vec3, b: Vec3) => p.reduce((s, x, i) => s + x * b[i], 0);
function missing(reason: string): never {
  throw new Failure(reason, 'missing');
}
function ride(facts: SweptSupport[], id: string) {
  const match =
    /^moving-ride\/(.+)\/(\d+)(?:\/lane(\d+))?(\/partial)?(\/reverse)?$/.exec(id) ?? reject('ride');
  const found = facts.filter((d) => d.id === match[1]);
  if (found.length > 1) missing('device-facts');
  const device = found[0] ?? reject('device');
  const transfer = device.transfers[Number(match[2])] ?? reject('ride');
  const reverse = !!match[5];
  const lane = match[3] === undefined ? undefined : Number(match[3]);
  const board = reverse ? transfer.toPose : transfer.fromPose;
  const leave = reverse ? transfer.fromPose : transfer.toPose;
  return { device, transfer, lane, reverse, board, leave, partial: !!match[4] };
}
type Ride = ReturnType<typeof ride>;
// A swept surface can cover the same XZ at several heights. Riding
// fixes the pose, so choose the spherical contact nearest its source point.
// An ordinary ground query would prefer the highest walkable contact.
const transferMeshes = new WeakMap<SweptSupport, ReturnType<typeof tessellate>>();
function transferFeet(world: Terrain, device: SweptSupport, p: Vec3) {
  let mesh = transferMeshes.get(device);
  if (!mesh) {
    mesh = tessellate(device.surfaces);
    transferMeshes.set(device, mesh);
  }
  const tolerance = Math.max(0.02, (world.input.ground.build?.cellHeight ?? 0.1) * 3 + 0.01);
  const { radius } = world.input.ground.options.profile;
  const options = {
    radius,
    maxSlope: world.input.movement.maxSlope,
    maxDown: tolerance,
    maxUp: tolerance,
  };
  const near = mesh.index.groundAt(p, { ...options, maxDown: 0.01 + 1e-6, maxUp: 1e-6 });
  if (near && Math.abs(near.position[1] - p[1]) <= 1e-6) return p;
  const ids = mesh.index.trianglesInBounds!({
    min: [p[0] - radius, p[2] - radius],
    max: [p[0] + radius, p[2] + radius],
  });
  let y = Infinity;
  for (const vertices of trianglesOf(mesh.geometry, ids)) {
    const hit = tessellate([{ id: 'face', vertices }]).index.groundAt(p, options);
    if (hit && Math.abs(hit.position[1] - p[1]) < Math.abs(y - p[1])) y = hit.position[1];
  }
  if (!Number.isFinite(y)) reject('ride-clearance');
  return p[1] - y >= -1e-6 && p[1] - y <= 0.01 + 1e-6 ? p : ([p[0], y + 0.005, p[2]] as Vec3);
}

function path(world: Terrain, { device, transfer, lane, reverse }: Ride) {
  const { circular } = device;
  const { from, to } = transfer;
  let length = distance(from, to);
  let a: Vec3, b: Vec3;
  if (circular) {
    const { center, axis, radius, halfWidth, sagitta } = circular;
    if (
      lane === undefined ||
      lane > 4 ||
      length > 2 * radius ||
      length <= 1e-9 ||
      [from, to].some(
        (p) =>
          Math.abs(dot(minus(p, center), axis)) > 1e-5 ||
          Math.abs(distance(p, center) - radius) > 1e-5,
      )
    )
      reject('ride-clearance');
    const angle = 2 * Math.asin(length / (2 * radius));
    if (radius * (1 - Math.cos(angle / 2)) > sagitta + 1e-8) reject('ride-clearance');
    length = radius * angle;
    const offset = vector((i) => axis[i] * (lane / 2 - 1) * halfWidth + (i === 1 ? 0.01 : 0));
    a = shifted(from, offset);
    b = shifted(to, offset);
  } else {
    if (lane !== undefined) reject('ride-clearance');
    a = transferFeet(world, device, from);
    b = transferFeet(world, device, to);
  }
  if (
    !length ||
    world.world.sweepCapsule(a, b, {
      ...world.input.ground.options.profile,
      inflation: circular?.sagitta,
    })
  )
    reject('ride-clearance');
  return { start: reverse ? b : a, end: reverse ? a : b, length };
}

export function rideEndpoints(world: Terrain, connection: string): [Vec3, Vec3] | null {
  try {
    const info = ride(world.input.devices?.movingSupports ?? [], connection);
    if (info.partial) return null;
    const { start, end } = path(world, info);
    return [start, end];
  } catch (e) {
    if (e instanceof Failure) return null;
    throw e;
  }
}

const poses = new WeakMap<SweptSupport, Map<number, Pose>>();
function cap(device: SweptSupport, at: number) {
  let map = poses.get(device);
  if (!map) {
    map = new Map();
    poses.set(device, map);
  }
  let pose = map.get(at);
  if (!pose) {
    pose = { device, at, mesh: tessellate(surfaces(device, at)) };
    map.set(at, pose);
  }
  return pose;
}
// Track compatible poses until a static contact or flight frees the player.
// A swept hull can suggest a connection but it cannot prove a boarding.
export function carriers(world: Terrain) {
  const facts = world.input.devices?.movingSupports ?? [];
  const { radius } = world.input.ground.options.profile;
  const { maxSlope } = world.input.movement;
  const supported = (m: Pose['mesh'], p: Vec3) =>
    !!m.index.groundAt(p, { maxUp: 0.02, maxDown: 0.03, maxSlope, radius });
  const envelope = Math.max(0.02, (world.input.ground.build?.cellHeight ?? 0.1) * 3 + 0.01);
  const fixedMeshes = [world.obstacles];
  if (world.rimMesh) fixedMeshes.push(world.rimMesh);
  function span(meshes: typeof fixedMeshes, a: Vec3, b: Vec3) {
    if (continuous(meshes, a, b, radius, maxSlope, 0.02, true)) return true;
    if (!continuous(meshes, a, b, radius, maxSlope, 0.02)) return false;
    const steps = Math.max(2, Math.ceil(distance(a, b) / Math.max(0.025, radius / 8)));
    for (let i = 0; i <= steps; i++) {
      const p = vector((k) => a[k] + ((b[k] - a[k]) * i) / steps);
      if (!meshes.some((m) => supported(m, p))) return false;
    }
    return true;
  }
  const fixed = (p: Vec3) => span(fixedMeshes, p, p);
  function* nearby(points: Vec3[]) {
    const lo = vector(
      (k) => points.reduce((m, p) => Math.min(m, p[k]), Infinity) - radius - envelope,
    );
    const hi = vector(
      (k) => points.reduce((m, p) => Math.max(m, p[k]), -Infinity) + radius + envelope,
    );
    for (const d of facts)
      if (!d.circular)
        for (const [i, b] of (d.poses ?? []).entries()) {
          if (lo.every((v, k) => b.max[k] >= v && b.min[k] <= hi[k])) yield cap(d, i);
        }
  }
  const use = (d: SweptSupport, pose: PoseBounds, role: 'use' | 'board' | 'leave') => ({
    device: d.id,
    family: d.family,
    ...pose,
    role,
  });
  let states = new Map<Pose | undefined, Pose[]>([[undefined, []]]);
  const receipts: Receipts = [],
    rides: Receipts = [],
    isolatedUses: Receipts = [];
  const firstState = () => states.get(undefined) ?? states.values().next().value!;
  const chords: Vec3[][] = [];
  let translated: Receipts[number] | undefined;
  function conveyor(lines: Vec3[][]) {
    return intermediate(facts, lines.flat(), radius, maxSlope, (face) => {
      const meshes = [...fixedMeshes, tessellate([face])];
      return lines.every((points) => points.slice(1).every((p, i) => span(meshes, points[i], p)));
    });
  }
  function onFoot(segment: Segment) {
    if (!facts.length) return;
    const points = segment.points;
    chords.push(points);
    if (translated) {
      translated = conveyor(chords) ?? reject('contact');
      return;
    }
    const fits = (pose?: Pose) => {
      const meshes = pose ? [...fixedMeshes, pose.mesh] : fixedMeshes;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1],
          b = points[i],
          c = points[i + 1];
        const corner =
          c &&
          ((a[0] === b[0] && a[2] === b[2] && a[1] < b[1] && c[1] === b[1]) ||
            (b[0] === c[0] && b[2] === c[2] && b[1] > c[1] && a[1] === b[1]));
        const end = corner ? points[++i] : b;
        if (!corner && span(meshes, a, b)) continue;
        if (
          (!corner &&
            Math.hypot(a[0] - end[0], a[2] - end[2]) > Math.max(0.025, radius / 4) + 1e-9) ||
          !span(meshes, a, a) ||
          !span(meshes, end, end) ||
          !continuous(meshes, a, end, radius, maxSlope, envelope)
        )
          return false;
      }
      return true;
    };
    if (fits()) {
      states = new Map([[undefined, firstState()]]);
      return;
    }
    const next = new Map<Pose | undefined, Pose[]>();
    const free = fixed(points[0]),
      end = fixed(points.at(-1)!);
    for (const pose of nearby(points)) {
      const prev = free ? firstState() : (states.get(undefined) ?? states.get(pose));
      const key = end ? undefined : pose;
      if (prev && !next.has(key) && fits(pose)) next.set(key, [...prev, pose]);
    }
    if (!next.size) {
      if (rides.length || segment.mode !== 'walk') reject('contact');
      translated = conveyor(chords) ?? reject('contact');
      return;
    }
    states = next;
  }
  function board(connection: string, from: Vec3, to: Vec3): Segment {
    if (translated) reject('contact');
    if (!world.input.devices) missing('device-facts');
    const r = ride(facts, connection);
    const { device: d, transfer: t } = r;
    if (d.assumption !== 'phase-free-swept-support') throw new Failure('ride-model', 'unsupported');
    if (d.family === 'waterwheel' && !d.circular) missing('ride-shape');
    const i = r.board ?? missing('ride-pose'),
      j = r.leave ?? missing('ride-pose');
    const first = d.poses?.[i] ?? missing('ride-pose'),
      last = d.poses?.[j] ?? missing('ride-pose');
    if (i === j) reject('ride-pose');
    if (!t.speed || t.speed < 0) missing('ride-speed');
    const pose = cap(d, i);
    let length: number,
      offset: Vec3 = [0, 0, 0];
    if (r.partial) {
      if (d.circular || r.lane !== undefined || d.family === 'seesaw')
        throw new Failure('partial-ride', 'unsupported');
      const body = t.body ?? missing('ride-body');
      const delta = r.reverse ? minus(t.from, t.to) : minus(t.to, t.from);
      if (!rigidTranslation(d, i, j, body, delta)) missing('ride-translation');
      offset = minus(delta, minus(to, from));
      const phase = dot(offset, delta) / dot(delta, delta);
      if (
        !(phase > 0 && phase < 1) ||
        distance(
          offset,
          vector((k) => phase * delta[k]),
        ) > 1e-6
      )
        reject('ride-endpoint');
      if (!fixed(from)) reject('ride-contact');
      if (world.blocked(from, to)) reject('ride-clearance');
      length = distance(from, to);
    } else {
      const full = path(world, r);
      if (distance(from, full.start) > 1e-6 || distance(to, full.end) > 1e-6)
        reject('ride-endpoint');
      length = full.length;
    }
    if (!d.surfacePoses?.length) missing('ride-pose');
    const bodies = new Set(
      d.surfacePoses
        .flat()
        .filter((s) => s.fromPose === i && s.toPose === i)
        .map((s) => s.body),
    );
    const matches = [...bodies].filter((body) => {
      if (t.body !== undefined && t.body !== body) return false;
      const on = (at: number, p: Vec3) => {
        const faces = surfaces(d, at, body);
        return d.circular
          ? !!projectPoint(faces, [p[0], p[1] - 0.01, p[2]], { maxVertical: 1e-6 })
          : supported(tessellate(faces), p);
      };
      return on(i, minus(from, offset)) && ((!r.partial && !d.circular && fixed(to)) || on(j, to));
    });
    if (!matches.length) reject('ride-contact');
    if (matches.length > 1) missing('ride-body');
    if (
      !r.partial &&
      d.family === 'conveyor' &&
      !rigidTranslation(d, i, j, matches[0], r.reverse ? minus(t.from, t.to) : minus(t.to, t.from))
    )
      missing('ride-translation');
    const prev =
      states.get(undefined) ?? (!r.partial ? states.get(pose) : undefined) ?? reject('contact');
    rides.push(
      use(d, { min: shifted(first.min, offset), max: shifted(first.max, offset) }, 'board'),
      use(d, last, 'leave'),
    );
    states = new Map([[d.circular || fixed(to) ? undefined : cap(d, j), prev]]);
    return {
      mode: 'rope',
      traversal: 'moving-support',
      connection,
      points: [from, to],
      times: [0, length / t.speed!],
    };
  }
  function isolated(point: Vec3) {
    if (!facts.length || fixed(point)) return;
    for (const pose of nearby([point])) {
      if (span([...fixedMeshes, pose.mesh], point, point)) {
        isolatedUses.push(use(pose.device, pose.device.poses![pose.at], 'use'));
        return;
      }
    }
    const belt = conveyor([[point, point]]);
    if (belt) {
      isolatedUses.push(belt);
      return;
    }
    reject('contact');
  }
  function release() {
    // A continuous contact episode reports its unique supporting poses in
    // source order, then all board/leave events in traversal order.
    chords.length = 0;
    if (translated) {
      receipts.push(translated);
      translated = undefined;
      states = new Map([[undefined, []]]);
      return;
    }
    const used = [...new Set(firstState())].sort(
      (a, b) => facts.indexOf(a.device) - facts.indexOf(b.device) || a.at - b.at,
    );
    for (const { device, at } of used) receipts.push(use(device, device.poses![at], 'use'));
    receipts.push(...rides);
    rides.length = 0;
    states = new Map([[undefined, []]]);
  }
  return {
    board,
    onFoot,
    release,
    isolated,
    receipts: () => {
      release();
      return [...receipts, ...isolatedUses];
    },
  };
}
