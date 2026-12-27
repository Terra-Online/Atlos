import type { Vec3 } from '#@/src/geometry.ts';
import type { LocomotionState } from '#@/src/model/locomotion.ts';
import { distance } from '#@/src/model/placement.ts';
import type { Segment } from '#@/src/movement.ts';
import type { Route, GroundArrival } from '#@/src/route.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

export type Rules = 'default' | 'v1-reference' | 'approach-speed';
export type Contact =
  | { feet: Vec3 }
  | { reason: 'unloaded' | 'source-missing' | 'support' | 'collision' | 'start' };
export interface Motion {
  contacts(requests: readonly (GroundArrival | Vec3)[], placements?: Plan['placements']): Contact[];
  rideEndpoints(connections: readonly string[]): ([Vec3, Vec3] | null)[];
  execute(requests: readonly Request[]): Execution[];
}
export type PrepareMotion = (input: PhysicalInput) => Motion;
type Steering =
  | { horizontalSplit: number; horizontalWaypoint?: never }
  | { horizontalWaypoint: [number, number]; horizontalSplit?: never };
type Exit = {
  exit: [number, number];
  speedFraction: number;
  terminal: 'average' | 'balanced' | 'fast';
};
export type Action = {
  /** Required origin for a scheduled action. Does not move the character. */
  from?: Vec3;
  /** Requested contact or flight aim before any early collection. */
  to: Vec3;
  /** Permit sprint scheduling. On flight actions a missing takeoff defaults
   * to this choice. An explicit run takeoff keeps sprint available afterwards. */
  sprint: boolean;
  dash: boolean;
} & (
  | { mode: 'walk' }
  | { mode: 'rope' | 'launch' | 'ride'; connection: string }
  | { mode: 'jump' | 'drop'; takeoff?: 'run' | 'sprint'; boost?: string; control?: Steering }
  | { mode: 'run-off'; takeoff?: 'run' | 'sprint'; boost?: string; control?: Exit }
);
type Complete = Extract<Route, { status: 'complete' }>;
export interface Plan {
  start: string;
  /** One joint layout, fixed before arrival with zero guidance or placement time. */
  placements?: Complete['placements'];
  actions: Action[];
}
export interface Request {
  query: RouteQuery;
  plan: Plan;
}
export interface Checkpoint {
  position: Vec3;
  elapsed: number;
  state: LocomotionState;
  contact: 'ground' | 'air';
  consumed: string[];
  remaining: number;
}
export type Execution =
  | {
      status: 'valid';
      placements: NonNullable<Complete['placements']>;
      boosts: NonNullable<Complete['boosts']>;
      supportBoxes: NonNullable<RouteResult['supportBoxes']>;
      arrival: GroundArrival;
      cost: number;
      steps: Checkpoint[];
      segments: Segment[];
    }
  | { status: 'rejected' | 'missing' | 'unsupported' | 'error'; reason: string; index: number };

// A vertical corner belongs to the step proof, not a separate walk that can
// change floors in place. Keep turns and reversals in the horizontal path.
function turn(a: Vec3, b: Vec3, c: Vec3) {
  const x = b[0] - a[0],
    z = b[2] - a[2],
    dx = c[0] - b[0],
    dz = c[2] - b[2];
  return x * dx + z * dz < 0 || Math.abs(x * dz - z * dx) > 1e-9 * Math.hypot(x + dx, z + dz);
}

// A dash decision interval can split a riser into two scheduled chords.
// Retain the controls across that corner so execution can re-prove the step.
function appendWalk(actions: Action[], from: Vec3, to: Vec3, sprint: boolean, dash: boolean) {
  if (distance(from, to) <= 1e-9) return;
  const last = actions.at(-1);
  if (last?.mode === 'walk' && last.sprint === sprint && last.dash === dash && last.from) {
    const lift =
      last.from[0] === last.to[0] && last.from[2] === last.to[2] && last.to[1] > last.from[1];
    const descent = from[0] === to[0] && from[2] === to[2] && to[1] < from[1];
    if (lift || descent) {
      last.to = to;
      return;
    }
  }
  actions.push({ mode: 'walk', from, to, sprint, dash });
}

function flightAction(segment: Segment, sprint: boolean, dash: boolean): Action | undefined {
  const { flight, mode, requiredGait, boost } = segment;
  if (!flight || flight.control.mode !== mode || distance(flight.start, segment.points[0]) > 1e-6)
    return;
  const { exit, speedFraction, terminal, horizontalSplit, horizontalWaypoint } = flight.control;
  const base = {
    from: flight.start,
    to: flight.end,
    sprint,
    dash,
    takeoff: requiredGait ?? ('run' as const),
    ...(boost && { boost: boost.id }),
  };
  if (flight.kind === 'run-off') {
    if (mode !== 'drop' || horizontalSplit !== undefined || horizontalWaypoint) return;
    if (exit === undefined && speedFraction === undefined && terminal === undefined)
      return { ...base, mode: 'run-off' };
    if (!exit || speedFraction === undefined || !terminal) return;
    return { ...base, mode: 'run-off', control: { exit, speedFraction, terminal } };
  }
  if (
    exit ||
    speedFraction !== undefined ||
    terminal ||
    (horizontalSplit !== undefined && horizontalWaypoint)
  )
    return;
  const control = horizontalWaypoint
    ? { horizontalWaypoint }
    : horizontalSplit !== undefined
      ? { horizontalSplit }
      : undefined;
  return { ...base, mode, control };
}

/** Extract selected controls, including the aim before an airborne hit. A
 * sampled trace without its schedule cannot establish the intended inputs. */
export function planFromRoute(route: Route): Plan | undefined {
  if (route.status !== 'complete' || !route.points.length) return;
  const actions: Action[] = [];
  let position = route.points[0];
  for (const { segments, allowSprint: sprint, allowDash: dash } of route.schedule ?? []) {
    for (const segment of segments) {
      const { mode, points, connection, flight, traversal } = segment;
      const from = points[0],
        end = points.at(-1);
      if (!end || distance(position, from) > 1e-6) return;
      if (mode === 'walk') {
        if (traversal || flight || connection) return;
        let origin = from;
        for (let i = 1; i < points.length; i++) {
          const to = points[i];
          if (i + 1 < points.length && !turn(origin, to, points[i + 1])) continue;
          appendWalk(actions, origin, to, sprint, dash);
          origin = to;
        }
      } else if (mode === 'rope' || mode === 'launch') {
        if (
          !connection ||
          (mode === 'launch' && (!flight || traversal || distance(flight.start, from) > 1e-6))
        )
          return;
        actions.push({
          mode: traversal ? 'ride' : mode,
          from,
          to: flight?.end ?? end,
          sprint,
          dash,
          connection,
        });
      } else {
        const action = flightAction(segment, sprint, dash);
        if (!action) return;
        actions.push(action);
      }
      position = end;
    }
  }
  if (
    distance(position, route.points.at(-1)!) > 1e-6 ||
    (!route.schedule?.length && route.segments.length)
  )
    return;
  return { start: route.start, placements: route.placements, actions };
}

/** Browser-safe playback of the model's timed samples. */
export function toRoute({
  arrival,
  cost,
  segments: executed,
  placements,
  boosts,
}: Extract<Execution, { status: 'valid' }>): Complete {
  // A composed v1 schedule checks the expiration offset on the segment, even
  // when the proof of braking in flight lives on the control itself.
  const segments = executed.map((segment) => {
    const expiry = segment.flight?.control.expireAfter;
    return expiry === undefined ? segment : { ...segment, boostExpiry: expiry };
  });
  const points = segments.length
    ? [segments[0].points[0], ...segments.flatMap((s) => s.points.slice(1))]
    : [arrival.position];
  let length = 0;
  for (let i = 1; i < points.length; i++) length += distance(points[i], points[i - 1]);
  const last = segments.at(-1);
  const goalHit = last
    ? { segment: segments.length - 1, time: last.times.at(-1)!, position: points.at(-1)! }
    : undefined;
  return {
    status: 'complete',
    placements,
    boosts,
    start: arrival.id,
    arrivalCost: arrival.cost,
    cost,
    points,
    length,
    segments,
    goalHit,
  };
}
