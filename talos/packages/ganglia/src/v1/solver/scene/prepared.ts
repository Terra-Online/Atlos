import type { Vec3, Wall } from '#@/src/geometry.ts';
import { createGoalProjector, type GoalProjector } from '#@/src/model/goals.ts';
import { toRoute, type PrepareMotion } from '#@/src/model/plan.ts';
import type { JumpModel, LocomotionOptions } from '#@/src/movement.ts';
import type { GroundArrival, Route } from '#@/src/route.ts';
import { checkpoint } from '#@/src/solver/checkpoint.ts';
import type {
  PreparedRouteSolver,
  RouteQuery,
  RouteResult,
  SolveOptions,
} from '#@/src/solver/contract.ts';
import type { GangliaV1Config } from '#@/src/solver/ganglia-v1.ts';
import type {
  Corridor,
  SceneTerminal,
  SceneResources,
  SceneNavigation,
  WindowJob,
} from '#@/src/solver/resources.ts';
import { validateWaypoints } from '#@/src/v1/route/jump-planner.ts';
import { createCandidatePlanner } from '#@/src/v1/search/candidate-planner.ts';
import { replay, replayScene, type Ruling } from '#@/src/v1/solver/motion.ts';
import { composeRoutes, admitAuthoredStart } from '#@/src/v1/solver/route-result.ts';
import {
  discoverAirborneEntries,
  loadAirborneWindow,
  type AirborneWindow,
  type Entry,
} from '#@/src/v1/solver/scene/airborne.ts';
import { discoverRopeTerminal } from '#@/src/v1/solver/scene/rope-terminal.ts';
import { createSceneMotion, routeSnapshot } from '#@/src/v1/solver/scene/snapshot.ts';
import { createWindowGroundCache, createWindowRoute } from '#@/src/v1/solver/window-route.ts';

type Complete = Extract<Route, { status: 'complete' }>;

function selectSceneTerminal<T extends SceneTerminal>(
  terminals: readonly T[],
  starts: GroundArrival[],
  speed: number,
): T | undefined {
  const estimate = (asset: SceneTerminal) =>
    asset.route.cost +
    Math.min(
      ...starts
        .filter((a) => a.state === 'available')
        .map((a) => a.cost + distance(a.position, asset.route.points[0]) / speed),
    );
  return [...terminals].sort((a, b) => estimate(a) - estimate(b))[0];
}
const distance = (a: Vec3, b: Vec3) => Math.hypot(...a.map((v, i) => v - b[i]));
const contacts = (evidence: unknown[]): NonNullable<RouteResult['supportBoxes']> =>
  evidence.flatMap((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !('supportBoxes' in item) ||
      !Array.isArray(item.supportBoxes)
    )
      return [];
    // Physical adapters return the solver's own display evidence, not arbitrary renderer data.
    return item.supportBoxes as NonNullable<RouteResult['supportBoxes']>;
  });

/** Full query orchestration. Only immutable input preparation may be shared between solves. */
export function prepareSceneRouteSolver<Source, Job extends WindowJob>(
  input: { scene: string; source: Source; walls: Wall[]; navigation: SceneNavigation },
  resources: SceneResources<Source, Job>,
  config: GangliaV1Config,
  locomotion: LocomotionOptions,
  prepare?: PrepareMotion,
): PreparedRouteSolver<GangliaV1Config> {
  const { navigation, ...scene } = input;
  const planner = createCandidatePlanner(navigation);
  let projectGoal: GoalProjector | undefined;
  const groundCache = createWindowGroundCache();
  const motion = prepare && createSceneMotion(prepare);
  const maxAttempts = config.maxAttempts,
    concurrency = config.batchConcurrency;
  let transport: ReturnType<NonNullable<typeof resources.movingTransfers>> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const batches = new Set<Promise<readonly RouteResult[]>>();
  const active = new Set<Promise<RouteResult>>();
  const runLeg = async (query: RouteQuery, options: SolveOptions): Promise<RouteResult> => {
    validateWaypoints(query.waypoints);
    const excludedEdges: (number | string)[] = [],
      excludedArrivals = new Set<string>();
    let lastReason: string | undefined;
    let failure: Exclude<Ruling, { status: 'valid' }> | undefined;
    let incumbent: RouteResult | undefined;
    // An early plan is an answer for the caller. Only completed comparisons
    // may influence the search's candidate ordering and retry decisions.
    let delivered: RouteResult | undefined;
    const deliver = (result: RouteResult, optimizing: boolean) => {
      if (delivered?.route.status === 'complete') {
        if (
          result.partial ||
          result.route.status !== 'complete' ||
          result.route.cost > delivered.route.cost
        )
          return;
        // Keep the completed search diagnostics on an equal-cost result,
        // without reporting the same cost as another improvement.
        if (result.route.cost === delivered.route.cost) {
          if (result === incumbent) delivered = result;
          return;
        }
      }
      options.onEvent?.({ type: 'candidate', result: structuredClone(result), optimizing });
      if (!result.partial) delivered = result;
    };
    let partial: RouteResult | undefined,
      attempts = 0;
    let truncated = false;
    const stopped = (reason: string, limited = false): RouteResult =>
      delivered || partial
        ? {
            ...(delivered ?? partial!),
            reason,
            diagnostics: {
              ...(delivered ?? partial)?.diagnostics,
              ...(!delivered && failure && { motionFailure: failure }),
              truncated: truncated || limited || Boolean(delivered?.diagnostics.truncated),
              candidateAttempts: attempts,
            },
          }
        : {
            route: { status: 'no-verified-route' },
            connections: [],
            reason:
              failure && reason !== 'aborted' ? `${failure.status}/${failure.reason}` : reason,
            diagnostics: {
              truncated: truncated || limited,
              candidateAttempts: attempts,
              ...(failure && { motionFailure: failure }),
            },
          };
    const cancelled = () => options.signal?.aborted;
    if (prepare && !resources.physical) return stopped('missing-physical-snapshot');
    const progress = (phase: 'search' | 'validate') =>
      options.onEvent?.({ type: 'progress', phase });
    try {
      const terminals = query.interaction?.airborne
        ? await resources.terminals?.(query)
        : undefined;
      let terminal = selectSceneTerminal(
        terminals ?? [],
        query.starts,
        locomotion.sprintSpeed ?? locomotion.speed,
      );
      let goalWindow: Promise<AirborneWindow<Job> | undefined> | undefined;
      const loadGoalWindow = () =>
        (goalWindow ??= loadAirborneWindow(scene, resources, config, query, options));
      if (!terminal && query.interaction?.airborne && resources.physical) {
        const found = await discoverRopeTerminal(
          scene,
          navigation,
          (projectGoal ??= createGoalProjector(navigation.surfaces)),
          resources,
          config,
          query,
          options,
          loadGoalWindow,
        );
        if (found && found.route.status === 'complete') {
          const { snapshot, ...candidate } = found;
          const proof = motion && replay(motion.get(snapshot), query, found.route);
          if (proof && proof.status !== 'valid') failure = proof;
          else {
            const result = proof
              ? {
                  ...candidate,
                  route: proof.route,
                  plan: proof.plan,
                  supportBoxes: proof.supportBoxes,
                }
              : candidate;
            options.onEvent?.({ type: 'candidate', result, optimizing: false });
            return result;
          }
        }
      }
      let goal = terminal?.route.points[0] ?? query.goal;
      let bind: ((route: Complete) => boolean) | undefined;
      let discoveryTried = false;
      let entries: Entry[] = [];
      const discover = async () => {
        if (incumbent || (terminal && !bind) || !query.interaction?.airborne) return false;
        if (!discoveryTried) {
          discoveryTried = true;
          entries = await discoverAirborneEntries(
            scene,
            resources,
            config,
            query,
            options,
            loadGoalWindow,
          );
        }
        // Entry proximity alone can favor a roof that the original arrivals
        // cannot approach. Rank current entry proposals through the scene graph;
        // the ordinary window search still owns complete physical admission.
        const ranked = entries
          .map((entry) => {
            const approach = planner.plan(query.starts, entry.route.points[0]);
            return {
              entry,
              score: approach.status === 'candidate' ? approach.score + entry.route.cost : Infinity,
            };
          })
          .sort((a, b) => a.score - b.score);
        const selected = ranked.find((candidate) => Number.isFinite(candidate.score))?.entry;
        if (!selected) return false;
        entries = entries.filter((entry) => entry.id !== selected.id);
        terminal = selected;
        bind = selected.bind;
        truncated = true;
        goal = terminal.route.points[0];
        partial = undefined;
        excludedEdges.length = 0;
        excludedArrivals.clear();
        return true;
      };
      const estimate = (arrival: GroundArrival) =>
        arrival.cost +
        distance(arrival.position, query.goal) / Math.max(locomotion.speed, locomotion.sprintSpeed);
      let triedTransport = false,
        triedBoundaryGuide = false;
      candidates: for (; attempts < maxAttempts;) {
        if (cancelled()) return stopped('aborted', true);
        let starts = query.starts.filter(
          (a) => a.state === 'available' && !excludedArrivals.has(a.id),
        );
        if (incumbent?.route.status === 'complete') {
          const cost = incumbent.route.cost;
          // This is an exploration heuristic, not a physical lower bound: devices
          // and boosts can beat straight-line sprint estimates. Keep truncation explicit.
          const promising = starts.filter((a) => estimate(a) < cost);
          truncated ||= promising.length < starts.length;
          starts = promising.sort((a, b) => estimate(a) - estimate(b)).slice(0, 1);
        }
        if (!starts.length)
          return stopped(
            incumbent ? 'anchor-comparison-complete' : (lastReason ?? 'no-available-arrival'),
          );
        attempts++;
        await checkpoint(options.signal);
        progress('search');
        if (cancelled()) return stopped('aborted', true);
        const facilities =
          !triedTransport && !terminal && query.interaction && resources.movingTransfers
            ? planner.moving(
                starts,
                goal,
                query.interaction,
                await (transport ??= resources.movingTransfers().catch((error) => {
                  transport = undefined;
                  throw error;
                })),
              )
            : undefined;
        triedTransport = true;
        const jumpModel: JumpModel | undefined =
          !facilities && !terminal && !triedBoundaryGuide && !query.interaction?.airborne
            ? resources.jumpModel
            : undefined;
        triedBoundaryGuide ||= Boolean(jumpModel);
        const proposal =
          facilities ??
          planner.plan(starts, goal, {
            excludedEdges,
            interaction: terminal ? undefined : query.interaction,
            jumpModel,
          });
        await checkpoint(options.signal);
        if (cancelled()) return stopped('aborted', true);
        if (proposal.status !== 'candidate') {
          if (jumpModel) {
            attempts--;
            continue;
          }
          if (await discover()) continue;
          if (!incumbent) return stopped('no-global-candidate');
          excludedArrivals.add(starts[0].id);
          continue;
        }
        const boundaryGuide = Boolean(
          jumpModel && proposal.unresolved.some((edge) => edge.key?.startsWith('["transfer",')),
        );
        const arrival = proposal.arrival;
        const candidate = (
          route: Complete,
          partial: boolean,
          supportBoxes: RouteResult['supportBoxes'],
          limited = truncated,
        ): RouteResult => ({
          route,
          connections: [],
          partial,
          arrival,
          supportBoxes,
          diagnostics: {
            truncated:
              limited || Boolean(route.search?.truncated || route.locomotion?.search?.truncated),
            candidateAttempts: attempts,
            ...(boundaryGuide && { candidateGuide: 'source-boundaries' }),
          },
        });
        const window = createWindowRoute(
          resources,
          {
            ...scene,
            arrival,
            target: goal,
            interaction: terminal ? undefined : query.interaction,
            walls: scene.walls,
            waypoints: query.waypoints,
            solverConfig: config,
          },
          proposal.points,
          {
            ...config,
            locomotion,
            transportGuide: Boolean(facilities),
            onPlan:
              motion && !terminal
                ? (plan, snapshot) => {
                    if (plan.start !== arrival.id || cancelled()) return;
                    const [proof] = motion.get(snapshot).execute([{ query, plan }]);
                    if (proof.status === 'error')
                      throw new Error(
                        `Motion execution failed at action ${proof.index}: ${proof.reason}`,
                      );
                    if (
                      proof.status !== 'valid' ||
                      proof.arrival.id !== arrival.id ||
                      proof.arrival.cost !== arrival.cost
                    )
                      return;
                    const route = toRoute(proof);
                    deliver(
                      {
                        ...candidate(route, false, proof.supportBoxes, true),
                        plan,
                        groundedTarget: route.points.at(-1),
                      },
                      true,
                    );
                  }
                : undefined,
            transfers: proposal.path?.filter((edge) => edge.unresolved).map((edge) => edge.points),
          },
          groundCache,
        );
        const publish = async (
          route: Complete,
          evidence: unknown[],
          stage: 'partial' | 'optimizing' | 'complete',
          corridors: Corridor[] = [],
        ): Promise<RouteResult | undefined> => {
          const isPartial = stage === 'partial';
          if (!isPartial)
            route = admitAuthoredStart(
              route,
              arrival,
              navigation.options.maxVertical,
              locomotion,
              evidence,
            );
          const result = candidate(route, isPartial, contacts(evidence));
          if (!isPartial) {
            if (motion) {
              const scopes: Pick<Corridor, 'bounds' | 'tiles'>[] = [...corridors];
              const goalSnapshot = terminal && (await loadGoalWindow())?.snapshot;
              if (goalSnapshot && goalSnapshot.coverage !== 'complete')
                scopes.push(goalSnapshot.coverage);
              const snapshot =
                goalSnapshot?.coverage === 'complete'
                  ? goalSnapshot
                  : await routeSnapshot(
                      resources,
                      {
                        ...scene,
                        arrival,
                        target: query.goal,
                        interaction: query.interaction,
                        solverConfig: config,
                        waypoints: query.waypoints,
                      },
                      scopes,
                      route.points,
                      config.margin,
                      options.signal,
                    );
              if (!snapshot) {
                failure = { status: 'missing', reason: 'physical-snapshot', index: 0 };
                return;
              }
              options.signal?.throwIfAborted();
              const proof = replayScene(motion.get(snapshot), query, route, evidence);
              if (proof.status !== 'valid') {
                failure = proof;
                return;
              }
              result.plan = proof.plan;
              route = proof.route;
              result.route = route;
              result.supportBoxes = proof.supportBoxes;
              result.groundedTarget = route.points.at(-1);
            }
            if (incumbent?.route.status === 'complete' && route.cost >= incumbent.route.cost)
              return incumbent;
            incumbent = result;
          }
          deliver(result, stage !== 'complete' || query.starts.length > 1);
          return result;
        };
        if (!partial && !incumbent) {
          if (terminal)
            partial = await publish(
              terminal.route,
              [{ supportBoxes: terminal.supportBoxes }],
              'partial',
            );
          else {
            while (!cancelled()) {
              const tail = await window.advanceTail({ signal: options.signal });
              if ('diagnostics' in tail) truncated ||= tail.diagnostics.truncated;
              if (tail.status === 'partial') {
                if (tail.coversStart) {
                  const route = {
                    ...tail.route,
                    start: arrival.id,
                    arrivalCost: arrival.cost,
                    cost: tail.route.cost - tail.route.arrivalCost + arrival.cost,
                  };
                  if (!(await publish(route, tail.evidence, 'complete', tail.corridors))) break;
                  excludedArrivals.add(arrival.id);
                  partial = undefined;
                  continue candidates;
                }
                // A whole approach can begin at a different height from the
                // authored origin. Replay the original request before exposing
                // it, then keep the forward window and its improvements.
                if (
                  motion &&
                  tail.projectedStart &&
                  (await publish(tail.route, tail.evidence, 'optimizing', tail.corridors))
                )
                  break;
                partial = await publish(tail.route, tail.evidence, 'partial');
                break;
              }
              if (tail.status !== 'pending') {
                if (await discover()) continue candidates;
                break;
              }
              progress('validate');
              await resources.wait(options.signal);
            }
          }
        }
        let lastPreviewPiece: Complete | undefined;
        while (!cancelled()) {
          const result = await window.advance({ signal: options.signal });
          truncated ||= result.diagnostics.truncated;
          if (result.status === 'complete') {
            const route = terminal
              ? composeRoutes([result.route, terminal.route], locomotion)
              : result.route;
            if (route.status !== 'complete') return stopped('terminal-composition');
            if (bind && !bind(route)) {
              excludedArrivals.add(arrival.id);
              continue candidates;
            }
            const published = await publish(
              route,
              [...result.evidence, ...(terminal ? [{ supportBoxes: terminal.supportBoxes }] : [])],
              'complete',
              result.corridors,
            );
            if (published) {
              excludedArrivals.add(arrival.id);
              partial = undefined;
              continue candidates;
            }
          }
          if (result.status === 'pending') {
            const piece = result.pieces.at(-1);
            if (options.onPreview && !delivered && piece && piece !== lastPreviewPiece) {
              lastPreviewPiece = piece;
              options.onPreview(result.pieces.flatMap((part) => part.segments));
            }
            progress('validate');
            await resources.wait(options.signal);
            continue;
          }
          if (cancelled()) return stopped('aborted', true);
          lastReason = result.status === 'complete' ? failure?.reason : result.reason;
          if (facilities || boundaryGuide) {
            // The guide's failure belongs to that proposal. Keep an available
            // target approach and the ordinary search budget for the retry.
            attempts--;
            break;
          }

          if (await discover()) continue candidates;
          const edge = proposal.path?.find(
            (edge) =>
              edge.unresolved &&
              !excludedEdges.includes(edge.key ?? edge.index) &&
              edge.points.some((point) =>
                (result.status === 'complete' ? result.route.points : result.window.points).some(
                  (candidate) => distance(point, candidate) < 1e-5,
                ),
              ),
          );
          if (edge) excludedEdges.push(edge.key ?? edge.index);
          else excludedArrivals.add(arrival.id);
          if (attempts >= maxAttempts) return stopped(lastReason ?? 'candidate-budget', true);
          break;
        }
        if (cancelled()) return stopped('aborted', true);
      }
      return stopped('candidate-budget', true);
    } catch (error) {
      if (cancelled()) return stopped('aborted', true);
      // Native preparation, binding and execution failures are infrastructure
      // errors, even when an earlier alternative produced a preview.
      if (motion) throw error;
      if (incumbent || partial)
        return stopped(error instanceof Error ? error.message : String(error), true);
      throw error;
    }
  };
  const submit = (query: RouteQuery, options: SolveOptions = {}) => {
    const task = runLeg(query, options);
    active.add(task);
    void task.then(
      () => active.delete(task),
      () => active.delete(task),
    );
    return task;
  };
  return {
    get config() {
      return config;
    },
    solve(query, options) {
      return closed ? Promise.reject(new Error('Scene solver is closed')) : submit(query, options);
    },
    solveBatch(queries, options) {
      if (closed) return Promise.reject(new Error('Scene solver is closed'));
      const batch = (async () => {
        const results: RouteResult[] = new Array(queries.length);
        let next = 0;
        const lanes = Array.from({ length: Math.min(concurrency, queries.length) }, async () => {
          while (next < queries.length) {
            const index = next++;
            results[index] = await submit(queries[index], options);
          }
        });
        const settled = await Promise.allSettled(lanes);
        const failure = settled.find((value) => value.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
        return results;
      })();
      batches.add(batch);
      void batch.then(
        () => batches.delete(batch),
        () => batches.delete(batch),
      );
      return batch;
    },
    close() {
      closing ??= (async () => {
        closed = true;
        await Promise.allSettled(batches);
        await Promise.allSettled(active);
        groundCache.clear();
        motion?.clear();
        await resources.close?.();
      })();
      return closing;
    },
  };
}
