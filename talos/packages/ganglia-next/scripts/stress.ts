/** Optional kernel stress test. A failure prints a seed and a single
 * replayable control plan, never a search trace or a saved physical world. */
import { parseArgs } from 'node:util';

import type { Vec3, Action, RouteQuery, PhysicalInput } from '#@/src/kernel/index.ts';
import { compare } from '#@/test/conformance.ts';
import { physical } from '#@/test/scene.ts';
type Scenario = { id: string; physical: PhysicalInput; query: RouteQuery; actions: Action[] };

const { values } = parseArgs({
  options: {
    json: { type: 'boolean' },
    seed: { type: 'string', default: '7351' },
    count: { type: 'string', default: '2000' },
  },
});
const seed = Number(values.seed),
  count = Number(values.count);
if (
  !Number.isSafeInteger(seed) ||
  seed < 0 ||
  seed > 0xffffffff ||
  !Number.isSafeInteger(count) ||
  count < 1
)
  throw new Error('Expected a uint32 seed and positive count');
function generate(state: number): Scenario {
  const id = String(state);
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const point = (): Vec3 => [random() * 8 - 4, 0.005, random() * 8 - 4];
  const steps = 1 + Math.floor(random() * 5);
  const actions: Action[] = [];
  for (let i = 0; i < steps; i++) {
    const mode = random() < 0.25 ? 'jump' : 'walk';
    const sprint = random() < 0.7;
    actions.push({ mode, to: point(), sprint, dash: sprint && mode === 'walk' && random() < 0.5 });
  }
  const locomotion = {
    ...physical.locomotion,
    sprintAcceleration: 0.5 + random() * 40,
    dash: { speed: 10, duration: 0.3, cooldown: 1, cost: 2 },
    stamina: {
      capacity: 8,
      initial: 8 * random(),
      activationCost: 1,
      sprintDrain: random() * 2,
      recoveryRate: 2,
      recoveryDelay: random(),
      reserve: 0.5,
      recoveryDuringSprint: random() < 0.5,
      recoveryDuringNonWalk: random() < 0.5,
    },
  };
  return {
    id,
    physical: { ...physical, locomotion },
    query: {
      starts: [{ id: 'player', state: 'available', cost: random(), position: point() }],
      goal: actions.at(-1)!.to,
    },
    actions,
  };
}

let accepted = 0;
for (let i = 0; i < count; i++) {
  const sample = generate((seed + i) >>> 0);
  const { id, query, actions } = sample;
  try {
    const [outcome] = compare(
      sample.physical,
      [{ query, plan: { start: 'player', actions } }],
      'seed ' + id,
    );
    if (outcome.status === 'valid') accepted++;
  } catch (error) {
    // Reduce a failing sequence at the first observable divergent boundary.
    for (let length = 1; length <= actions.length; length++) {
      const prefix = actions.slice(0, length);
      const end = { ...query, goal: prefix.at(-1)!.to };
      try {
        compare(
          sample.physical,
          [{ query: end, plan: { start: 'player', actions: prefix } }],
          'seed ' + id,
        );
      } catch (divergence) {
        console.error(
          JSON.stringify({
            seed: id,
            query: end,
            actions: prefix,
            locomotion: sample.physical.locomotion,
          }),
        );
        throw divergence;
      }
    }
    throw error;
  }
}
const summary = { seed, count, accepted, rejected: count - accepted };
if (values.json) console.log(JSON.stringify(summary));
else
  console.log(
    `Kernel agreement   ${count} / ${count}   seed ${seed}\nPlans   ${accepted} valid, ${summary.rejected} rejected`,
  );
