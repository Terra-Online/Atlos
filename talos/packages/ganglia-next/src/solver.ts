import type { Bounds } from '@opendfieldmap/ganglia-data/scene-pack';

import type { MapOptions } from '#@/src/data/world.ts';
import type {
  RouteQuery,
  GroundArrival,
  Rules,
  Plan,
  PhysicalInput,
  Vec3,
} from '#@/src/kernel/types.ts';

export interface Catalog {
  anchors: (Pick<GroundArrival, 'id' | 'position' | 'groundRange'> & {
    kind: string;
    level: string;
  })[];
  targets: {
    id: string;
    level: string;
    goal: Vec3;
    interaction: NonNullable<RouteQuery['interaction']>;
  }[];
}
export interface Preparation {
  map: MapOptions;
  rules: Rules;
  catalog: Catalog;
  /** A solver-owned directory, reused read-only once built. */
  directory: string;
  /** Solvers with a pinned preparation verify it before accepting requests. */
  indexId?: string;
  options?: Record<string, number | string | boolean>;
}
export interface Conditions {
  bounds?: Bounds;
  locomotion?: PhysicalInput['locomotion'];
  movable?: string[];
}
export interface Online {
  query: RouteQuery;
  conditions: Conditions;
  budgetMs: number;
  /** Absolute monotonic deadline within this process. */
  deadline: number;
  signal: AbortSignal;
  publish(plan: Plan): void;
  partial(reason: string): void;
}
export interface Outcome {
  /** A missing input or a failed execution is not a search miss. */
  failure?: 'input-unavailable' | 'unsupported' | 'error';
  reason?: string;
  diagnostics?: Record<string, string | number | boolean>;
}
export interface Solver {
  solve(request: Online): Promise<Outcome | void>;
  close(): Promise<void>;
}
export interface Adapter {
  build?(config: Preparation): Promise<void>;
  load(config: Preparation): Promise<Solver>;
}

/** Scenario rules travel with the live request. Required exercises, scenario
 * identifiers and evidence stay in the harness. Unmoved boxes remain solid. */
export function snapshot(input: PhysicalInput, conditions: Conditions): PhysicalInput {
  const { bounds, locomotion = input.locomotion } = conditions;
  const ground = input.ground;
  const build = ground.build;
  if (!bounds && locomotion === input.locomotion) return input;
  return {
    ...input,
    locomotion,
    ground: {
      ...ground,
      options: { ...ground.options, locomotion },
      build: bounds && build ? { ...build, bounds } : build,
    },
  };
}
