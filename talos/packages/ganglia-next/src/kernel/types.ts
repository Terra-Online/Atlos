import type {
  Vec3,
  Segment,
  Route,
  GroundArrival as BaseArrival,
  PhysicalInput as BasePhysical,
  RouteQuery as BaseQuery,
  RouteResult,
} from '@opendfieldmap/ganglia';
import type { LocomotionState } from '@opendfieldmap/ganglia/model';

export type { Vec3, Segment, LocomotionState };
export type GroundArrival = BaseArrival & { groundRange?: [number, number] };
export type RouteQuery = Omit<BaseQuery, 'starts'> & { starts: GroundArrival[] };
export type PhysicalInput = BasePhysical & {
  ground: {
    build?: { tiles?: { x: number; z: number }[] } & BasePhysical['ground']['build'];
    missingTiles?: { x: number; z: number }[];
  } & BasePhysical['ground'];
};

export type Rules = 'standard' | 'approach-speed';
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
