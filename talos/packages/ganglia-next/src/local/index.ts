import { setImmediate } from 'node:timers/promises';

import { distance, vector } from '@opendfieldmap/ganglia-data/model/placement';
import { tileKey, type Tile } from '@opendfieldmap/ganglia-data/scene-pack';
import { z } from 'zod';

import { chordTiles, windowFor } from '#@/src/data/window.ts';
import { WindowLimit, openWorld, type World } from '#@/src/data/world.ts';
import { prepareTypeScript, type Rules, type Vec3, type Plan } from '#@/src/kernel/index.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import { searchWindow, counters, type Incumbent } from '#@/src/local/search.ts';
import { snapshot, type Adapter, type Online, type Outcome } from '#@/src/solver.ts';

const settings = z.strictObject({
  backend: z.enum(['ts', 'rust', 'rust-single']).default('ts'),
  maxTiles: z.int().positive().max(512).default(36),
  maxWindows: z.int().positive().default(4),
  expansions: z.int().positive().default(36),
});
type Terrain = Pick<World, 'withWindow' | 'span' | 'close'> & {
  stats: () => Pick<
    ReturnType<World['stats']>,
    'readBytes' | 'peakReservedBytes' | 'residentBytes'
  >;
};
class Deadline extends Error {}

function corridor(a: Vec3, b: Vec3, span: number, pad: number, maxTiles: number) {
  const tiles = new Map<string, Tile>();
  const count = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / (span / 2)));
  if (count > 4 * maxTiles) return;
  for (let j = 0; j <= count; j++) {
    const p = vector((i) => a[i] + ((b[i] - a[i]) * j) / count);
    for (const t of chordTiles(p, p, pad, span)) tiles.set(tileKey(t), t);
    if (tiles.size > maxTiles) return;
  }
  return windowFor([...tiles.values()], span);
}

export function localSolver(world: Terrain, rules: Rules, options: z.input<typeof settings> = {}) {
  const config = settings.parse(options);
  const prepare = config.backend === 'ts' ? prepareTypeScript : prepareMotion;
  const batch = config.backend === 'rust' ? 8 : 1;
  async function solve(request: Online): Promise<Outcome> {
    const { query, conditions, deadline, signal, publish, partial } = request;
    const stats = counters();
    const starts = query.starts.filter((s) => s.state === 'available');
    const { goal } = query;
    // This is only a search order. Devices and one-way shortcuts can make a
    // distant origin cheaper, and the window cap is reported as a limitation.
    const priority = (s: (typeof starts)[number]) => s.cost + distance(s.position, goal) / 7;
    starts.sort((a, b) => priority(a) - priority(b));
    let best: Incumbent | undefined;
    const offer = (plan: Plan, cost: number) => {
      if (!best || cost < best.cost) {
        best = { plan, cost };
        publish(plan);
      }
    };
    let lastYield = performance.now();
    async function checkpoint() {
      if (performance.now() - lastYield > 8) {
        await setImmediate();
        lastYield = performance.now();
      }
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw new Deadline();
    }
    let failure = 'frontier exhausted';
    let unavailable: string | undefined;
    const attempted = new Set<string>();
    const prefixes = new Map<string, Plan>();
    try {
      if (!starts.length) failure = 'no-available-start';
      outer: for (const pad of [3, 14]) {
        for (const start of starts) {
          await checkpoint();
          if (best && best.cost <= start.cost) continue;
          if (stats.windows >= config.maxWindows) {
            stats.limited = true;
            break outer;
          }
          const bounds = conditions.bounds;
          if (
            bounds &&
            [0, 1].some(
              (i) => start.position[i * 2] < bounds.min[i] || start.position[i * 2] > bounds.max[i],
            )
          ) {
            unavailable = 'outside-coverage';
            continue;
          }
          const window = corridor(start.position, goal, world.span, pad, config.maxTiles);
          if (!window) {
            stats.limited = true;
            failure = 'window-limit';
            continue;
          }
          const keys = new Set(window.tiles.map(tileKey));
          const key = [...keys].join(';');
          if (attempted.has(key)) continue;
          attempted.add(key);
          // All live starts inside the same corridor share a frontier. A wider
          // window restarts from original controls to prove the preceding seam.
          const origins = starts.filter((s) =>
            keys.has(
              tileKey({
                x: Math.floor(s.position[0] / world.span),
                z: Math.floor(s.position[2] / world.span),
              }),
            ),
          );
          const began = performance.now();
          stats.windows++;
          try {
            await world.withWindow(
              window,
              async (input) => {
                stats.loadMs += performance.now() - began;
                await checkpoint();
                const worldInput = snapshot(input, conditions);
                const before = performance.now();
                // Index creation is synchronous. Avoid entering an oversized build
                // at the end of a short request. Both estimates only limit search.
                const estimate =
                  (input.collision.indices.length / 3) *
                  (config.backend === 'ts' ? 0.0016 : 0.00035);
                if (estimate > deadline - before) {
                  stats.limited = true;
                  failure = 'preparation-budget';
                  return;
                }
                const model = prepare(worldInput, rules);
                stats.prepareMs += performance.now() - before;
                await checkpoint();
                const prefix = await searchWindow(
                  worldInput,
                  model,
                  {
                    query,
                    origins,
                    stats,
                    checkpoint,
                    best: () => best,
                    offer,
                    batch,
                    expansions: config.expansions,
                    movable: conditions.movable,
                  },
                  prefixes.get(start.id),
                );
                if (prefix?.actions.length) prefixes.set(prefix.start, prefix);
              },
              signal,
            );
          } catch (e) {
            if (!(e instanceof WindowLimit)) throw e;
            stats.missing++;
            unavailable = e.message;
          }
        }
        if (best) break;
      }
    } catch (e) {
      if (!(e instanceof Deadline) && !signal.aborted) throw e;
      failure = 'cancelled';
      stats.limited = true;
    }
    if (!best && prefixes.size) partial('reachable prefix');
    const { residentBytes, peakReservedBytes, readBytes } = world.stats();
    return {
      failure: !best && unavailable ? 'input-unavailable' : undefined,
      reason: best ? undefined : (unavailable ?? failure),
      diagnostics: {
        ...stats,
        backend: config.backend,
        available: starts.length,
        // A skipped build or an unavailable tile gives no contact verdict.
        ...(stats.attached || (stats.originChecks && !stats.missingOrigins)
          ? { entryAttached: stats.attached > 0 }
          : {}),
        residentBytes,
        peakReservedBytes,
        readBytes,
      },
    };
  }
  return { solve, close: world.close };
}

export default {
  async load(config) {
    const options = settings.parse(config.options ?? {});
    return localSolver(await openWorld(config.map), config.rules, options);
  },
} satisfies Adapter;
