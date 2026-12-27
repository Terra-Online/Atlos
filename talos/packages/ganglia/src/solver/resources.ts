import type { Vec3, Surface, Wall } from '#@/src/geometry.ts';
import type { Plan } from '#@/src/model/plan.ts';
import type { InteractionGoal, JumpModel } from '#@/src/movement.ts';
import type { GroundArrival, GroundOptions, Route } from '#@/src/route.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';
import type { GangliaV1Config as SolverConfig } from '#@/src/solver/ganglia-v1.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
/** Serialized work selected by Ganglia's orchestration. Resource adapters pass it
 * through unchanged and use the plan only for resource loading and scheduling. */
export type PhysicalWork = { readonly version: 1; readonly step: 0 | 1 | 2 };
type Complete = Extract<Route, { status: 'complete' }>;

export interface WindowRequest {
  scene: string;
  source: unknown;
  arrival: GroundArrival;
  target: Vec3;
  interaction?: InteractionGoal;
  walls: Wall[];
  waypoints?: Vec3[];
  solverConfig?: SolverConfig;
}

export interface WindowJob {
  status: 'queued' | 'building' | 'ready' | 'failed';
  message?: string;
}

export interface Corridor {
  kind: 'corridor-proposal';
  bounds: { min: [number, number]; max: [number, number] };
  tiles: { x: number; z: number }[];
  coarse: { regions: number; edges: number; path: Vec3[]; halo: number };
}

export interface WindowSolveOptions {
  signal?: AbortSignal;
  /** Synchronous while the snapshot is borrowed. A plan verified by this
   * window still requires independent admission against the original query. */
  onPlan?: (plan: Plan, snapshot: PhysicalSnapshot) => void;
}

export interface WindowResources<Request extends WindowRequest, Job extends WindowJob> {
  query(
    scene: string,
    source: Request['source'],
    start: number[],
    target: number[],
    options: { startBuild: boolean; margin: number; corridor: Corridor },
  ): Promise<Job | null>;
  solve(
    job: Job,
    request: Request,
    start: boolean,
    work: PhysicalWork,
    options?: WindowSolveOptions,
  ): Promise<Job | null>;
  /** Identifies one immutable ground snapshot for this prepared solver's lifetime. */
  key(job: Job): string;
  /** Complete revision of external physics read by solve: normalized ground,
   * collision, devices, movement and constraints. Adapter-specific request fields
   * outside WindowRequest's standard fields must also be covered. A ground key
   * alone cannot establish this. Return undefined when equivalence is unknown. */
  physicalRevision?(job: Job): string | undefined;
  ground(job: Job): Promise<{ surfaces: Surface[]; options: GroundOptions }>;
  route(job: Job): {
    route?: Route;
    reason?: string;
    diagnostics?: unknown;
    supportBoxes?: RouteResult['supportBoxes'];
  };
}

/** Immutable coarse navigation facts. Proposal strategy belongs to the selected solver. */
export interface SceneNavigation {
  surfaces: Surface[];
  options: {
    speed: number;
    maxVertical: number;
    portals?: GroundOptions['portals'];
    walls?: Wall[];
    profile?: { radius: number; height: number };
  };
}

/** The adapter supplies only assets validated against this scene and movement snapshot. */
export interface SceneTerminal {
  id: string;
  route: Complete;
  supportBoxes?: RouteResult['supportBoxes'];
}

export interface SceneTransfer {
  id: string;
  from: Vec3;
  to: Vec3;
}

export interface SceneResources<Source, Job extends WindowJob> extends WindowResources<
  WindowRequest & { source: Source },
  Job
> {
  /** Raw normalized facts for solvers that own physical preparation themselves.
   * The revision covers every input fact; sparse coverage includes empty built
   * tiles, while omitted tiles remain unknown. This operation performs IO and
   * normalization only, without building navigation or solving a route. */
  physical?(job: Job, request: WindowRequest & { source: Source }): Promise<PhysicalSnapshot>;
  movingTransfers?(): Promise<readonly SceneTransfer[]>;
  jumpModel?: JumpModel;
  terminals?(query: RouteQuery): Promise<readonly SceneTerminal[]>;
  /** Wait for resource work to change, without requiring another client request. */
  wait(signal?: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}

export interface PhysicalSnapshot {
  input: PhysicalInput;
  revision: string;
  coverage:
    | 'complete'
    | {
        bounds: { min: [number, number]; max: [number, number] };
        tiles: { x: number; z: number }[];
        tileSpan: number;
      };
}
