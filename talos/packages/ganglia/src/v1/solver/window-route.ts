import type { Surface, Vec3 } from '#@/src/geometry.ts';
import { createGoalProjector, findGoalHit } from '#@/src/model/goals.ts';
import type { LocomotionOptions } from '#@/src/movement.ts';
import type { GroundOptions, Route } from '#@/src/route.ts';
import type {
  WindowRequest,
  WindowJob,
  Corridor,
  WindowResources,
  SceneResources,
} from '#@/src/solver/resources.ts';
import { catalogEvidenceRevision, isActionCatalogFrozen } from '#@/src/v1/route/action-catalog.ts';
import { pruneGroundDetours } from '#@/src/v1/route/ground-detours.ts';
import { createGroundPlanner } from '#@/src/v1/route/ground.ts';
import { releaseSupportCaches } from '#@/src/v1/solver/physical/support-cache.ts';
import { physicalWork } from '#@/src/v1/solver/physical/work.ts';
import { composeRoutes } from '#@/src/v1/solver/route-result.ts';
import {
  createPhysicalNogoodCache,
  type PhysicalNogoodCache,
} from '#@/src/v1/solver/scene/budget.ts';
type Complete = Extract<Route, { status: 'complete' }>;
type CompletedWindow = {
  status: 'complete';
  route: Complete;
  pieces: Complete[];
  evidence: unknown[];
  diagnostics: { truncated: boolean };
};
type WindowBuilder<Request extends WindowRequest, Job extends WindowJob> = WindowResources<
  Request,
  Job
> &
  Pick<SceneResources<Request['source'], Job>, 'physical'>;
type PreparedGround = {
  surfaces: Surface[];
  options: GroundOptions;
  project: ReturnType<typeof createGoalProjector>;
  planner?: ReturnType<typeof createGroundPlanner>;
};

export type CoveringWindowCounters = {
  tailCoveringStarts: number;
  tailCoveringCompletes: number;
  forwardReuses: number;
  forwardReuseSkips: number;
};
let coveringWindowCounters: CoveringWindowCounters | undefined;

/** Attach a counter sink for a serial request in an instrumented solver worker. */
export function setCoveringWindowCounters(counters?: CoveringWindowCounters) {
  coveringWindowCounters =
    counters &&
    typeof process !== 'undefined' &&
    process.env.GANGLIA_COVERING_WINDOW_COUNTERS === '1'
      ? counters
      : undefined;
}

/** One immutable resource snapshot, owned by a solver with fixed walls and locomotion.
 * Ground planning is synchronous, so concurrent queries can reuse its preparation.
 * A resource key change replaces the slot while existing queries finish their work.
 */
export function createWindowGroundCache() {
  let current: { key: string; value: Promise<PreparedGround> } | undefined;
  const clear = () => {
    // A retired load can finish later. Its projector owns its snapshot, so only
    // release the raw-input lookup memos after preparation has completed.
    if (current)
      void current.value.then(
        (data) => releaseSupportCaches(data.surfaces),
        () => {},
      );
    current = undefined;
  };
  return {
    get(key: string, load: () => Promise<{ surfaces: Surface[]; options: GroundOptions }>) {
      if (current?.key !== key) {
        clear();
        const value = load().then((data) => ({
          ...data,
          project: createGoalProjector(data.surfaces),
        }));
        current = { key, value };
        void value.catch(() => {
          if (current?.value === value) current = undefined;
        });
      }
      return current.value;
    },
    clear,
  };
}

export type WindowConfig = {
  tileSpan: number;
  gridSpan: number;
  maxTiles: number;
  margin: number;
  locomotion: LocomotionOptions;
  /** Vertical candidate projection allowance. Horizontal deviation stays within 0.5 m. */
  maxTargetError?: number;
  /** Unknown/action trajectories are indivisible; only ground guide spans may be split. */
  transfers?: Vec3[][];
  /** Seek a layout-independent prefix when the guide already contains a transport. */
  transportGuide?: boolean;
};
const interpolate = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const distance = (a: Vec3, b: Vec3) => Math.hypot(...a.map((v, i) => v - b[i]));

/** Poll one bounded region at a time. Candidate points only select windows;
 * completion requires physical routes and one continuous resource schedule. */
export function createWindowRoute<Request extends WindowRequest, Job extends WindowJob>(
  builder: WindowBuilder<Request, Job>,
  request: Request,
  points: Vec3[],
  settings: WindowConfig,
  groundCache = createWindowGroundCache(),
  nogoods: PhysicalNogoodCache = createPhysicalNogoodCache(),
) {
  const physicalTileSpan = settings.tileSpan;
  if (
    !Number.isFinite(settings.tileSpan) ||
    settings.tileSpan <= 0 ||
    !Number.isFinite(settings.gridSpan) ||
    settings.gridSpan <= 0 ||
    !points.length ||
    points.some((p) => p.length !== 3 || !p.every(Number.isFinite)) ||
    !Number.isInteger(settings.maxTiles) ||
    settings.maxTiles < 1 ||
    settings.maxTiles > 512 ||
    !Number.isFinite(settings.margin) ||
    settings.margin <= 0
  )
    throw new Error('Invalid route window settings');
  const protectedEdges = new Set(
    (settings.transfers ?? []).flatMap((path) =>
      path.slice(1).map((p, i) => JSON.stringify([path[i], p])),
    ),
  );
  const candidates: Vec3[] = [];
  for (let i = 0; i < points.length; i++) {
    const point = points[i],
      previous = points[i - 1];
    // Ground straightening can leave a kilometre-long guide edge. Window
    // boundaries must not depend on the original polygon-centre density.
    const steps =
      previous && !protectedEdges.has(JSON.stringify([previous, point]))
        ? Math.max(
            1,
            Math.ceil(
              Math.hypot(point[0] - previous[0], point[2] - previous[2]) / (physicalTileSpan / 2),
            ),
          )
        : 1;
    if (previous)
      for (let step = 1; step < steps; step++)
        candidates.push(interpolate(previous, point, step / steps));
    candidates.push([...point]);
  }
  if (distance(candidates.at(-1)!, request.target) > 1e-6) candidates.push([...request.target]);
  return createWindowSearch(builder, request, candidates, settings, groundCache, nogoods);
}

function createWindowSearch<Request extends WindowRequest, Job extends WindowJob>(
  builder: WindowBuilder<Request, Job>,
  request: Request,
  candidates: Vec3[],
  settings: WindowConfig,
  groundCache: ReturnType<typeof createWindowGroundCache>,
  nogoods: PhysicalNogoodCache,
) {
  const physicalTileSpan = settings.tileSpan;
  const gridSpan = settings.gridSpan;
  const tiles = (a: Vec3, b: Vec3, margin: number) =>
    [0, 2].reduce(
      (count, axis) =>
        count *
        (Math.ceil(
          (Math.ceil((Math.max(a[axis], b[axis]) + margin) / gridSpan) * gridSpan) /
            physicalTileSpan,
        ) -
          Math.floor(
            (Math.floor((Math.min(a[axis], b[axis]) - margin) / gridSpan) * gridSpan) /
              physicalTileSpan,
          )),
      1,
    );
  const pieces: Complete[] = [];
  const evidence: unknown[] = [];
  const failures = new Map<string, string>();
  // Track the last stage-2 nogood key stored by this window so pending/aborted
  // ground transitions invalidate only that uncertain entry while preserving
  // certified cross-attempt/cross-expansion nogoods in the query-scoped cache.
  let lastPhysicalKey: string | undefined;
  let widerDeviceTrial = false;
  const checkedPlain = new Set<string>();
  let truncated = false;
  let cursor = 0,
    end = -1,
    stage = 0,
    expansion = 0,
    running = false;
  let position = request.arrival.position;
  const windowBounds = (last: number, start = position, first = cursor) => {
    const min: Vec3 = [...start],
      max: Vec3 = [...start];
    for (let i = first; i <= last; i++)
      for (const axis of [0, 2]) {
        min[axis] = Math.min(min[axis], candidates[i][axis]);
        max[axis] = Math.max(max[axis], candidates[i][axis]);
      }
    return { min, max };
  };
  const stages = ['walking', 'devices', 'all'] as const;
  const progress = (status: 'pending' | 'incomplete', reason?: string) => ({
    status,
    reason,
    diagnostics: { truncated },
    completedWindows: evidence.length,
    cursor,
    position,
    pieces: [...pieces],
    evidence: [...evidence],
    failures: [...failures],
    window: {
      firstPoint: cursor,
      lastPoint: end,
      points: candidates.slice(cursor, end + 1),
      stage: stages[stage],
      start: position,
      target: candidates[end],
      margin: settings.margin * (expansion + 1),
    },
  });
  let tail: ReturnType<typeof createWindowSearch<Request, Job>> | undefined;
  let tailCoversStart = false;
  // Null marks a completed handoff already considered by the forward search.
  let completedCoveringForward: CompletedWindow | null | undefined;
  let compactChecked = false;
  let compact: ReturnType<typeof createWindowSearch<Request, Job>> | undefined;
  return {
    async advanceTail(options: { signal?: AbortSignal } = {}): Promise<
      | (ReturnType<typeof progress> & { coversStart?: boolean })
      | { status: 'incomplete'; reason: string; coversStart?: boolean }
      | {
          status: 'partial';
          route: Complete;
          start: Vec3;
          end: Vec3;
          evidence: unknown[];
          diagnostics: { truncated: boolean };
          coversStart: boolean;
        }
    > {
      if (!tail) {
        let first = candidates.length - 1;
        const target = candidates.at(-1)!;
        const min: Vec3 = [...target],
          max: Vec3 = [...target];
        while (first > 0) {
          const point = candidates[first - 1];
          for (const axis of [0, 2]) {
            min[axis] = Math.min(min[axis], point[axis]);
            max[axis] = Math.max(max[axis], point[axis]);
          }
          if (tiles(min, max, settings.margin) > settings.maxTiles) break;
          first--;
        }
        if (first === candidates.length - 1)
          return { status: 'incomplete' as const, reason: 'tail-coverage-budget' };
        // A later visit to the same coordinates does not cover the omitted prefix.
        // Explicit support ranges require the original arrival's own projection proof.
        tailCoversStart =
          first === 0 &&
          request.arrival.state === 'available' &&
          request.arrival.groundRange === undefined &&
          candidates[first].every((value, axis) => value === request.arrival.position[axis]);
        if (tailCoversStart) {
          // The canonical guide fits from the authored start, so the compact
          // path cannot precede this forward search.
          const bounds = windowBounds(candidates.length - 1, request.arrival.position, 0);
          tailCoversStart = tiles(bounds.min, bounds.max, settings.margin) <= settings.maxTiles;
        }
        if (tailCoversStart) {
          if (coveringWindowCounters) coveringWindowCounters.tailCoveringStarts++;
          tail = createWindowSearch(builder, request, candidates, settings, groundCache, nogoods);
        } else {
          tail = createWindowRoute(
            builder,
            {
              ...request,
              arrival: {
                id: 'target-approach',
                position: candidates[first],
                cost: 0,
                state: 'available',
              },
            },
            candidates.slice(first + 1),
            settings,
            groundCache,
            nogoods,
          );
        }
      }
      const result = await tail.advance(options);
      // A synthetic target approach is optional evidence. Its action discovery
      // must not starve the original source's device and movement stages.
      if (!tailCoversStart && result.status === 'pending' && result.window.stage !== 'walking')
        return { status: 'incomplete' as const, reason: 'target-approach-walking-miss' };
      if (result.status === 'complete') {
        if (tailCoversStart && completedCoveringForward === undefined) {
          completedCoveringForward = result;
          if (coveringWindowCounters) coveringWindowCounters.tailCoveringCompletes++;
        }
        return {
          status: 'partial',
          route: result.route,
          start: result.route.points[0],
          end: result.route.points.at(-1)!,
          evidence: result.evidence,
          diagnostics: result.diagnostics,
          coversStart:
            tailCoversStart &&
            result.route.points[0].every((value, axis) => value === request.arrival.position[axis]),
        };
      }
      return result.status === 'incomplete' ? { ...result, coversStart: tailCoversStart } : result;
    },
    async advance({
      maxWindows = Infinity,
      signal,
    }: { maxWindows?: number; signal?: AbortSignal } = {}): Promise<
      ReturnType<typeof progress> | CompletedWindow
    > {
      if (running) throw new Error('Window query already running');
      running = true;
      try {
        if (signal?.aborted) {
          if (completedCoveringForward && coveringWindowCounters)
            coveringWindowCounters.forwardReuseSkips++;
          return progress('incomplete', 'aborted');
        }
        if (!compactChecked) {
          compactChecked = true;
          // A coarse detour can split an authored ride even when its real
          // endpoints fit one existing window. Provider facts select this
          // opportunity; the ordinary native solver still admits every action.
          const guide = windowBounds(candidates.length - 1);
          if (
            builder.physical &&
            request.arrival.state === 'available' &&
            !request.interaction?.airborne &&
            tiles(request.arrival.position, request.target, settings.margin) <= settings.maxTiles &&
            tiles(guide.min, guide.max, settings.margin) > settings.maxTiles
          ) {
            const physical = builder.physical.bind(builder);
            let eligible: boolean | undefined;
            compact = createWindowRoute(
              {
                query: builder.query.bind(builder),
                key: builder.key.bind(builder),
                ground: builder.ground.bind(builder),
                route: builder.route.bind(builder),
                physicalRevision: builder.physicalRevision?.bind(builder),
                physical,
                async solve(job, local, start, work, options) {
                  if (eligible === undefined) {
                    const snapshot = await physical(job, local);
                    const facts = snapshot.input.devices;
                    const reachesGoal = (point: Vec3) =>
                      request.interaction
                        ? Boolean(findGoalHit([point, point], request.target, request.interaction))
                        : distance(point, request.target) <= 1e-6;
                    eligible = Boolean(
                      facts?.movingSupports?.some(
                        (support) =>
                          support.id === request.arrival.id &&
                          support.assumption === 'phase-free-swept-support' &&
                          !support.circular &&
                          support.transfers.some((transfer) => {
                            if (
                              !(
                                transfer.speed !== null &&
                                Number.isFinite(transfer.speed) &&
                                transfer.speed > 0
                              )
                            )
                              return false;
                            return [
                              [transfer.from, transfer.to],
                              [transfer.to, transfer.from],
                            ].some(([from, to]) => {
                              if (
                                from[0] !== request.arrival.position[0] ||
                                from[2] !== request.arrival.position[2]
                              )
                                return false;
                              const feet: Vec3 = [to[0], to[1] + 0.01, to[2]];
                              return reachesGoal(feet);
                            });
                          }),
                      ) ||
                      facts?.ropes.some((pair) => {
                        if (pair.bottom !== request.arrival.id) return false;
                        const lower = facts.devices.find((device) => device.id === pair.bottom);
                        const upper = facts.devices.find((device) => device.id === pair.top);
                        return Boolean(
                          lower?.resolved &&
                          upper?.resolved &&
                          lower.unitScale &&
                          upper.unitScale &&
                          lower.goal &&
                          upper.goal &&
                          Number.isFinite(lower.speed) &&
                          lower.speed > 0 &&
                          Number.isFinite(lower.overhead) &&
                          lower.overhead >= 0 &&
                          findGoalHit(
                            [request.arrival.position, request.arrival.position],
                            lower.goal.position,
                            lower.goal.interaction,
                          ) &&
                          reachesGoal(upper.goal.position),
                        );
                      }),
                    );
                  }
                  return eligible ? builder.solve(job, local, start, work, options) : null;
                },
              },
              request,
              [request.target],
              settings,
              groundCache,
              nogoods,
            );
          }
        }
        if (completedCoveringForward) {
          const completed = completedCoveringForward;
          completedCoveringForward = null;
          if (
            cursor === 0 &&
            pieces.length === 0 &&
            evidence.length === 0 &&
            !compact &&
            completed.evidence.length <= maxWindows
          ) {
            for (const piece of completed.pieces) pieces.push(piece);
            for (const entry of completed.evidence) evidence.push(entry);
            position = completed.route.points.at(-1)!;
            cursor = candidates.length;
            truncated ||= completed.diagnostics.truncated;
            if (coveringWindowCounters) coveringWindowCounters.forwardReuses++;
            return {
              status: 'complete',
              route: completed.route,
              pieces: [...pieces],
              evidence: [...evidence],
              diagnostics: { truncated },
            };
          }
          if (coveringWindowCounters) coveringWindowCounters.forwardReuseSkips++;
        }
        if (compact) {
          const result = await compact.advance({ maxWindows, signal });
          truncated ||= result.diagnostics.truncated;
          if (result.status === 'complete') return result;
          if (result.status === 'pending' && result.window.stage !== 'all') return result;
          // One walking/device attempt missed. Keep the original coarse guide
          // and its discovery stages rather than extending this local search.
          compact = undefined;
        }
        while (cursor < candidates.length - 1 && distance(position, candidates[cursor]) <= 1e-6)
          cursor++;
        if (cursor >= candidates.length) {
          const route = composeRoutes(pieces, settings.locomotion);
          return route.status === 'complete'
            ? {
                status: 'complete' as const,
                route,
                pieces: [...pieces],
                evidence: [...evidence],
                diagnostics: { truncated },
              }
            : progress('incomplete', 'route-composition');
        }
        if (evidence.length >= maxWindows) return progress('incomplete', 'window-budget');
        const margin = settings.margin * (widerDeviceTrial ? 2 : expansion + 1);
        if (end < cursor) {
          end = cursor;
          const bounds = windowBounds(end);
          while (end + 1 < candidates.length) {
            const next = candidates[end + 1];
            for (const axis of [0, 2]) {
              bounds.min[axis] = Math.min(bounds.min[axis], next[axis]);
              bounds.max[axis] = Math.max(bounds.max[axis], next[axis]);
            }
            if (tiles(bounds.min, bounds.max, margin) > settings.maxTiles) break;
            end++;
          }
        }
        const target = candidates[end];
        const bounds = windowBounds(end);
        if (tiles(bounds.min, bounds.max, margin) > settings.maxTiles)
          return progress('incomplete', 'coverage-budget');
        const key = JSON.stringify([position, target, margin, stage]);
        if (failures.has(key)) return progress('incomplete', failures.get(key));
        const lower = (axis: number) =>
          Math.floor((bounds.min[axis] - margin) / gridSpan) * gridSpan;
        const min: [number, number] = [lower(0), lower(2)];
        const upper = (axis: number) =>
          Math.ceil((bounds.max[axis] + margin) / gridSpan) * gridSpan;
        const max: [number, number] = [upper(0), upper(2)];
        const cells: Corridor['tiles'] = [];
        for (
          let x = Math.floor(min[0] / physicalTileSpan);
          x < Math.ceil(max[0] / physicalTileSpan);
          x++
        )
          for (
            let z = Math.floor(min[1] / physicalTileSpan);
            z < Math.ceil(max[1] / physicalTileSpan);
            z++
          )
            cells.push({ x, z });
        const corridor: Corridor = {
          kind: 'corridor-proposal',
          bounds: { min, max },
          tiles: cells,
          coarse: {
            regions: 0,
            edges: 0,
            path: [position, ...candidates.slice(cursor, end + 1)],
            halo: margin,
          },
        };
        const ground = await builder.query(request.scene, request.source, position, target, {
          startBuild: true,
          margin,
          corridor,
        });
        if (!ground || ground.status !== 'ready') {
          if (stage === 2 && lastPhysicalKey !== undefined) {
            nogoods.delete(lastPhysicalKey);
            lastPhysicalKey = undefined;
          }
          if (!ground) return progress('incomplete', 'builder-unavailable');
          return ground.status === 'failed'
            ? progress('incomplete', ground.message)
            : progress('pending');
        }
        const final = end === candidates.length - 1;
        let supportedTarget = target;
        // Final interactions carry their own approach proof; an earlier window's
        // cached ground must not authorize replacements in that approach.
        let windowGround: PreparedGround | undefined;
        if (!final || !request.interaction) {
          const groundKey = builder.key(ground);
          windowGround = await groundCache.get(groundKey, () => builder.ground(ground));
          const vertical = settings.maxTargetError ?? 3;
          // Intermediate coarse anchors may move to nearby support. A final
          // point goal only permits vertical projection; a nearest 3D point on
          // a slope would silently change the requested horizontal destination.
          const supports = windowGround.project(target, {
            maxVertical: vertical,
            ...(final
              ? {}
              : { interaction: { radius: Math.hypot(vertical, 0.5), maxVertical: vertical } }),
          });
          const support = supports.find(
            (hit) => Math.hypot(hit.position[0] - target[0], hit.position[2] - target[2]) <= 0.5,
          );
          if (support) supportedTarget = support.position;
        }
        const local: Request = {
          ...request,
          arrival: {
            ...request.arrival,
            position,
            cost: pieces.length ? 0 : request.arrival.cost,
            ...(pieces.length ? { groundRange: undefined } : {}),
          },
          target: supportedTarget,
          interaction: final ? request.interaction : undefined,
          // Caller hints retain their sequence; generated corridor hints share
          // the same bounded discovery budget rather than adding a second one.
          waypoints: [
            ...(request.waypoints ?? []),
            ...coarseWaypoints([corridor], Math.max(0, 128 - (request.waypoints?.length ?? 0))),
          ],
        };
        const evidenceRevision = stage === 2 ? catalogEvidenceRevision() : undefined;
        const revision =
          evidenceRevision === undefined ? undefined : builder.physicalRevision?.(ground);
        const physicalKey =
          revision === undefined
            ? undefined
            : JSON.stringify([
                revision,
                evidenceRevision,
                local.arrival,
                local.target,
                local.interaction,
                local.waypoints,
                local.walls,
                local.solverConfig,
              ]);
        const failed = physicalKey === undefined ? undefined : nogoods.get(physicalKey);
        let job: Job | null | undefined;
        // An intermediate device-only success can require a moved box even
        // when an ordinary jump would reach the same lift. Such a layout
        // cannot be joined to an independently planned suffix. Try bounded
        // ordinary discovery first and keep the existing device fallback.
        if (
          settings.transportGuide &&
          !final &&
          stage === 1 &&
          !failed &&
          !checkedPlain.has(key) &&
          local.solverConfig?.algorithm !== 'ganglia-v1-rust' &&
          local.solverConfig
        ) {
          const bounded = {
            ...local,
            solverConfig: {
              ...local.solverConfig,
              maxCandidates: Math.min(local.solverConfig.maxCandidates, 480),
              maxLinks: Math.min(local.solverConfig.maxLinks, 48),
              maxShortcutCandidates: 0,
            },
          };
          const trial = await builder.solve(ground, bounded, true, physicalWork(2), { signal });
          if (trial && trial.status !== 'ready' && trial.status !== 'failed')
            return progress('pending');
          checkedPlain.add(key);
          if (trial?.status === 'ready') {
            const candidate = builder.route(trial).route;
            if (candidate?.status === 'complete' && !candidate.placements?.length) job = trial;
          }
        }
        if (!failed && !job) {
          job = await builder.solve(
            ground,
            local,
            true,
            physicalWork(([0, 1, 2] as const)[stage]),
            { signal },
          );
          if (!job || job.status !== 'ready') {
            if (stage === 2 && lastPhysicalKey !== undefined) {
              nogoods.delete(lastPhysicalKey);
              lastPhysicalKey = undefined;
            }
            if (!job) return progress('incomplete', 'solver-unavailable');
            return job.status === 'failed'
              ? progress('incomplete', job.message)
              : progress('pending');
          }
        }
        if (signal?.aborted) return progress('incomplete', 'aborted');
        // Failure consumers use only reason/truncation, never a retained route or job.
        const result: ReturnType<typeof builder.route> = failed
          ? {
              reason: failed.reason,
              diagnostics: { truncated: failed.truncated },
            }
          : builder.route(job!);
        const route = result?.route;
        const diagnostics = result.diagnostics;
        const attemptTruncated =
          Boolean(
            diagnostics &&
            typeof diagnostics === 'object' &&
            'truncated' in diagnostics &&
            diagnostics.truncated === true,
          ) ||
          Boolean(
            route?.search?.truncated ||
            (route?.status === 'complete' && route.locomotion?.search?.truncated),
          );
        truncated ||= attemptTruncated;
        if (!failed && stage === 2) {
          if (physicalKey !== undefined && route && route.status !== 'complete') {
            nogoods.set(physicalKey, { reason: result.reason, truncated: attemptTruncated });
            lastPhysicalKey = physicalKey;
          } else if (lastPhysicalKey !== undefined) {
            nogoods.delete(lastPhysicalKey);
            lastPhysicalKey = undefined;
          }
        }
        if (route?.status === 'complete') {
          if (physicalKey !== undefined) nogoods.delete(physicalKey);
          lastPhysicalKey = undefined;
        }
        if (route?.status === 'complete') {
          const exit = route.points.at(-1)!;
          if (pieces.length && distance(position, route.points[0]) > 1e-4)
            return progress('incomplete', 'entry-discontinuity');
          if (
            !(final && request.interaction) &&
            (Math.abs(exit[1] - target[1]) > (settings.maxTargetError ?? 3) ||
              Math.hypot(exit[0] - target[0], exit[2] - target[2]) > (final ? 1e-6 : 0.5))
          ) {
            failures.set(key, 'target-projection-error');
          } else {
            // A device excursion can start in the preceding window and
            // return to its ground corridor in this one. Compare that
            // whole excursion before accepting the new route fragment.
            const previous = pieces.at(-1);
            const segments = [...(previous?.segments ?? []), ...route.segments];
            let accepted = route;
            let detours: { replacements: number; queries: number } | undefined;
            const length = (previous?.length ?? 0) + route.length;
            const direct = distance(previous?.points[0] ?? route.points[0], exit);
            if (
              // Frozen catalog queries use the physical pass for same-window pruning.
              // This approximate phase policy retains cross-window repairs and training.
              (previous || !isActionCatalogFrozen()) &&
              windowGround &&
              (segments.some((s) => s.mode !== 'walk') ||
                length > direct + 2 * windowGround.options.profile.radius)
            ) {
              const joined: Complete = {
                ...route,
                start: previous?.start ?? route.start,
                arrivalCost: previous?.arrivalCost ?? route.arrivalCost,
                cost: (previous?.cost ?? 0) + route.cost,
                length: (previous?.length ?? 0) + route.length,
                points: previous ? [...previous.points, ...route.points.slice(1)] : route.points,
                segments,
                boosts: [...(previous?.boosts ?? []), ...(route.boosts ?? [])],
                ...(route.goalHit
                  ? {
                      goalHit: {
                        ...route.goalHit,
                        segment: (previous?.segments.length ?? 0) + route.goalHit.segment,
                      },
                    }
                  : {}),
              };
              const planner = (windowGround.planner ??= createGroundPlanner(windowGround.surfaces, {
                ...windowGround.options,
                walls: [...windowGround.options.walls, ...request.walls],
                locomotion: settings.locomotion,
              }));
              const pruned = pruneGroundDetours(joined, planner, settings.locomotion);
              detours = { replacements: pruned.replacements, queries: pruned.queries };
              if (pruned.replacements && pruned.route.status === 'complete') {
                if (previous) pieces.pop();
                accepted = pruned.route;
              }
            }
            pieces.push(accepted);
            evidence.push({ ...result, ...(detours ? { detours } : {}) });
            position = exit;
            cursor = end + 1;
            end = -1;
            stage = 0;
            expansion = 0;
            widerDeviceTrial = false;
            return progress('pending');
          }
        } else {
          if (!widerDeviceTrial) failures.set(key, result?.reason ?? 'no-verified-route');
          // Placement needs the source collider inside the loaded snapshot. Try the
          // existing expanded window before exploring jumps in a clipped layout.
          if (
            !widerDeviceTrial &&
            stage === 1 &&
            !expansion &&
            diagnostics &&
            typeof diagnostics === 'object' &&
            'needsFollowingSourceCoverage' in diagnostics &&
            diagnostics.needsFollowingSourceCoverage === true &&
            tiles(bounds.min, bounds.max, settings.margin * 2) <= settings.maxTiles
          ) {
            widerDeviceTrial = true;
            return progress('pending');
          }
        }
        widerDeviceTrial = false;
        if (stage < stages.length - 1) {
          stage++;
          return progress('pending');
        }
        if (expansion === 0) {
          expansion++;
          stage = 0;
          end = -1;
          return progress('pending');
        }
        // A long window can hide several independent action interfaces.
        // Resolve the nearer half before rejecting the whole corridor.
        if (end > cursor) {
          end = Math.floor((cursor + end) / 2);
          stage = 0;
          return progress('pending');
        }
        return progress('incomplete', failures.get(key));
      } finally {
        running = false;
      }
    },
  };
}

const coarseWaypoints = (corridors: Corridor[], limit: number): Vec3[] => {
  if (!limit) return [];
  const paths = corridors.map((entry) => entry.coarse.path.slice(1, -1));
  const points: Vec3[] = [],
    seen = new Set<string>();
  for (let index = 0; index < Math.max(0, ...paths.map((path) => path.length)); index++) {
    for (const path of paths) {
      const point = path[index];
      if (!point) continue;
      const key = JSON.stringify(point);
      if (seen.has(key)) continue;
      seen.add(key);
      points.push([...point]);
    }
  }
  if (points.length <= limit) return points;
  return Array.from(
    { length: limit },
    (_, index) => points[limit === 1 ? 0 : Math.round((index * (points.length - 1)) / (limit - 1))],
  );
};
