import { createLocomotionRules, findGoalHit } from '@opendfieldmap/ganglia-data/model';
import { distance, vector } from '@opendfieldmap/ganglia-data/model/placement';

import { reject } from '#@/src/kernel/failure.ts';
import type {
  PhysicalInput,
  Initial,
  Vec3,
  Action,
  Rules,
  Segment,
  Checkpoint,
  Execution,
} from '#@/src/kernel/types.ts';

type Boost = NonNullable<Segment['boost']>;
type Pickup = Extract<Execution, { status: 'valid' }>['boosts'][number];
const eps = 1e-9;
export type Timeline = ReturnType<typeof timeline>;
export function timeline(input: PhysicalInput, profile: Rules, start: Vec3, initial?: Initial) {
  const model = input.locomotion;
  const gait = createLocomotionRules(model);
  let state = gait.initial();
  let elapsed = 0,
    expires = 0,
    active: Boost | undefined;
  const pickups: Pickup[] = [];
  const segments: Segment[] = [];
  const sources = (input.devices?.devices ?? []).flatMap((d) => {
    if (
      d.kind !== 'accelerate' ||
      !d.goal ||
      typeof d.duration !== 'number' ||
      d.duration <= 0 ||
      d.boostMultiplier <= 1
    )
      return [];
    return [
      { goal: d.goal, boost: { id: d.id, duration: d.duration, multiplier: d.boostMultiplier } },
    ];
  });
  const spent = new Set<string>();
  if (initial?.energy !== undefined) {
    const n = initial.energy;
    if (!model.stamina || n < 0 || n > model.stamina.capacity) reject('initial');
    state.energy = n;
    state.minimum = n;
  }
  if (initial?.boost) {
    active = sources.find((s) => s.boost.id === initial.boost!.id)?.boost;
    expires = initial.boost.remaining;
    if (!active || expires <= 0 || expires > active.duration) reject('initial');
    spent.add(active.id);
  }
  if (initial?.velocity) {
    const v = initial.velocity,
      speed = Math.hypot(...v),
      factor = active?.multiplier ?? 1;
    if (speed > model.sprintSpeed * factor + eps) reject('initial');
    state.previousDirection = speed > eps ? v.map((x) => x / speed) : null;
    state.sprinting = state.hasActivated = speed > model.speed * factor + eps;
    state.velocity = Math.max(speed, model.speed * factor);
  }
  const current = () => (expires - elapsed > eps ? active : undefined);
  const remaining = () => (current() ? expires - elapsed : 0);
  function pickup(boost: Boost, position: Vec3, at: number) {
    active = boost;
    expires = at + boost.duration;
    spent.add(boost.id);
    pickups.push({ ...boost, position, elapsed: at });
  }
  function crossings(points: Vec3[]) {
    return sources
      .flatMap(({ boost, goal }) => {
        if (spent.has(boost.id)) return [];
        const hit = findGoalHit(points, goal.position, goal.interaction);
        return hit ? [{ boost, ...hit }] : [];
      })
      .sort((a, b) => a.index - b.index || a.fraction - b.fraction);
  }
  for (const event of crossings([start, start])) pickup(event.boost, start, 0);

  function advance(segment: Segment, action: Action) {
    const controls = { allowSprint: action.sprint, allowDash: action.dash };
    const boosted = current();
    if (segment.mode === 'walk' && state.sprinting) {
      const m = boosted?.multiplier ?? 1;
      state = {
        ...state,
        velocity: Math.max(model.speed * m, Math.min(model.sprintSpeed * m, state.velocity)),
      };
    }
    const next = gait.advance([segment], state, controls) ?? reject('gait');
    segments.push(...next.segments);
    elapsed += next.duration;
    state = next.state;
    if (segment.mode !== 'walk') state.velocity = model.speed;
  }
  // The gait integrator prices distance, while boost expiry is in seconds.
  // Invert just the one chord straddling an expiry. No time quantization is
  // needed and shortened sprint/dash phases keep their actual final state.
  function chord(a: Vec3, b: Vec3, action: Action) {
    if (distance(a, b) <= eps) return;
    const boost = current();
    const walk = (end: Vec3): Segment => ({ mode: 'walk', points: [a, end], times: [], boost });
    if (!boost) {
      advance(walk(b), action);
      return;
    }
    const m = boost.multiplier;
    const bound = {
      ...state,
      velocity: Math.max(model.speed * m, Math.min(model.sprintSpeed * m, state.velocity)),
    };
    const duration = (p: Vec3) =>
      gait.advance([walk(p)], bound, { allowSprint: action.sprint, allowDash: action.dash })
        ?.duration ?? reject('gait');
    if (duration(b) <= remaining() + eps) {
      advance(walk(b), action);
      return;
    }
    let lo = 0,
      hi = 1;
    const at = (t: number) => vector((i) => a[i] + t * (b[i] - a[i]));
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (duration(at(mid)) < remaining()) lo = mid;
      else hi = mid;
    }
    const split = at(hi);
    advance(walk(split), action);
    active = undefined;
    advance({ mode: 'walk', points: [split, b], times: [] }, action);
  }
  function walk(segment: Segment, action: Action) {
    const points = segment.points;
    if (!current() && spent.size === sources.length) {
      advance(segment, action);
      return;
    }
    const events = crossings(points);
    let j = 0;
    for (let i = 1; i < points.length; i++) {
      let from = points[i - 1];
      while (j < events.length && events[j].index === i) {
        const event = events[j++];
        chord(from, event.position, action);
        pickup(event.boost, event.position, elapsed);
        from = event.position;
      }
      chord(from, points[i], action);
    }
  }
  function nonwalk(segment: Segment, action: Action) {
    const duration = segment.times.at(-1)!;
    if (
      segment.boost &&
      remaining() + eps < duration &&
      Math.abs((segment.flight?.control.expireAfter ?? -1) - remaining()) > eps
    )
      reject('gait');
    if (profile === 'approach-speed' && (segment.requiredGait || segment.boost)) {
      const delta = vector((i) => segment.points.at(-1)![i] - segment.points[0][i]);
      const span = Math.hypot(delta[0], delta[2]);
      if (span > eps) {
        const dir = state.previousDirection ?? reject('gait');
        const horizontal = Math.hypot(dir[0], dir[2]);
        if (horizontal <= eps) reject('gait');
        const aligned =
          (dir[0] * delta[0] + dir[2] * delta[2]) / (horizontal * span) >= Math.cos(Math.PI / 6);
        const factor = current()?.multiplier ?? 1,
          base = model.speed * factor;
        const carry =
          Math.max(
            base,
            Math.min(model.sprintSpeed * factor, action.sprint ? state.velocity : base),
          ) * horizontal;
        const impulse = segment.mode === 'jump' && segment.requiredGait && aligned;
        const required = impulse
          ? Math.min(span / duration, segment.flight!.model.maxHorizontalSpeed)
          : span / duration;
        if ((aligned ? carry : Math.min(base, carry)) + eps < required) reject('gait');
      }
    }
    const events = crossings(segment.points).map((hit) => {
      const { times } = segment,
        i = hit.index;
      return { ...hit, time: times[i - 1] + hit.fraction * (times[i] - times[i - 1]) };
    });
    const end = Math.min(duration, remaining());
    for (const [i, event] of events.entries()) {
      const until = Math.min(end, events[i + 1]?.time ?? Infinity);
      if (
        segment.boost &&
        event.time + eps < until &&
        (event.boost.multiplier < segment.boost.multiplier ||
          event.time + event.boost.duration + eps < until)
      )
        reject('gait');
      pickup(event.boost, event.position, elapsed + event.time);
    }
    advance(segment, action);
  }
  return {
    current,
    remaining,
    segments,
    pickups,
    get elapsed() {
      return elapsed;
    },
    step(segment: Segment, action: Action, airborne: boolean): Checkpoint {
      const before = segments.length;
      if (segment.mode === 'walk') walk(segment, action);
      else nonwalk(segment, action);
      if (before === segments.length)
        segments.push({ ...segment, times: segment.points.map(() => 0) });
      return {
        position: segment.points.at(-1)!,
        elapsed,
        state: { dashCount: 0, dashRemaining: 0, dashCooldown: 0, ...state },
        contact: airborne ? 'air' : 'ground',
        consumed: pickups.map((b) => b.id),
        remaining: remaining(),
      };
    },
  };
}
