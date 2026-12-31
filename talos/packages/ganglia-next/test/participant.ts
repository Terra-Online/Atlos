import { MissingBlock } from '@opendfieldmap/ganglia-data/loader';

import type { Adapter } from '#@/src/solver.ts';

// A third-party participant only needs the public protocol. This one is
// deliberately unaware of query IDs, the adjudicator and its scoring rules.
export default {
  async load(config) {
    if (config.options?.broken) throw new Error('index unavailable');
    if (
      !config.catalog.targets.length ||
      'query' in config ||
      'seed' in config ||
      'reference' in config
    )
      throw new Error('Offline boundary');
    return {
      async solve({ query, signal, publish, partial }) {
        const origin = query.starts.find((s) => s.state === 'available');
        if (!origin) {
          partial('no origin');
          return;
        }
        if (query.goal[0] === 5) return { failure: 'error' as const, reason: 'invalid district' };
        if (query.goal[0] === 4) throw new MissingBlock('damaged terrain');
        const plan = {
          start: origin.id,
          actions: [{ mode: 'walk' as const, to: query.goal, sprint: false, dash: false }],
        };
        if (query.goal[0] === 1) {
          publish(plan);
          await new Promise<void>((r) =>
            signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true }),
          );
          await new Promise((r) => setTimeout(r, 10));
          publish(plan);
        } else if (query.goal[0] === 3) await new Promise((r) => setTimeout(r, 30000));
        else publish(plan);
      },
      async close() {},
    };
  },
} satisfies Adapter;
