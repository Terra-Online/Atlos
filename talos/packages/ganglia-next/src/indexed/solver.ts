import { availableParallelism } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

import { tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';

import { WindowLimit, type World } from '#@/src/data/world.ts';
import { catalogRequest, sameProjection } from '#@/src/indexed/collection.ts';
import { coverage } from '#@/src/indexed/corridor.ts';
import { districtAt } from '#@/src/indexed/grid.ts';
import type { Guide } from '#@/src/indexed/guide.ts';
import type { Refinement } from '#@/src/indexed/native.ts';
import { accessTo } from '#@/src/indexed/replay.ts';
import { encode, nativeLibrary } from '#@/src/kernel/binary.ts';
import { prepareWindows } from '#@/src/kernel/native.ts';
import type { Vec3, Plan, PhysicalInput, Execution, Rules } from '#@/src/kernel/types.ts';
import type { Online, Outcome, Catalog } from '#@/src/solver.ts';
type Terrain = Pick<World, 'withWindow' | 'span' | 'locomotion'> &
  Partial<Pick<World, 'withSurfaces'>> &
  Pick<PhysicalInput, 'devices'> &
  Catalog;
interface Index {
  rules: Rules;
  guide?: Guide;
  manifest: { regions: readonly (Tile & { nodes: number; rawBytes: number; seams: number })[] };
  load(tile: Tile, signal?: AbortSignal): Promise<Buffer>;
}

interface Search {
  plans: Plan[];
  gaps: { bounds: [Vec3, Vec3] }[];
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

type Offer = { plan: Plan; cost: number };
class BudgetExpired extends Error {}

// A viewer can use the solver's replay immediately. Benchmark consumers
// still take only the controls and score them in their own world.
export interface IndexedRequest extends Omit<Online, 'publish'> {
  publish(plan: Plan, replay: Extract<Execution, { status: 'valid' }>): void;
}

export const regionalDefaults = {
  maxRegions: 16,
  detourRegions: 8,
  repairPatches: 24,
  layoutTrials: 24,
  shortcuts: 256,
  joins: 256,
  gaits: 24,
  maxExpanded: 60000,
  proposals: 4,
  cacheBytes: 384 * 1024 ** 2,
} as const;

export type RegionalLimits = Partial<Record<keyof typeof regionalDefaults, number>>;

function prefix(plan: Plan, failure: Execution): Plan | undefined {
  if (failure.status !== 'rejected' || failure.reason !== 'after-goal') return;
  const length = failure.index + 1 < plan.actions.length ? failure.index + 1 : 0;
  if (length >= plan.actions.length) return;
  return { ...plan, actions: plan.actions.slice(0, length) };
}

export function prepareRegional(world: Terrain, index: Index, limits: RegionalLimits = {}) {
  const config = { ...regionalDefaults, ...limits };
  const { library } = nativeLibrary();
  function create(locomotion: PhysicalInput['locomotion']) {
    return new library.NativeNetwork(
      encode({ rules: index.rules, locomotion, devices: world.devices?.devices ?? [] }),
    );
  }
  const makeMotion = prepareWindows(world.devices, index.rules);
  let movement = world.locomotion;
  let network = create(movement);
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

  function clear() {
    for (const key of resident.keys()) release(key);
  }
  async function extend(
    keys: string[],
    regions: readonly (Tile & { rawBytes: number })[],
    signal: AbortSignal,
  ) {
    const pinned = new Set([...keys, ...regions.map(tileKey)]);
    const cold = regions.filter((r) => !resident.has(tileKey(r)));
    const need = cold.reduce((n, r) => n + r.rawBytes, 0);
    for (const key of resident.keys()) {
      if (bytes + need <= config.cacheBytes) break;
      if (!pinned.has(key)) release(key);
    }
    // Bound transient buffers, settle all reads on cancellation and install
    // the validated districts as a group.
    const width = Math.min(8, availableParallelism());
    for (let i = 0; i < cold.length; i += width) {
      const group = cold.slice(i, i + width);
      const batch = await Promise.allSettled(
        group.map(async (r) => ({ key: tileKey(r), data: await index.load(r, signal) })),
      );
      signal.throwIfAborted();
      network.install(
        batch.map((item) => {
          if (item.status === 'rejected') throw item.reason;
          return item.value;
        }),
      );
      for (const region of group) {
        bytes += region.rawBytes;
        resident.set(tileKey(region), region.rawBytes);
      }
    }
    for (const region of regions) {
      const key = tileKey(region);
      resident.delete(key);
      resident.set(key, region.rawBytes);
      keys.push(key);
    }
  }

  async function solve({
    query,
    conditions,
    signal,
    publish,
    partial,
    deadline,
  }: IndexedRequest): Promise<Outcome> {
    const effective = conditions.locomotion ?? world.locomotion;
    if (!isDeepStrictEqual(effective, movement)) {
      clear();
      network = create(effective);
      movement = effective;
    }
    // Synchronous mesh construction and execution can outlast the timer
    // without yielding to its abort handler.
    const checkpoint = () => {
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw new BudgetExpired();
    };
    const model = accessTo(
      world,
      makeMotion,
      conditions,
      checkpoint,
      world.devices?.followingSupports,
    );
    const cancel = () => network.cancel();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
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
    const result = (reason?: string, failure?: Outcome['failure']): Outcome => {
      const { refinement, failures, ordinaryPath, ...counts } = stats;
      const diagnostics: NonNullable<Outcome['diagnostics']> = {
        ...counts,
        truncated: truncated || limited,
        cacheBytes: bytes,
      };
      if (ordinaryPath !== null) diagnostics.ordinaryPath = ordinaryPath;
      if (stats.regions > 0) {
        diagnostics.entryAttached = !!stats.attached;
        diagnostics.exitAttached = !!stats.terminals;
        diagnostics.connected = !!stats.connectedStarts;
      }
      if (refinement) {
        diagnostics.refineMs = refinement.ms;
        diagnostics.refineAttempts = refinement.replays;
      }
      if (motionFailure) {
        diagnostics.failure = motionFailure.reason;
        diagnostics.failureIndex = motionFailure.index;
      }
      for (const [key, n] of Object.entries(failures)) diagnostics['failure/' + key] = n;
      if (!best && stats.terminals && stats.attached === 0) partial('goal-side attachment only');
      return { reason, diagnostics, failure };
    };
    let best: Offer | undefined;
    const tried = new Set<string>();
    // Long alternatives can cost as much to replay as the first route.
    // Leave time for improving the incumbent and verifying its new window.
    const canRefine = (offer: Offer) =>
      offer.plan.actions.length > 0 &&
      (config.shortcuts > 0 || config.joins > 0 || config.gaits > 0);
    const refineSoon = (offer: Offer) =>
      canRefine(offer) && deadline - performance.now() < 3 * stats.replayMs;
    // A landing between flights can lie on a swept surface without a
    // supporting pose. Avoid it only on retries of this request. A walk
    // or a different layout may still allow the same point.
    const failedLandings: Vec3[] = [];
    // Native refinement proves shortcuts against the incumbent's window.
    // Rebuild coverage from each proposed control sequence at delivery, just
    // as for the initial search. A chord can cross tiles absent from a bend.
    const select = async (plans: Plan[], best?: Offer, targetCost?: number) => {
      // Neighbouring proposals often differ only at the goal. A suffix
      // beyond the next takeoff cannot rescue the same isolated landing.
      let rejected: Pick<Plan, 'start' | 'actions'> | undefined;
      for (let i = 0; i < plans.length; i++) {
        if (best && targetCost === undefined && refineSoon(best)) {
          limited = true;
          break;
        }
        const plan = plans[i];
        if (
          rejected &&
          !plan.placements?.length &&
          plan.start === rejected.start &&
          isDeepStrictEqual(plan.actions.slice(0, rejected.actions.length), rejected.actions)
        )
          continue;
        const key = JSON.stringify(plan);
        if (tried.has(key)) continue;
        tried.add(key);
        const before = performance.now();
        const outcome = await model.execute({ query, plan }, signal);
        stats.replayMs += performance.now() - before;
        stats.attempts++;
        checkpoint();
        if (outcome.status !== 'valid') {
          const shorter = prefix(plan, outcome);
          if (shorter) {
            // A first hit can precede the proposed endpoint by one step.
            // Recheck that prefix before paying for another long alternative.
            plans.splice(i + 1, 0, shorter);
            continue;
          }
          if (
            !best &&
            outcome.status === 'rejected' &&
            outcome.reason === 'contact' &&
            !plan.placements?.length &&
            failedLandings.length < config.repairPatches
          ) {
            const step = plan.actions[outcome.index];
            const next = plan.actions[outcome.index + 1];
            if (
              (step?.mode === 'jump' || step?.mode === 'drop') &&
              (next?.mode === 'jump' || next?.mode === 'drop')
            ) {
              rejected = { start: plan.start, actions: plan.actions.slice(0, outcome.index + 2) };
              if (!failedLandings.some((p) => isDeepStrictEqual(p, step.to)))
                failedLandings.push(step.to);
            }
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
        if (best && outcome.cost >= best.cost) continue;
        best = { plan, cost: outcome.cost };
        publish(plan, outcome);
        checkpoint();
        // Refinement sends strict improvements in discovery order. Once
        // the fastest one reproduces, older proposals cannot improve it.
        if (targetCost !== undefined && outcome.cost <= targetCost) break;
      }
      return best;
    };

    async function refine(best: Offer) {
      const { shortcuts, joins, gaits } = config;
      if (!canRefine(best)) return best;
      signal.throwIfAborted();
      const before = performance.now();
      const plan = best.plan;
      const access = await model.prepare({ query, plan }, signal);
      checkpoint();
      if (!access) {
        limited = true;
        return best;
      }
      const { plans, ...report } = JSON.parse(
        await network.refine(access.native, encode({ query, plan, shortcuts, joins, gaits })),
      ) as Refinement;
      checkpoint();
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
      if (performance.now() >= deadline) return result('budget');
      if (!stats.available) return result('no-available-start');
      if (conditions.bounds) {
        const { min, max } = conditions.bounds;
        if (
          !query.starts.some(
            (s) =>
              s.state === 'available' &&
              s.position[0] >= min[0] &&
              s.position[2] >= min[1] &&
              s.position[0] <= max[0] &&
              s.position[2] <= max[1],
          )
        )
          return result('outside-coverage');
      }
      const destination = tileKey(districtAt(query.goal));
      if (!index.manifest.regions.some((r) => tileKey(r) === destination))
        return result('input-unavailable: goal district', 'input-unavailable');
      // A changed projection range or interaction needs a fresh physical
      // attachment even when the position or the arrival ID is familiar.
      const points = query.starts.flatMap((s) => {
        if (s.state !== 'available') return [];
        const a = anchors.get(s.id);
        return a && sameProjection(a, s) ? [] : [s.position];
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
      const nominal = !points.length && catalogRequest(query, conditions);
      const approach = index.guide?.approach(query);
      const { order, direct, incomplete, omittedStart, opening, coveredRoute } = coverage(
        query,
        index.manifest.regions,
        config.maxRegions,
        config.detourRegions,
        approach,
      );
      if (!order.length || !config.maxExpanded) {
        truncated = true;
        return result(order.length ? 'search-limit' : 'regional-coverage-limit');
      }
      const keys: string[] = [];
      let loaded = 0;
      let stage = opening;
      let space = config.cacheBytes;
      let deepen = false;
      while (loaded < order.length && stats.expanded < config.maxExpanded) {
        checkpoint();
        const before = performance.now();
        if (loaded >= direct && best) break;
        // When the public graph has no approach, try the repair area
        // together. After a cutoff, allow an overlapping retry before
        // skipping repeated searches of the same conditional crossing.
        const loadRemaining =
          nominal && index.guide && (!approach || (deepen && !best && stats.limitedStages > 1));
        const target = loadRemaining
          ? order.length
          : loaded < direct
            ? Math.min(direct, stage)
            : Math.min(order.length, loaded + 4);
        stage *= 2;
        // Every loaded district stays pinned for this query. Admit the
        // longest prefix that fits, including a goal-only first search.
        let end = loaded;
        const next = [];
        let detours = 0;
        while (end < target) {
          const region = order[end];
          if (region.nodes) {
            if (region.rawBytes > space) break;
            space -= region.rawBytes;
            next.push(region);
            if (end >= direct) detours++;
          }
          end++;
        }
        if (end === loaded) {
          truncated = cacheLimit = true;
          break;
        }
        try {
          await extend(keys, next, signal);
          stats.detours += detours;
        } catch (error) {
          signal.throwIfAborted();
          const absent = error instanceof Error && 'code' in error && error.code === 'ENOENT';
          const reason = absent
            ? 'input-unavailable: missing district '
            : 'input-invalid: invalid district ';
          if (!best) return result(reason + String(error), absent ? 'input-unavailable' : 'error');
          truncated = true;
          stats.failures[reason + String(error)] = 1;
        }
        loaded = end;
        stats.loadMs += performance.now() - before;
        stats.regions = keys.length;
        if (truncated) break;
        if (!keys.length) continue;
        checkpoint();
        // Wider corridors restart the same search. Equal slices can hit the
        // same cutoff every time. After an exhausted, fruitless pass give
        // the next pass two shares, reserving one per later widening. A
        // valid incumbent already rules out the fallback detour stages.
        const remainingLoads =
          Math.max(0, Math.ceil(Math.log2(direct / loaded))) +
          (best ? 0 : Math.ceil((order.length - Math.max(loaded, direct)) / 4));
        const share = deepen ? 2 : 1;
        const request = {
          query,
          movable: conditions.movable,
          overlap: deepen && !best,
          count: config.proposals,
        };
        let remaining = Math.ceil(
          (config.maxExpanded - stats.expanded) / (1 + remainingLoads / share),
        );
        const search = async (
          extra:
            | { probe: number }
            | { gaps: Search['gaps'] }
            | { layouts: number }
            | { avoid: Vec3[] },
          local = access,
        ) => {
          checkpoint();
          const started = performance.now();
          const next = JSON.parse(
            await network.search(
              keys,
              encode({ ...request, ...extra, limit: remaining }),
              local?.native,
            ),
          ) as Search;
          if ('probe' in extra || 'avoid' in extra) stats.searchMs += performance.now() - started;
          remaining -= next.expanded;
          stats.expanded += next.expanded;
          stats.resources += next.resources;
          stats.conditional += next.conditional;
          stats.joins += next.joins;
          limited ||= next.limited;
          checkpoint();
          return next;
        };
        const probe = loaded === order.length && !best ? config.repairPatches : 0;
        let report = await search({ probe });
        stats.forwardNodes = report.forwardNodes;
        stats.ordinaryPath = report.ordinaryPath;
        if (report.gaps.length && remaining > 0) {
          // Only a disconnection in the final topology triggers more physics.
          // Reuse neither overlay edges nor contact IDs in a later request.
          const before = performance.now();
          const gaps = report.gaps;
          stats.patches = gaps.length;
          const pending = report.connectedStarts > 0 && report.expanded === 0;
          const local = await model
            .local(
              points,
              signal,
              gaps.map((gap) => gap.bounds),
            )
            .catch((error) => {
              if (!pending || !(error instanceof WindowLimit)) throw error;
              return undefined;
            });
          if (local) {
            const repaired = await search({ gaps }, local);
            stats.bridges = repaired.bridges;
            if (repaired.bridges) report = repaired;
          } else limited = true;
          stats.repairMs += performance.now() - before;
          // A conditional connection is still worth trying if the early
          // probe could not supply a bridge. It has spent no expansions.
          if (pending && !stats.bridges) report = await search({ probe: 0 });
        }
        if (
          loaded === order.length &&
          !best &&
          config.layoutTrials &&
          report.attached &&
          !report.truncated &&
          remaining > 0 &&
          !report.plans.length &&
          query.interaction?.airborne
        ) {
          const before = performance.now();
          const spawns = model.placementSpawns(query.goal);
          if (spawns.length) {
            const local = await model.local([...points, query.goal, ...spawns], signal);
            signal.throwIfAborted();
            if (local) {
              const placed = await search({ layouts: config.layoutTrials }, local);
              stats.layouts = placed.layouts;
              stats.validLayouts = placed.validLayouts;
              stats.roofLaunches = placed.roofLaunches;
              stats.roofGoals = placed.roofGoals;
              if (placed.roofGoals || placed.plans.length || placed.expanded > 0) report = placed;
            } else limited = true;
          }
          stats.layoutMs += performance.now() - before;
        }
        stats.attached = report.attached;
        stats.rejectedStarts = report.rejectedStarts;
        stats.missingStarts = report.missingStarts;
        stats.unattachedStarts = report.unattachedStarts;
        stats.terminals = report.terminals;
        stats.reachingGoal = report.reachingGoal;
        stats.connectedStarts = report.connectedStarts;
        // Each wider graph gets an unrestricted search, then a detour
        // around known bad landings. The original blocked route may be
        // a duplicate even when a new district opens a way around it.
        let prior = 0;
        best = await select(report.plans, best);
        while (!best && !executionError && failedLandings.length > prior && remaining > 0) {
          prior = failedLandings.length;
          report = await search({ avoid: failedLandings });
          best = await select(report.plans);
        }
        deepen = report.truncated && !report.plans.length;
        if (report.truncated) {
          stats.limitedStages++;
          limited = true;
          truncated = loaded === order.length || stats.expanded >= config.maxExpanded;
        }
        if (executionError || (best && refineSoon(best))) break;
        // An early local route is useful immediately. Other unlocked
        // origins may still beat it, including through one-way transfers.
        if (
          truncated ||
          (best &&
            (stats.attached === stats.available || (nominal && coveredRoute(best.plan, loaded))))
        )
          break;
      }
      truncated ||=
        loaded < direct ||
        (stats.attached < stats.available && incomplete) ||
        (!best && (incomplete || loaded < order.length));
      if (best) {
        if (!executionError) best = await refine(best);
        return result();
      }
      if (executionError) return result('execution-error: ' + executionError, 'error');
      if (cacheLimit) return result('regional-cache-limit');
      if (missing) return result('input-unavailable: ' + missing, 'input-unavailable');
      if (unsupported) return result('unsupported-setup: ' + unsupported, 'unsupported');
      if (!stats.attached && (omittedStart || loaded < order.length)) {
        truncated = true;
        return result('regional-coverage-limit');
      }
      if (!keys.length) return result('input-unavailable: empty coverage', 'input-unavailable');
      if (!stats.attached && stats.missingStarts === stats.available)
        return result('input-unavailable: no covered start', 'input-unavailable');
      if (!stats.attached) return result('start-attachment');
      if (!stats.terminals) return result('goal-attachment');
      if (stats.attempts) return result('route-execution');
      if (!stats.connectedStarts) return result('regional-connectivity');
      return result(truncated ? 'search-limit' : 'resource-or-conditional-edge');
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof BudgetExpired) return result('budget');
      if (error instanceof WindowLimit) {
        limited = true;
        stats.failures['window-capacity'] = 1;
        return result(best ? undefined : 'regional-window-limit');
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  return { solve, clear };
}
