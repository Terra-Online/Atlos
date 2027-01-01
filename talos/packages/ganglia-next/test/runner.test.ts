import assert from 'node:assert/strict';
import test from 'node:test';

import { checked, adjudicate } from '#@/bench/judge.ts';
import { type Participant, start } from '#@/bench/runner.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import { physical } from '#@/test/scene.ts';

const participant: Participant = {
  module: new URL('./participant.ts', import.meta.url).href,
  config: {
    directory: '.',
    map: { scene: 'flat', extractor: '', dataRoot: '' },
    rules: 'standard',
    catalog: {
      anchors: [],
      targets: [{ id: 'known', level: 'ground', goal: [1, 0, 0], interaction: { radius: 0.1 } }],
    },
  },
};
function request(x: number): Task {
  return {
    id: 'hidden',
    group: {},
    query: {
      starts: [
        { id: 'one', position: [0, 0.005, 0], state: 'available', cost: 1 },
        { id: 'two', position: [-1, 0.005, 0], state: 'locked', cost: 2 },
      ],
      goal: [x, 0.005, 0],
    },
  };
}
const model = prepareMotion(physical);
const judge = checked(async ({ query }, plan) => model.execute([{ query, plan }])[0]);
test('receiver retains the early legal plan, discards late improvements and changes unlocks on the same index', async () => {
  const session = await start(participant);
  try {
    const first = request(1);
    const a = await adjudicate(first, await session.query(first, 100), 100, judge);
    assert.equal(a.record.status, 'timeout');
    assert.equal(a.record.late, 1);
    assert.equal(a.record.best?.cost, 1.2);
    const second = request(2);
    second.query.starts[0].state = 'locked';
    const partial = await session.query(second, 1000);
    assert.equal(partial.partial, 'no origin');
    assert.equal(partial.status, 'empty');
    second.query.starts[1].state = 'available';
    const b = await adjudicate(second, await session.query(second, 1000), 1000, judge);
    assert.equal(b.record.best?.cost, 2.6);
    assert.equal(b.record.best?.start, 'two');
  } finally {
    await session.close();
  }
});
test('failed preparation and uncooperative query remain distinct', async () => {
  await assert.rejects(
    start({ ...participant, native: 'different-build' }),
    /native solver implementation changed/i,
  );
  await assert.rejects(
    start({ ...participant, config: { ...participant.config, options: { broken: true } } }),
    /index unavailable/,
  );
  const worker = await start(participant, 'load', 5000, 100);
  try {
    const missing = await worker.query(request(4), 1000);
    assert.equal(missing.status, 'input-unavailable');
    assert.match(missing.reason ?? '', /damaged terrain/);
    assert.equal((await worker.query(request(5), 1000)).status, 'error');
    const stopped = await worker.query(request(3), 100);
    assert.equal(stopped.status, 'timeout');
    assert(stopped.forced && worker.closed);
  } finally {
    await worker.close();
  }
});
