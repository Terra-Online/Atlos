import type { Motion, Plan, PrepareMotion } from '#@/src/model/plan.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';
import type { GangliaV1Config as SolverConfig } from '#@/src/solver/ganglia-v1.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { snapshotGangliaV1Config } from '#@/src/v1/prepare.ts';
import { replay } from '#@/src/v1/solver/motion.ts';
import { createPhysicalCache } from '#@/src/v1/solver/physical/preparation.ts';
import { preparePhysicalSolver } from '#@/src/v1/solver/physical/prepared.ts';
import { releaseSupportCaches } from '#@/src/v1/solver/physical/support-cache.ts';
import { physicalWorkPlan, type PhysicalWork } from '#@/src/v1/solver/physical/work.ts';

export {
  physicalWork,
  physicalWorkPlan,
  readPhysicalWork,
} from '#@/src/v1/solver/physical/work.ts';
export type { PhysicalWork } from '#@/src/v1/solver/physical/work.ts';

/** Resource hosts retain this preparation with their immutable input region.
 * Cache slots and dependent invalidation stay private to the solver. */
export function createPhysicalPreparation(prepare?: PrepareMotion) {
  const cache = createPhysicalCache();
  let model: { binding: string; motion: Motion } | undefined;
  let surfaces: PhysicalInput['ground']['surfaces'] | undefined;
  const clear = () => {
    cache.clear();
    model = undefined;
    if (surfaces) releaseSupportCaches(surfaces);
    surfaces = undefined;
  };
  return {
    clear,
    async solve(
      input: PhysicalInput,
      query: RouteQuery,
      options: {
        binding: string;
        config: SolverConfig;
        work?: PhysicalWork;
        signal?: AbortSignal;
        /** Synchronous so a verified plan can leave before refinement blocks IPC. */
        onPlan?: (plan: Plan) => void;
        onProgress?: (progress: { phase: string; completed?: number; total?: number }) => void;
        onResult?: (
          result: RouteResult,
          optimizing: boolean,
          diagnostics: unknown,
        ) => void | Promise<void>;
      },
    ): Promise<RouteResult> {
      physicalWorkPlan(options.work);
      if (surfaces !== input.ground.surfaces) {
        clear();
        surfaces = input.ground.surfaces;
      }
      options.signal?.throwIfAborted();
      if (prepare && model?.binding !== options.binding) {
        model = undefined;
        model = { binding: options.binding, motion: prepare(input) };
      }
      const motion = model?.motion,
        onPlan = options.onPlan;
      const solver = await preparePhysicalSolver(input, snapshotGangliaV1Config(options.config), {
        motion,
        onRepair: onPlan,
        // Keep the observer independent of ordinary result selection. A
        // proposal must never change the optimizer's prices or rejection state.
        onIncumbent:
          motion &&
          onPlan &&
          ((route) => {
            if (
              !query.starts.some(
                (a) =>
                  a.state === 'available' && a.id === route.start && a.cost === route.arrivalCost,
              )
            )
              return;
            const proof = replay(motion, query, route);
            if (proof.status === 'valid') onPlan(structuredClone(proof.plan));
          }),
        cache,
        generation: options.binding,
        effort: options.work?.step === 0 ? 'walking' : options.work?.step === 1 ? 'devices' : 'all',
        // The host can check its deadline even when a synchronous graph build
        // or placement search has yet to yield to timers and IPC.
        checkDeadline:
          options.signal &&
          (() => {
            options.onProgress?.({ phase: 'checkpoint' });
            options.signal?.throwIfAborted();
          }),
        progress(progress) {
          if (typeof progress.phase === 'string')
            options.onProgress?.({ ...progress, phase: progress.phase });
        },
        observe: options.onResult,
      });
      try {
        return await solver.solve(query, { signal: options.signal });
      } finally {
        await solver.close();
      }
    },
  };
}

export {
  physicalTileSpan,
  physicalMargin,
  physicalCoverage,
} from '#@/src/v1/solver/physical/coverage.ts';

export { validateWaypoints } from '#@/src/v1/route/jump-planner.ts';
