import assert from 'node:assert/strict';

import type { Checkpoint, Execution, Request, PhysicalInput } from '#@/src/kernel/index.ts';
import { prepareTypeScript } from '#@/src/kernel/index.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';

function close(label: string, a: number, b: number, abs = 1e-8) {
  assert(
    Number.isFinite(a) &&
      Number.isFinite(b) &&
      Math.abs(a - b) <= abs + 1e-10 * Math.max(Math.abs(a), Math.abs(b)),
    label + ' ' + a + ' vs ' + b + ' (abs ' + abs + ', rel 1e-10)',
  );
}
export function equivalent(label: string, a: Execution, b: Execution) {
  assert.notEqual(a.status, 'error', label);
  assert.notEqual(a.status, 'unsupported', label);
  if (a.status !== 'valid' || b.status !== 'valid') {
    assert.deepEqual(a, b, label);
    return;
  }
  close(label + ' cost', a.cost, b.cost);
  const point = (name: string, x: number[], y: number[]) => {
    assert.equal(x.length, y.length, name);
    x.forEach((v, i) => close(name + '[' + i + ']', v, y[i], 1e-6));
  };
  point(label + ' arrival', a.arrival.position, b.arrival.position);
  assert.equal(a.arrival.id, b.arrival.id, label);
  assert.equal(a.boosts.length, b.boosts.length, label + ' pickups');
  for (const [i, x] of a.boosts.entries()) {
    const y: typeof x = b.boosts[i],
      id = label + ' pickup ' + i + ' ';
    assert.equal(x.id, y.id, id + 'id');
    point(id + 'position', x.position, y.position);
    for (const k of ['elapsed', 'duration', 'multiplier'] as const) close(id + k, x[k], y[k]);
  }
  assert.equal(a.supportBoxes.length, b.supportBoxes.length, label + ' support events');
  for (const [i, x] of a.supportBoxes.entries()) {
    const y: typeof x = b.supportBoxes[i],
      id = label + ' support ' + i + ' ';
    for (const k of ['device', 'family', 'role'] as const) assert.equal(x[k], y[k], id + k);
    for (const k of ['min', 'max'] as const) point(id + k, x[k], y[k]);
  }
  const connections = (e: Extract<Execution, { status: 'valid' }>) =>
    e.segments.flatMap((s) => (s.connection ? [[s.mode, s.connection]] : []));
  assert.deepEqual(connections(a), connections(b), label + ' connections');
  assert.equal(a.steps.length, b.steps.length, label);
  for (const [i, x] of a.steps.entries()) {
    const id = label + ' action ' + i + ' ',
      y: Checkpoint = b.steps[i];
    point(id + 'position', x.position, y.position);
    close(id + 'time', x.elapsed, y.elapsed);
    close(id + 'remaining', x.remaining, y.remaining);
    assert.deepEqual(x.consumed, y.consumed, id + 'consumed');
    assert.equal(x.contact, y.contact, id + 'contact');
    for (const k of ['sprinting', 'hasActivated', 'dashCount'] as const)
      assert.equal(x.state[k], y.state[k], id + k);
    for (const k of [
      'velocity',
      'energy',
      'minimum',
      'delay',
      'dashRemaining',
      'dashCooldown',
    ] as const)
      close(id + k, x.state[k]!, y.state[k]!);
    const left = x.state.previousDirection,
      right = y.state.previousDirection;
    if (left && right) {
      assert.equal(left.length, right.length, id + 'direction');
      left.forEach((v, j) => close(id + 'direction', v, right[j]));
    } else assert.equal(left, right, id + 'direction');
  }
}
export function compare(physical: PhysicalInput, requests: Request[], label: string) {
  const ts = prepareTypeScript(physical).execute(requests);
  const rust = prepareMotion(physical).execute(requests);
  assert(requests.length > 0);
  assert.equal(ts.length, requests.length);
  assert.equal(rust.length, requests.length);
  requests.forEach((_, i) => equivalent(label + ' #' + i, ts[i], rust[i]));
  return ts;
}
