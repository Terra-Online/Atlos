import type { JumpModel } from '@opendfieldmap/ganglia-data';
import {
  findGoalHit,
  jumpConnection,
  jumpDuration,
  runOffConnection,
} from '@opendfieldmap/ganglia-data/model';
import { distance } from '@opendfieldmap/ganglia-data/model/placement';
import type { DeviceFacts } from '@opendfieldmap/ganglia-data/physical';

import { Failure, reject } from '#@/src/kernel/failure.ts';
import type { Terrain } from '#@/src/kernel/ground.ts';
import type { Timeline } from '#@/src/kernel/timeline.ts';
import type { Action, RouteQuery, Segment, Vec3 } from '#@/src/kernel/types.ts';

type Device = DeviceFacts['devices'][number];
function resolve(facts: DeviceFacts, match: (d: Device) => boolean, p: Vec3) {
  const list = facts.devices.filter(match);
  if (!list.length) reject('device');
  const d = list[0];
  if (list.length > 1 || !d.resolved) throw new Failure('device-facts', 'missing');
  if (!d.unitScale) throw new Failure('device-scale', 'unsupported');
  if (!d.goal) throw new Failure('device-trigger', 'missing');
  if (!findGoalHit([p, p], d.goal.position, d.goal.interaction)) reject('device-contact');
  return d;
}
export function climb(world: Terrain, connection: string, p: Vec3, target: Vec3): Segment {
  const facts = world.input.devices;
  if (!facts) throw new Failure('device-facts', 'missing');
  const pairs = facts.ropes.filter((r) => connection === 'rope/' + r.bottom + '/' + r.top);
  if (!pairs.length || target[1] <= p[1]) reject('rope');
  if (pairs.length > 1) throw new Failure('rope-pair', 'missing');
  const lower = resolve(facts, (d) => d.id === pairs[0].bottom, p);
  const end = world.landing(target);
  const upper = resolve(facts, (d) => d.id === pairs[0].top, end);
  if (lower.kind !== 'rope' || upper.kind !== 'rope') reject('rope');
  if (!(lower.speed > 0)) throw new Failure('rope-speed', 'missing');
  if (!(lower.overhead >= 0)) throw new Failure('rope-overhead', 'missing');
  const top = end[1] + 0.1;
  const points: Vec3[] = [p, p, [p[0], top, p[2]], [end[0], top, end[2]], end];
  const times = [0, lower.overhead];
  for (let i = 1; i < points.length; i++) {
    if (world.blocked(points[i - 1], points[i])) reject('rope-clearance');
    if (i > 1) times.push(times[i - 1] + distance(points[i - 1], points[i]) / lower.speed);
  }
  return { mode: 'rope', points, times, connection };
}

function launch(world: Terrain, connection: string, start: Vec3, end: Vec3) {
  const facts = world.input.devices;
  if (!facts) throw new Failure('device-facts', 'missing');
  if (!connection.startsWith('launch/')) reject('launch');
  const source = connection.slice(7);
  const d = resolve(
    facts,
    (d) =>
      d.id === source ||
      (!!d.freeLaunch &&
        source.startsWith(d.id + '/') &&
        /^(terminal\/)?\d+$/.test(source.slice(d.id.length + 1))),
    start,
  );
  if (d.kind !== 'launch') reject('launch');
  if (!(d.height > 0)) throw new Failure('launch-height', 'missing');
  const m = world.input.movement;
  const model: JumpModel = {
    gravity: m.model.gravity,
    fallingGravity: m.model.fallingGravity,
    maxJumpHeight: d.height,
    maxFallingSpeed: m.model.maxFallingSpeed,
    apexTime: m.model.apexTime,
    maxHorizontalSpeed: m.runAirSpeed,
  };
  if (d.fixedLaunch === !!d.freeLaunch) throw new Failure('launch-mode', 'missing');
  if (d.fixedLaunch) {
    if (!Array.isArray(d.aim) || d.aim.length !== 3 || !d.aim.every(Number.isFinite))
      throw new Failure('launch-aim', 'missing');
    if (!(d.aimClearance >= 0)) throw new Failure('launch-clearance', 'missing');
    let aim: Vec3 = [d.aim[0], d.aim[1], d.aim[2]];
    try {
      const feet = world.project(aim, 0.5);
      if (distance(feet, end) <= 1e-6) aim = feet;
    } catch (e) {
      if (!(e instanceof Failure)) throw e;
    }
    model.maxJumpHeight = Math.max(model.maxJumpHeight, aim[1] + d.aimClearance - start[1]);
    const duration = (y: number) =>
      jumpDuration(start[1], y, { ...model, mode: 'jump' }) || reject('launch-aim');
    const t = duration(aim[1]),
      dx = (aim[0] - start[0]) / t,
      dz = (aim[2] - start[2]) / t;
    model.maxHorizontalSpeed = Math.hypot(dx, dz);
    const total = duration(end[1]);
    if (Math.hypot(start[0] + dx * total - end[0], start[2] + dz * total - end[2]) > 1e-6)
      reject('launch-aim');
  }
  return { model, connection: 'launch/' + d.id };
}

export function flight(
  world: Terrain,
  query: RouteQuery,
  start: Vec3,
  action: Action,
  clock: Timeline,
  last: boolean,
) {
  const { movement, ground } = world.input;
  const pad =
    action.mode === 'launch' ? launch(world, action.connection, start, action.to) : undefined;
  const collection = query.interaction?.airborne
    ? { target: query.goal, interaction: query.interaction }
    : undefined;
  const aim = pad || (collection && last) ? action.to : world.landing(action.to);
  const sprint =
    !pad && ('takeoff' in action && action.takeoff ? action.takeoff === 'sprint' : action.sprint);
  const mode = action.mode === 'jump' || pad ? 'jump' : 'drop';
  const base = movement.model;
  const cap = sprint
    ? base.maxHorizontalSpeed
    : Math.min(movement.runAirSpeed, base.maxHorizontalSpeed);
  const boost = 'boost' in action && action.boost ? clock.current() : undefined;
  if ('boost' in action && action.boost && boost?.id !== action.boost) reject('boost');
  const factor = boost?.multiplier ?? 1;
  const model = pad?.model ?? {
    ...base,
    maxHorizontalSpeed: cap * factor,
    startHorizontalSpeed:
      (sprint ? base.startHorizontalSpeed : Math.min(base.startHorizontalSpeed, cap)) * factor,
  };
  let blocked: Failure | undefined;
  const options = {
    ...model,
    profile: ground.options.profile,
    walls: [],
    collection,
    sweep: (...args: Parameters<typeof world.world.sweepCapsule>) => {
      // The curve integrator retries coarse chords with a smaller envelope.
      try {
        const hit = world.world.sweepCapsule(...args);
        if (hit) blocked = new Failure('collision');
        return hit;
      } catch (e) {
        if (!(e instanceof Failure)) throw e;
        blocked = e;
        return { triangle: -1, distance: 0 };
      }
    },
  };
  let grounded = 0;
  const arc = () => {
    if (action.mode === 'run-off')
      return runOffConnection(
        start,
        aim,
        {
          ...options,
          ...action.control,
          world: world.world,
          maxSlope: movement.maxSlope,
        },
        undefined,
        (_key, compute) => {
          const prefix = compute();
          grounded = prefix?.points.length ?? 0;
          return prefix;
        },
      );
    const settings = {
      ...options,
      ...('control' in action ? action.control : undefined),
      mode,
    } as const;
    const t = jumpDuration(start[1], aim[1], settings);
    const time = clock.remaining();
    if (mode === 'jump' && boost && t && t > time + 1e-9) {
      const early = collection && jumpConnection(start, aim, settings);
      if (early && early.times.at(-1)! <= time + 1e-9) return early;
      blocked = undefined;
      return jumpConnection(start, aim, {
        ...settings,
        expireAfter: time,
        expiredHorizontalSpeed: cap,
      });
    }
    return jumpConnection(start, aim, settings);
  };
  const result = arc();
  if (!result) throw blocked ?? new Failure('flight');
  if (grounded > 1 && query.interaction) {
    for (let i = 1; i < grounded; i++) {
      const a = result.points[i - 1],
        b = result.points[i];
      const hit = findGoalHit([a, b], query.goal, query.interaction);
      if (!hit) continue;
      const t = Math.min(1, hit.fraction + 1e-8 / Math.max(distance(a, b), 1e-12));
      const p: Vec3 =
        t === 1
          ? b
          : [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
      const inside = findGoalHit([p, p], query.goal, query.interaction);
      if (!inside && hit.fraction === 1) continue;
      const point = inside ? p : hit.position;
      const feet = world.standing(point);
      if (!feet || distance(point, feet) > 1e-5) continue;
      result.points.length = result.times.length = i + 1;
      result.points[i] = point;
      result.times[i] =
        result.times[i - 1] + (inside ? t : hit.fraction) * (result.times[i] - result.times[i - 1]);
      grounded = i + 1;
      break;
    }
  }
  const end = result.points.at(-1)!;
  // The TS arc integrator clips at the root. Correct only rounding at this
  // already swept endpoint, never the radius of the interaction itself.
  let airborne =
    !!collection && !!findGoalHit([end, end], collection.target, collection.interaction);
  if (collection && !airborne && distance(end, aim) > 1e-7) {
    const prev = result.points.at(-2)!;
    if (
      findGoalHit([prev, end], collection.target, collection.interaction) ||
      Math.abs(distance(end, collection.target) - collection.interaction.radius) < 1e-9
    )
      airborne = true;
  }
  const onApproach = grounded > 0 && result.points.length === grounded;
  if (onApproach) airborne = false;
  if (!onApproach && !airborne && collection && last) reject('goal');
  if (!airborne && pad) world.landing(end);
  const segment: Segment = {
    ...result,
    ...(pad && { mode: 'launch' as const, connection: pad.connection }),
    ...(sprint && { requiredGait: 'sprint' as const }),
    ...(boost && { boost }),
  };
  return { segment, airborne, grounded };
}
