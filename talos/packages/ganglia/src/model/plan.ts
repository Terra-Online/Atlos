import type { Vec3 } from '#@/src/geometry.ts';
import type { LocomotionState } from '#@/src/model/locomotion.ts';
import { distance } from '#@/src/model/placement.ts';
import type { Segment } from '#@/src/movement.ts';
import type { Route, GroundArrival } from '#@/src/route.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';

export type Rules = 'default' | 'v1-reference' | 'approach-speed';
type Steering =
  | { horizontalSplit: number; horizontalWaypoint?: never }
  | { horizontalWaypoint: [number, number]; horizontalSplit?: never };
type Exit = {
  exit: [number, number];
  speedFraction: number;
  terminal: 'average' | 'balanced' | 'fast';
};
export type Action = {
  /** Requested contact or flight aim before any early collection. */
  to: Vec3;
  sprint: boolean;
  dash: boolean;
} & (
  | { mode: 'walk' }
  | { mode: 'rope' | 'launch' | 'ride'; connection: string }
  | { mode: 'jump' | 'drop'; boost?: string; control?: Steering }
  | { mode: 'run-off'; boost?: string; control?: Exit }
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
  | { status: 'rejected' | 'missing' | 'unsupported'; reason: string; index: number };

/** Browser-safe playback of the model's timed samples. */
export function toRoute({
  arrival,
  cost,
  segments,
  placements,
  boosts,
}: Extract<Execution, { status: 'valid' }>): Complete {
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
