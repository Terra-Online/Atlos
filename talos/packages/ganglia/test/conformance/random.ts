/** Optional migration stress test. A failure prints a seed and a single
 * replayable control plan, never a search trace or a saved physical world. */
import { parseArgs } from 'node:util';

import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import { equivalent, type Decision, type Scenario } from '#@/test/conformance/cases.ts';
import { reference } from '#@/test/conformance/reference.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const { values } = parseArgs({
  options: {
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
  const actions: Decision[] = [];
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
    const [outcome] = prepareMotion(sample.physical, 'v1-reference').execute([
      { query, plan: { start: 'player', actions } },
    ]);
    equivalent('seed ' + id, reference(sample), outcome);
    if (outcome.status === 'valid') accepted++;
  } catch (error) {
    console.error(
      JSON.stringify({ seed: id, query, actions, locomotion: sample.physical.locomotion }),
    );
    throw error;
  }
}
console.log(JSON.stringify({ seed, count, accepted, rejected: count - accepted }));
