import { isDeepStrictEqual } from 'node:util';

import { toRoute, type Execution, type Plan, type Rules } from '#@/src/model/plan.ts';
import { encode, nativeLibrary } from '#@/src/native.ts';
import { tileKey, type Tile } from '#@/src/scene-pack.ts';
import type {
  PreparedRouteSolver,
  RouteQuery,
  RouteResult,
  SolveOptions,
} from '#@/src/solver/contract.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { createExecution, type IndexedTerrain } from '#@/src/solver/regions/execution.ts';
import { districtAt } from '#@/src/solver/regions/grid.ts';

interface Index {
  rules: Rules;
  manifest: { regions: readonly (Tile & { nodes: number; rawBytes: number })[] };
  load(tile: Tile, signal?: AbortSignal): Promise<Buffer>;
}

interface Search {
  plans: Plan[];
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

export const regionalDefaults = {
  algorithm: 'ganglia-v2',
  batchConcurrency: 1,
  maxRegions: 16,
  maxExpanded: 60000,
  proposals: 4,
  cacheBytes: 384 * 1024 ** 2,
} as const;

type Limits = Partial<Record<'maxRegions' | 'maxExpanded' | 'proposals' | 'cacheBytes', number>>;

function coverage(query: RouteQuery, regions: Index['manifest']['regions']) {
  const goal = districtAt(query.goal);
  const byId = new Map(regions.map((r) => [tileKey(r), r]));
  const ordered = new Set<string>();
  const add = (p: Tile) => {
    const key = tileKey(p);
    if (byId.has(key)) ordered.add(key);
  };
  add(goal);
  const starts = query.starts
    .filter((s) => s.state === 'available')
    .map((s) => districtAt(s.position));
  const distance = (a: Tile) => Math.hypot(a.x - goal.x, a.z - goal.z);
  // This is an I/O order, not a filter on the source set. A query always
  // submits every available arrival to the same multi-source search.
  for (const start of starts.sort((a, b) => distance(a) - distance(b))) {
    const steps = Math.max(Math.abs(start.x - goal.x), Math.abs(start.z - goal.z));
    for (let i = 1; i <= steps; i++)
      add({
        x: Math.round(goal.x + ((start.x - goal.x) * i) / steps),
        z: Math.round(goal.z + ((start.z - goal.z) * i) / steps),
      });
  }
  return [...ordered].map((k) => byId.get(k)!);
}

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
  limits: Limits = {},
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
  const model = createExecution(world, index.rules);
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
      expanded: 0,
      joins: 0,
      conditional: 0,
      resources: 0,
      attempts: 0,
      failures: {} as Record<string, number>,
      loadMs: 0,
      searchMs: 0,
      replayMs: 0,
    };
    let truncated = false,
      limited = false,
      cacheLimit = false;
    let missing: string | undefined, unsupported: string | undefined;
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
      const order = coverage(query, index.manifest.regions);
      if (!order.length) return failure('input-unavailable: no indexed coverage');
      const keys: string[] = [];
      let best: RouteResult | undefined;
      let bestCost = Infinity;
      const tried = new Set<string>();
      let loaded = 0;
      let stage = 1;
      while (
        loaded < order.length &&
        loaded < config.maxRegions &&
        stats.expanded < config.maxExpanded
      ) {
        signal?.throwIfAborted();
        const before = performance.now();
        const end = Math.min(order.length, config.maxRegions, stage);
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
        }
        stats.loadMs += performance.now() - before;
        stats.regions = keys.length;
        if (truncated) break;
        if (!keys.length) continue;
        onEvent?.({ type: 'progress', phase: 'search', completed: loaded, total: order.length });
        signal?.throwIfAborted();
        const started = performance.now();
        const report = JSON.parse(
          await network.search(
            keys,
            encode({
              query,
              count: config.proposals,
              limit: config.maxExpanded - stats.expanded,
            }),
            access?.native,
          ),
        ) as Search;
        stats.searchMs += performance.now() - started;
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
        truncated ||= report.truncated;
        signal?.throwIfAborted();
        let plans = report.plans;
        while (plans.length) {
          const attempts = plans.filter((plan) => {
            const key = JSON.stringify(plan);
            if (tried.has(key)) return false;
            tried.add(key);
            return true;
          });
          plans = [];
          if (!attempts.length) break;
          for (const plan of attempts) {
            const before = performance.now();
            const [outcome] = await model.execute([{ query, plan }], signal);
            stats.replayMs += performance.now() - before;
            stats.attempts++;
            signal?.throwIfAborted();
            if (outcome.status !== 'valid') {
              const shorter = prefix(plan, outcome);
              if (shorter) plans.push(shorter);
              else {
                motionFailure = outcome;
                if (outcome.status === 'error')
                  return failure('execution-error: ' + outcome.reason);
                if (outcome.status === 'missing') {
                  if (outcome.reason === 'window-capacity') limited = true;
                  else missing ??= outcome.reason;
                }
                if (outcome.status === 'unsupported') unsupported ??= outcome.reason;
                const reason = outcome.status + '/' + outcome.reason;
                stats.failures[reason] = (stats.failures[reason] ?? 0) + 1;
              }
              continue;
            }
            if (outcome.cost >= bestCost) continue;
            bestCost = outcome.cost;
            best = {
              route: toRoute(outcome),
              plan,
              arrival: outcome.arrival,
              supportBoxes: outcome.supportBoxes,
              connections: [],
              diagnostics: diagnostics(),
            };
            onEvent?.({ type: 'candidate', result: best, optimizing: true });
            signal?.throwIfAborted();
          }
        }
        // An early local route is useful immediately. Other unlocked
        // origins may still beat it, including through one-way transfers.
        if (truncated || (best && stats.attached === stats.available)) break;
      }
      truncated ||= loaded < order.length;
      if (best) return { ...best, diagnostics: diagnostics() };
      if (cacheLimit) return failure('regional-cache-limit');
      if (!keys.length) return failure('input-unavailable: empty coverage');
      if (missing) return failure('input-unavailable: ' + missing);
      if (unsupported) return failure('unsupported-setup: ' + unsupported);
      if (!stats.attached && stats.missingStarts === stats.available && loaded === order.length)
        return failure('input-unavailable: no covered start');
      if (!stats.attached) return failure('start-attachment');
      if (!stats.terminals) return failure('goal-attachment');
      if (stats.attempts) return failure('route-execution');
      if (!stats.connectedStarts) return failure('regional-connectivity');
      return failure(truncated ? 'search-limit' : 'resource-or-conditional-edge');
    } catch (error) {
      signal?.throwIfAborted();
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
