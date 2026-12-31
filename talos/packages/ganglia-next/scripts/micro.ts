import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import { table } from '#@/scripts/terminal.ts';
import { encode } from '#@/src/kernel/binary.ts';
import {
  prepareTypeScript,
  type Motion,
  type PhysicalInput,
  type Request,
} from '#@/src/kernel/index.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import { equivalent } from '#@/test/conformance.ts';
import { scenarios } from '#@/test/controls.ts';
import { lift, liftRide, point, trip, walk } from '#@/test/devices.ts';
import { physical } from '#@/test/scene.ts';

const { values } = parseArgs({
  options: {
    json: { type: 'boolean' },
    batch: { type: 'string', default: '16' },
    rounds: { type: 'string', default: '5' },
    count: { type: 'string', default: '256' },
  },
});
const batch = Number(values.batch),
  rounds = Number(values.rounds),
  count = Number(values.count);
if (![batch, rounds, count].every((v) => Number.isSafeInteger(v) && v > 0) || count % batch)
  throw new Error('Expected positive rounds and a count divisible by batch');
const flat = trip(point(-2), [walk(2)]);
const sample = (op: string, world: PhysicalInput, request: Request) => ({
  op,
  physical: world,
  request,
  count,
  rounds,
});
const samples = ['projection', 'sweep', 'walk'].map((op) => sample(op, physical, flat));
samples.push(sample('ride', lift(), liftRide));
for (const id of [
  'low-riser',
  'slope-junction',
  'turn-off-ledge',
  'first-air-hit',
  'outside-run-cap',
  'pickup-then-expiry',
]) {
  const scene = scenarios.find((s) => s.id === id)!;
  samples.push(
    sample(id, scene.physical, {
      query: scene.query,
      plan: { start: 'player', actions: scene.actions },
    }),
  );
}
const native = execFileSync(
  'cargo',
  ['run', '--locked', '--quiet', '--release', '-p', 'ganglia-kernel', '--example', 'micro'],
  { input: encode(samples), encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .map((s) => JSON.parse(s) as { prepare: number; valid: boolean; timings: number[] });
assert.equal(native.length, samples.length);
function stats(times: number[]) {
  const us = times.map((t) => (t * 1000) / count).sort((a, b) => a - b);
  const medianUs = us[Math.floor(us.length / 2)];
  return { medianUs, p95Us: us[Math.ceil(us.length * 0.95) - 1], perSecond: 1e6 / medianUs };
}
const rows = [];
for (const [i, { op, physical: world, request }] of samples.entries()) {
  const { query } = request;
  const time = performance.now();
  const ts = prepareTypeScript(world);
  const start = performance.now();
  const rust = prepareMotion(world);
  const end = performance.now();
  const valid = native[i].valid;
  if (op !== 'projection' && op !== 'sweep')
    equivalent(op, ts.execute([request])[0], rust.execute([request])[0]);
  else assert(valid);
  function runner(engine: Motion, size: number) {
    const plans = Array.from({ length: size }, () => request);
    const starts = plans.map(() => query.starts[0]);
    const rays = starts.map((s): [typeof s.position, typeof query.goal] => [
      s.position,
      query.goal,
    ]);
    const work =
      op === 'projection'
        ? () => engine.contacts(starts).filter((r) => 'feet' in r).length
        : op === 'sweep'
          ? () => engine.sweeps(rays).filter((r) => r === 'clear').length
          : () => engine.execute(plans).filter((r) => r.status === 'valid').length;
    const run = () => {
      let accepted = 0;
      const t = performance.now();
      for (let j = 0; j < count; j += size) accepted += work();
      const ms = performance.now() - t;
      assert.equal(accepted, valid ? count : 0, op);
      return ms;
    };
    run();
    return { run, times: [] as number[] };
  }
  const methods = [runner(ts, 1), runner(rust, 1), runner(rust, batch)];
  for (let j = 0; j < rounds; j++)
    for (let k = 0; k < methods.length; k++) {
      const method = methods[(j + k) % methods.length];
      method.times.push(method.run());
    }
  rows.push({
    op,
    valid,
    prepareMs: { ts: start - time, binding: end - start, rust: native[i].prepare },
    rust: stats(native[i].timings),
    ts: stats(methods[0].times),
    node: stats(methods[1].times),
    batch: stats(methods[2].times),
  });
}
const units =
  'microseconds per control, percentiles across runs; Node includes encoding and decoding';
if (values.json) console.log(JSON.stringify({ count, rounds, batch, units, rows }, null, 2));
else {
  console.log(`Kernel timings   ${count} controls × ${rounds} rounds   batch ${batch}`);
  console.log('Median / p95 in µs per control. Node includes encoding and decoding.\n');
  const pair = ({ medianUs, p95Us }: ReturnType<typeof stats>) =>
    medianUs.toFixed(2) + ' / ' + p95Us.toFixed(2);
  console.log(
    table(
      ['Operation', 'TypeScript', 'Rust', 'Node', 'Node batched'],
      rows.map((row) => [row.op, pair(row.ts), pair(row.rust), pair(row.node), pair(row.batch)]),
    ),
  );
}
