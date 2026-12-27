import { isDeepStrictEqual } from 'node:util';

import type { Vec3 } from '#@/src/geometry.ts';
import { toRoute, type Execution, type Plan, type Rules } from '#@/src/model/plan.ts';
import { encode, nativeLibrary, type Refinement } from '#@/src/native.ts';
import { tileKey, WindowCapacity, type Tile } from '#@/src/scene-pack.ts';
import type {
  PreparedRouteSolver,
  RouteQuery,
  RouteResult,
  SolveOptions,
} from '#@/src/solver/contract.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { coverage } from '#@/src/solver/regions/corridor.ts';
import { createExecution, type IndexedTerrain } from '#@/src/solver/regions/execution.ts';
import { districtAt } from '#@/src/solver/regions/grid.ts';

interface Index {
  rules: Rules;
  manifest: { regions: readonly (Tile & { nodes: number; rawBytes: number; seams: number })[] };
  load(tile: Tile, signal?: AbortSignal): Promise<Buffer>;
}

interface Search {
  plans: Plan[];
  gaps: { points: [Vec3, Vec3] }[];
  bridges: number;
  layouts: number;
  validLayouts: number;
  roofLaunches: number;
  roofGoals: number;
  forwardNodes: number;
  ordinaryPath: boolean | null;
  attached: number;
  rejectedStarts: number;
  missingStarts: number;
  unattachedStarts: number;
  limited: boolean;
  terminals: number;
  reachingGoal: number;
  connectedStarts: number;
  expanded: number;
  conditional: number;
  resources: number;
  joins: number;
  truncated: boolean;
}

type Offer = RouteResult & { plan: Plan; route: ReturnType<typeof toRoute> };

export const regionalDefaults = {
  algorithm: 'ganglia-v2',
  batchConcurrency: 1,
  maxRegions: 16,
  detourRegions: 8,
  repairPatches: 24,
  layoutTrials: 24,
  shortcuts: 256,
  joins: 128,
  gaits: 0,
  maxExpanded: 60000,
  proposals: 4,
  cacheBytes: 384 * 1024 ** 2,
} as const;

export type RegionalLimits = Partial<
  Record<Exclude<keyof typeof regionalDefaults, 'algorithm' | 'batchConcurrency'>, number>
>;

function prefix(plan: Plan, failure: Execution): Plan | undefined {
  if (failure.status !== 'rejected' || failure.reason !== 'after-goal') return;
  const length = failure.index + 1 < plan.actions.length ? failure.index + 1 : 0;
  if (length >= plan.actions.length) return;
  return { ...plan, actions: plan.actions.slice(0, length) };
}

export function prepareRegional(
  world: IndexedTerrain,
  index: Index,
  facts: Pick<PhysicalInput, 'locomotion' | 'devices'>,
  limits: RegionalLimits = {},
): PreparedRouteSolver {
  const config = Object.freeze({ ...regionalDefaults, ...limits, rules: index.rules });
  const { library } = nativeLibrary();
  const network = new library.NativeNetwork(
    encode({
      rules: index.rules,
      locomotion: facts.locomotion,
      devices: facts.devices?.devices ?? [],
    }),
  );
  const supports = facts.devices?.followingSupports ?? [];
  const model = createExecution(world, index.rules, supports);
  const anchors = new Map(world.anchors.map((a) => [a.id, a]));
  // Charge uncompressed payload bytes. A hot query sees exactly its selected
  // districts, independent of which additional graphs happen to be resident.
  const resident = new Map<string, number>();
  let bytes = 0;
  const release = (key: string) => {
    bytes -= resident.get(key)!;
    resident.delete(key);
    network.forget(key);
  };

  async function run(query: RouteQuery, { signal, onEvent }: SolveOptions): Promise<RouteResult> {
    const cancel = () => network.cancel();
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    const stats = {
      available: query.starts.filter((s) => s.state === 'available').length,
      attached: 0,
      rejectedStarts: 0,
      missingStarts: 0,
      unattachedStarts: 0,
      terminals: 0,
      reachingGoal: 0,
      connectedStarts: 0,
      regions: 0,
      detours: 0,
      forwardNodes: 0,
      ordinaryPath: null as boolean | null,
      patches: 0,
      bridges: 0,
      layouts: 0,
      validLayouts: 0,
      roofLaunches: 0,
      roofGoals: 0,
      layoutMs: 0,
      repairMs: 0,
      expanded: 0,
      limitedStages: 0,
      joins: 0,
      conditional: 0,
      resources: 0,
      attempts: 0,
      failures: {} as Record<string, number>,
      loadMs: 0,
      searchMs: 0,
      replayMs: 0,
      refinement: undefined as (Omit<Refinement, 'plans'> & { ms: number }) | undefined,
    };
    let truncated = false,
      limited = false,
      cacheLimit = false;
    let missing: string | undefined,
      unsupported: string | undefined,
      executionError: string | undefined;
    let motionFailure: Exclude<Execution, { status: 'valid' }> | undefined;
    const diagnostics = () => ({
      truncated: truncated || limited,
      ...(motionFailure && { motionFailure }),
      regional: { ...stats, failures: { ...stats.failures } },
    });
    const failure = (reason: string): RouteResult => ({
      route: { status: 'no-verified-route' },
      connections: [],
      reason,
      diagnostics: diagnostics(),
    });
    let best: Offer | undefined;
    const tried = new Set<string>();
    // Native refinement proves shortcuts against the incumbent's window.
    // Rebuild coverage from each proposed control sequence at delivery, just
    // as for the initial search. A chord can cross tiles absent from a bend.
    const select = async (plans: Plan[], best?: Offer, targetCost?: number) => {
      for (const plan of plans) {
        const key = JSON.stringify(plan);
        if (tried.has(key)) continue;
        tried.add(key);
        const before = performance.now();
        const [outcome] = await model.execute([{ query, plan }], signal);
        stats.replayMs += performance.now() - before;
        stats.attempts++;
        signal?.throwIfAborted();
        if (outcome.status !== 'valid') {
          const shorter = prefix(plan, outcome);
          if (shorter) {
            plans.push(shorter);
            continue;
          }
          motionFailure = outcome;
          if (outcome.status === 'error') {
            limited = true;
            executionError = outcome.reason;
            break;
          }
          if (outcome.status === 'missing') {
            if (outcome.reason === 'window-capacity') limited = true;
            else missing ??= outcome.reason;
          }
          if (outcome.status === 'unsupported') unsupported ??= outcome.reason;
          const reason = outcome.status + '/' + outcome.reason;
          stats.failures[reason] = (stats.failures[reason] ?? 0) + 1;
          continue;
        }
        if (best && outcome.cost >= best.route.cost) continue;
        best = {
          route: toRoute(outcome),
          plan,
          arrival: outcome.arrival,
          supportBoxes: outcome.supportBoxes,
          connections: [],
          diagnostics: diagnostics(),
        };
        onEvent?.({ type: 'candidate', result: structuredClone(best), optimizing: true });
        signal?.throwIfAborted();
        // Refinement sends strict improvements in discovery order. Once
        // the fastest one reproduces, older proposals cannot improve it.
        if (targetCost !== undefined && outcome.cost <= targetCost) break;
      }
      return best;
    };

    async function refine(best: Offer) {
      const { shortcuts, joins, gaits } = config;
      if (!(shortcuts || joins || gaits) || !best.plan.actions.length) return best;
      onEvent?.({ type: 'progress', phase: 'refine' });
      signal?.throwIfAborted();
      const before = performance.now();
      const plan = best.plan;
      const access = await model.prepare({ query, plan }, signal);
      signal?.throwIfAborted();
      if (typeof access === 'string') {
        limited = true;
        return best;
      }
      const { plans, ...report } = JSON.parse(
        await network.refine(access.native, encode({ query, plan, shortcuts, joins, gaits })),
      ) as Refinement;
      signal?.throwIfAborted();
      stats.refinement = { ...report, ms: performance.now() - before };
      const { error, verification } = report;
      limited ||=
        report.shortcuts.limited || report.joins.limited || report.gaits.limited || !!error;
      if (error) motionFailure = { status: 'error', ...error };
      if (verification.status === 'unverified') {
        limited = true;
        return best;
      }
      return (await select(plans.reverse(), best, verification.bestCost)) ?? best;
    }

    try {
      if (!stats.available) return failure('no-available-start');
      const destination = tileKey(districtAt(query.goal));
      if (!index.manifest.regions.some((r) => tileKey(r) === destination))
        return failure('input-unavailable: goal district');
      // A changed projection range or interaction needs a fresh physical
      // attachment even when the position or the arrival ID is familiar.
      const points = query.starts.flatMap((s) => {
        if (s.state !== 'available') return [];
        const a = anchors.get(s.id);
        return a &&
          isDeepStrictEqual(a.position, s.position) &&
          isDeepStrictEqual(a.groundRange, s.groundRange)
          ? []
          : [s.position];
      });
      if (
        !query.interaction ||
        !world.targets.some(
          (t) =>
            isDeepStrictEqual(t.goal, query.goal) &&
            isDeepStrictEqual(t.interaction, query.interaction),
        )
      )
        points.push(query.goal);
      const access = points.length ? await model.local(points, signal) : undefined;
      const { order, direct, incomplete, omittedStart } = coverage(
        query,
        index.manifest.regions,
        config.maxRegions,
        config.detourRegions,
      );
      if (!order.length || !config.maxExpanded) {
        truncated = true;
        return failure(order.length ? 'search-limit' : 'regional-coverage-limit');
      }
      const keys: string[] = [];
      let loaded = 0;
      let stage = 1;
      while (loaded < order.length && stats.expanded < config.maxExpanded) {
        signal?.throwIfAborted();
        const before = performance.now();
        if (loaded >= direct && best) break;
        const end = loaded < direct ? Math.min(direct, stage) : Math.min(order.length, loaded + 4);
        stage *= 2;
        while (loaded < end) {
          const region = order[loaded++];
          const key = tileKey(region);
          signal?.throwIfAborted();
          if (!region.nodes) continue;
          if (resident.has(key)) resident.delete(key);
          else {
            while (bytes + region.rawBytes > config.cacheBytes && resident.size) {
              const first = resident.keys().next().value!;
              if (keys.includes(first)) break;
              release(first);
            }
            if (bytes + region.rawBytes > config.cacheBytes) {
              truncated = cacheLimit = true;
              break;
            }
            try {
              const payload = await index.load(region, signal);
              signal?.throwIfAborted();
              network.install(key, payload);
            } catch (error) {
              signal?.throwIfAborted();
              const absent = error instanceof Error && 'code' in error && error.code === 'ENOENT';
              const reason = absent
                ? 'input-unavailable: missing district '
                : 'input-invalid: invalid district ';
              if (!best) return failure(reason + key + ' (' + String(error) + ')');
              truncated = true;
              stats.failures[reason + key] = 1;
              break;
            }
            bytes += region.rawBytes;
          }
          resident.set(key, region.rawBytes);
          keys.push(key);
          if (loaded > direct) stats.detours++;
        }
        stats.loadMs += performance.now() - before;
        stats.regions = keys.length;
        if (truncated) break;
        if (!keys.length) continue;
        onEvent?.({ type: 'progress', phase: 'search', completed: loaded, total: order.length });
        signal?.throwIfAborted();
        const started = performance.now();
        // An overlapping halo may attach a start while hiding its only
        // viable exit. Reserve expansions for the wider corridors. Unused
        // work flows forward to the remaining search stages.
        const remainingLoads =
          Math.max(0, Math.ceil(Math.log2(direct / loaded))) +
          Math.ceil((order.length - Math.max(loaded, direct)) / 4);
        const request = {
          query,
          count: config.proposals,
          limit: Math.ceil((config.maxExpanded - stats.expanded) / (1 + remainingLoads)),
        };
        const probe = loaded === order.length && !best ? config.repairPatches : 0;
        let report = JSON.parse(
          await network.search(keys, encode({ ...request, probe }), access?.native),
        ) as Search;
        stats.searchMs += performance.now() - started;
        signal?.throwIfAborted();
        stats.forwardNodes = report.forwardNodes;
        stats.ordinaryPath = report.ordinaryPath;
        const retry = async (
          extra: { gaps: Search['gaps'] } | { layouts: number },
          local: NonNullable<Awaited<ReturnType<typeof model.local>>>,
        ) => {
          signal?.throwIfAborted();
          const next = JSON.parse(
            await network.search(
              keys,
              encode({
                ...request,
                ...extra,
                limit: request.limit - report.expanded,
              }),
              local.native,
            ),
          ) as Search;
          limited ||= report.limited || next.limited;
          next.expanded += report.expanded;
          next.resources += report.resources;
          next.conditional += report.conditional;
          next.joins += report.joins;
          return next;
        };
        if (report.gaps.length && report.expanded < request.limit) {
          // Only a disconnection in the final topology triggers more physics.
          // Reuse neither overlay edges nor contact IDs in a later request.
          const before = performance.now();
          const gaps = report.gaps;
          stats.patches = gaps.length;
          const local = await model.local([...points, ...gaps.flatMap((g) => g.points)], signal);
          if (local) {
            const repaired = await retry({ gaps }, local);
            stats.bridges = repaired.bridges;
            if (repaired.bridges) report = repaired;
          } else limited = true;
          stats.repairMs += performance.now() - before;
        }
        if (
          loaded === order.length &&
          !best &&
          config.layoutTrials &&
          report.attached &&
          !report.truncated &&
          report.expanded < request.limit &&
          !report.plans.length &&
          query.interaction?.airborne
        ) {
          const before = performance.now();
          const spawns = model.placementSpawns(query.goal);
          if (spawns.length) {
            const local = await model.local([...points, query.goal, ...spawns], signal);
            signal?.throwIfAborted();
            if (local) {
              const placed = await retry({ layouts: config.layoutTrials }, local);
              stats.layouts = placed.layouts;
              stats.validLayouts = placed.validLayouts;
              stats.roofLaunches = placed.roofLaunches;
              stats.roofGoals = placed.roofGoals;
              if (placed.roofGoals || placed.plans.length || placed.expanded > report.expanded)
                report = placed;
            } else limited = true;
          }
          stats.layoutMs += performance.now() - before;
        }
        stats.attached = report.attached;
        stats.rejectedStarts = report.rejectedStarts;
        stats.missingStarts = report.missingStarts;
        stats.unattachedStarts = report.unattachedStarts;
        limited ||= report.limited;
        stats.terminals = report.terminals;
        stats.reachingGoal = report.reachingGoal;
        stats.connectedStarts = report.connectedStarts;
        stats.expanded += report.expanded;
        stats.joins += report.joins;
        stats.conditional += report.conditional;
        stats.resources += report.resources;
        if (report.truncated) {
          stats.limitedStages++;
          limited = true;
          truncated = loaded === order.length || stats.expanded >= config.maxExpanded;
        }
        signal?.throwIfAborted();
        best = await select(report.plans, best);
        if (executionError) break;
        // An early local route is useful immediately. Other unlocked
        // origins may still beat it, including through one-way transfers.
        if (truncated || (best && stats.attached === stats.available)) break;
      }
      truncated ||=
        loaded < direct ||
        (stats.attached < stats.available && incomplete) ||
        (!best && (incomplete || loaded < order.length));
      if (best) {
        if (!executionError) best = await refine(best);
        return { ...best, diagnostics: diagnostics() };
      }
      if (executionError) return failure('execution-error: ' + executionError);
      if (cacheLimit) return failure('regional-cache-limit');
      if (missing) return failure('input-unavailable: ' + missing);
      if (unsupported) return failure('unsupported-setup: ' + unsupported);
      if (!stats.attached && (omittedStart || loaded < order.length)) {
        truncated = true;
        return failure('regional-coverage-limit');
      }
      if (!keys.length) return failure('input-unavailable: empty coverage');
      if (!stats.attached && stats.missingStarts === stats.available)
        return failure('input-unavailable: no covered start');
      if (!stats.attached) return failure('start-attachment');
      if (!stats.terminals) return failure('goal-attachment');
      if (stats.attempts) return failure('route-execution');
      if (!stats.connectedStarts) return failure('regional-connectivity');
      return failure(truncated ? 'search-limit' : 'resource-or-conditional-edge');
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof WindowCapacity) {
        limited = true;
        stats.failures['window-capacity'] = 1;
        return best ? { ...best, diagnostics: diagnostics() } : failure('regional-window-limit');
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }
  let closing: Promise<void> | undefined;
  let tail = Promise.resolve();
  const solve = (query: RouteQuery, options: SolveOptions = {}) => {
    if (closing) return Promise.reject(new Error('Prepared solver is closed'));
    const result = tail.then(() => run(query, options));
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  return {
    config,
    solve,
    solveBatch: (queries, options) => Promise.all(queries.map((q) => solve(q, options))),
    close() {
      return (closing ??= tail.then(() => {
        for (const key of resident.keys()) release(key);
        model.clear();
      }));
    },
  };
}
