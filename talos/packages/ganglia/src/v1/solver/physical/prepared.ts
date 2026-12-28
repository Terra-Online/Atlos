import type { Contact, Motion, Plan } from '#@/src/model/plan.ts';
import { checkpoint } from '#@/src/solver/checkpoint.ts';
import type {
  PreparedRouteSolver,
  RouteQuery,
  RouteResult,
  SolveOptions,
} from '#@/src/solver/contract.ts';
import type { GangliaV1Config as SolverConfig } from '#@/src/solver/ganglia-v1.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { validateWaypoints } from '#@/src/v1/route/jump-planner.ts';
import { replay } from '#@/src/v1/solver/motion.ts';
import { createPhysicalCache } from '#@/src/v1/solver/physical/preparation.ts';
import {
  solvePhysicalRoute,
  type PhysicalCache,
  type PhysicalContext,
} from '#@/src/v1/solver/physical/solve.ts';
import { releaseSupportCaches } from '#@/src/v1/solver/physical/support-cache.ts';

export async function preparePhysicalSolver(
  input: PhysicalInput,
  config: SolverConfig,
  {
    motion,
    onRepair,
    ...context
  }: Omit<PhysicalContext, 'emit' | 'origin' | 'evaluate' | 'rideEndpoints'> & {
    motion?: Motion;
    onRepair?: (plan: Plan) => void;
    observe?: (
      result: RouteResult,
      optimizing: boolean,
      diagnostics: unknown,
    ) => void | Promise<void>;
  } = {},
): Promise<PreparedRouteSolver<SolverConfig>> {
  let scene: PhysicalInput | null = input;
  const ownedCache = context.cache ? undefined : createPhysicalCache();
  let cache: PhysicalCache | null = context.cache ?? ownedCache!;
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  const submit = <T>(work: () => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(new Error('Route solver is closed'));
    const task = Promise.resolve().then(work);
    active.add(task);
    const done = () => active.delete(task);
    void task.then(done, done);
    return task;
  };
  const solve = async (
    query: RouteQuery,
    options: SolveOptions = {},
    batchOrigins?: Contact[],
  ): Promise<RouteResult> => {
    if (!scene || !cache) throw new Error('Route solver is closed');
    options.signal?.throwIfAborted();
    validateWaypoints(query.waypoints);
    const fixed = scene;
    const preparation = cache;
    preparation.begin?.(context.generation ?? '');
    let best: RouteResult = {
      route: { status: 'unmapped' },
      connections: [],
      diagnostics: { truncated: false },
    };
    let truncated = false;
    const model = motion;
    const origins = batchOrigins ?? model?.contacts(query.starts);
    for (const [index, arrival] of query.starts.entries()) {
      // A failed walk on an otherwise connected mesh may have no exposed
      // boundary for ordinary jump discovery. Share a small trial budget
      // across all proposals for this arrival, only in the full search.
      const recovery = model && {
        input: fixed,
        motion: model,
        remaining:
          (!context.effort || context.effort === 'all') && config.maxCandidates > 0
            ? Math.min(config.maxCandidates, config.maxAttempts * 4)
            : undefined,
        truncated: false,
        checkDeadline: context.checkDeadline,
        onPlan: onRepair,
      };
      await solvePhysicalRoute(
        fixed,
        {
          arrival,
          target: query.goal,
          interaction: query.interaction,
          walls: [],
          waypoints: query.waypoints,
        },
        {
          ...context,
          origin: origins?.[index],
          rideEndpoints: model?.rideEndpoints,
          evaluate:
            model &&
            ((route, rejectWalkPoint) => replay(model, query, route, rejectWalkPoint, recovery)),
          cache: preparation,
          checkpoint: () => checkpoint(options.signal),
          progress(progress) {
            options.signal?.throwIfAborted();
            context.progress?.(progress);
            const phase =
              progress.phase === 'goal-refinement'
                ? 'refine'
                : progress.phase === 'collision-index' || progress.phase === 'moving-supports'
                  ? 'prepare'
                  : progress.phase === 'route-search'
                    ? 'validate'
                    : 'search';
            options.onEvent?.({
              type: 'progress',
              phase,
              ...(typeof progress.completed === 'number' ? { completed: progress.completed } : {}),
              ...(typeof progress.total === 'number' ? { total: progress.total } : {}),
            });
            options.signal?.throwIfAborted();
          },
          async emit(result, optimizing, diagnostics) {
            truncated ||= diagnostics.truncated === true || recovery?.truncated === true;
            const route = result.route;
            if (
              best.route.status !== 'complete' &&
              result.reason &&
              (result.failure ||
                result.reason === 'no-verified-route' ||
                best.route.status === 'unmapped')
            )
              best = {
                route: {
                  status:
                    result.failure || result.reason === 'no-verified-route'
                      ? 'no-verified-route'
                      : 'unmapped',
                },
                reason: result.reason,
                connections: result.connections ?? [],
                diagnostics: {
                  truncated,
                  ...(result.failure && { motionFailure: result.failure }),
                  ...(diagnostics.unloadedOrigin === true && { unloadedOrigin: true }),
                },
              };
            if (
              route?.status === 'complete' &&
              (best.route.status !== 'complete' || route.cost < best.route.cost)
            )
              best = {
                route,
                ...(result.plan && { plan: result.plan }),
                connections: result.connections ?? [],
                diagnostics: { truncated },
                groundedTarget: result.groundedTarget,
                supportBoxes: result.supportBoxes,
              };
            if (route?.status === 'complete')
              options.onEvent?.({
                type: 'candidate',
                result: { ...best, diagnostics: { truncated } },
                optimizing: optimizing || index < query.starts.length - 1,
              });
            options.signal?.throwIfAborted();
            await checkpoint(options.signal);
            await context.observe?.(
              { ...best, diagnostics: { ...best.diagnostics, truncated } },
              optimizing || index < query.starts.length - 1,
              diagnostics,
            );
          },
        },
        config,
      );
    }
    return { ...best, diagnostics: { ...best.diagnostics, truncated } };
  };
  return {
    get config() {
      return config;
    },
    solve(query, options) {
      return submit(() => solve(query, options));
    },
    solveBatch(queries, options) {
      return submit(async () => {
        options?.signal?.throwIfAborted();
        const origins = motion?.contacts(queries.flatMap((q) => q.starts));
        let offset = 0;
        const results: RouteResult[] = [];
        for (const query of queries) {
          const end = offset + query.starts.length;
          results.push(await solve(query, options, origins?.slice(offset, end)));
          offset = end;
        }
        return results;
      });
    },
    close() {
      closing ??= Promise.allSettled(active).then(() => {
        if (ownedCache && scene) {
          ownedCache.clear();
          releaseSupportCaches(scene.ground.surfaces);
        }
        scene = null;
        cache = null;
        motion = undefined;
      });
      return closing;
    },
  };
}
