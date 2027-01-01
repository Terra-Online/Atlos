import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { Store, task } from '3d-data-builder';

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), '3d-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('requested branches share one live reader, released on success and on failure', async (t) => {
  const store = new Store(await temporary(t));
  const released: symbol[] = [];
  const read = task({
    name: 'reader',
    run: () => Symbol('stream'),
    dispose: (reader) => {
      released.push(reader);
    },
  });
  const texture = task({ name: 'texture', deps: { read }, run: ({ read }) => read });
  const geometry = task({ name: 'geometry', deps: { read }, run: ({ read }) => read });
  const collision = task({
    name: 'collision',
    deps: { read },
    run: () => {
      throw Error('no collision');
    },
  });
  const value = await store.use(async (session) => {
    const results = await session.build({ texture, geometry });
    assert.equal(results.texture, results.geometry);
    assert.equal(released.length, 0);
    return results.texture;
  });
  assert.deepEqual(released, [value]);
  await assert.rejects(
    store.use((s) => s.build({ collision })),
    /no collision/,
  );
  assert.equal(released.length, 2);
  assert.notEqual(released[1], value);
});

test('only ready work consumes slots and reachable cycles identify the dependency path', async (t) => {
  const store = new Store(await temporary(t), { concurrency: 2 });
  let active = 0,
    peak = 0;
  const work = (name: string) =>
    task({
      name,
      async run() {
        active++;
        peak = Math.max(active, peak);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
      },
    });
  const deps: Record<string, ReturnType<typeof work>> = {};
  const loop = task({ name: 'loop', deps, run: () => {} });
  deps.back = task({ name: 'back', deps: { loop }, run: () => {} });
  const a = work('a'),
    b = work('b'),
    c = work('c');
  await store.use((s) =>
    s.build({ root: task({ name: 'end', deps: { a, b, c }, run: () => {} }) }),
  );
  assert.equal(peak, 2);
  await assert.rejects(
    store.use((s) => s.build({ loop })),
    /loop.*back.*loop/,
  );
});
