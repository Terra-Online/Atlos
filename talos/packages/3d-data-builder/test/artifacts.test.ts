import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { artifact, defer, project, Store, task } from '3d-data-builder';

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), '3d-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('upstream changes propagate independently per edge and stop at equivalent bytes', async (t) => {
  const root = await temporary(t);
  const render = async (color: string, version: number) => {
    const source = task({ name: 'source', run: () => ({ color, width: 12 }) });
    const width = artifact({
      name: 'width',
      version: 1,
      budget: 100,
      deps: { size: project(source, (x) => x.width) },
      run: async ({ size }, out) => writeFile(join(out, 'width'), String(size)),
    });
    const colorCode = artifact({
      name: 'color',
      version,
      budget: 100,
      deps: { color: project(source, (x) => x.color) },
      async run({ color }, out) {
        await mkdir(join(out, 'nested'));
        await writeFile(join(out, 'nested', 'code'), color.toUpperCase());
      },
    });
    const tile = artifact({
      name: 'tile',
      version: 1,
      budget: 100,
      deps: { width, colorCode },
      async run({ width, colorCode }, out) {
        const w = await readFile(join(width.directory, 'width'), 'utf8');
        await writeFile(
          join(out, 'tile'),
          w + (await readFile(join(colorCode.directory, 'nested', 'code'), 'utf8')),
        );
      },
    });
    return new Store(root).use(async (s) => {
      const r = await s.build({ width, colorCode, tile });
      return [
        r.width.hit,
        r.colorCode.hit,
        r.tile.hit,
        await readFile(join(r.tile.directory, 'tile'), 'utf8'),
      ];
    });
  };
  assert.deepEqual(await render('red', 1), [false, false, false, '12RED']);
  assert.deepEqual(await render('RED', 1), [true, false, true, '12RED']);
  assert.deepEqual(await render('blue', 1), [true, false, false, '12BLUE']);
  assert.deepEqual(await render('red', 1), [true, true, true, '12RED']);
  assert.deepEqual(await render('red', 2), [true, false, true, '12RED']);
});

test('planning can defer value projections and hits never open a missing source', async (t) => {
  const store = new Store(await temporary(t), { concurrency: 1 });
  const target = (present: boolean, inputs: Record<string, unknown>) => {
    const client = task({
      name: 'read',
      run: () => {
        if (!present) throw Error('source offline');
        return { open: () => 'data' };
      },
    });
    return artifact({
      name: 'export',
      version: 1,
      budget: 32,
      inputs,
      deps: { client: defer(client, { build: 4 }) },
      async run({ client }, dir) {
        await writeFile(join(dir, 'export'), client.open());
      },
    });
  };
  const missing = target(false, { b: 0, a: 1 });
  const pending = artifact({
    name: 'unknown',
    version: 1,
    budget: 35,
    deps: {
      n: task({
        name: 'read',
        run() {
          throw Error('must not execute');
        },
      }),
    },
    async run() {},
  });
  await store.use(async (s) => {
    assert.equal((await s.plan(missing)).status, 'build');
    assert.equal((await s.plan(pending)).status, 'pending-upstream');
    await s.build({ a: target(true, { a: 1, b: 0 }) });
  });
  await store.use(async (s) => {
    assert.equal((await s.plan(missing)).status, 'hit');
    assert.ok((await s.build({ out: missing })).out.hit);
    await assert.rejects(s.plan(target(false, { a: NaN })), /key input/);
  });
});

test('selections survive closed sessions, across owners and explicit key cleanup', async (t) => {
  const root = await temporary(t);
  const a = new Store(root, { owner: 'research' });
  const b = new Store(root, { owner: 'viewer' });
  const object = (name: string) =>
    artifact({
      name,
      version: 1,
      budget: 32,
      run: (_, out) => writeFile(join(out, 'value'), name),
    });
  const { shared, old } = await a.use(async (s) => {
    const outputs = await s.build({ shared: object('shared'), old: object('old') });
    await s.select('default', { source: outputs.shared.key });
    return outputs;
  });
  const visual = await b.use(async (s) => {
    const { result } = await s.build({ result: object('image') });
    await s.select('default', { source: shared.key, visual: result.key });
    return result;
  });
  await a.use((s) => s.select('default', {}, true));
  assert.deepEqual(
    (await a.clean({ apply: true })).objects.map((x) => x.key),
    [old.key],
  );
  for (const key of [visual.key, shared.key])
    assert.equal((await a.clean({ apply: true, key })).objects.length, 0);
  await new Store(root, { owner: 'viewer' }).use(async (s) => {
    const record = await s.selected('default');
    assert.equal(record?.visual, visual.key);
    assert.equal((await s.open(record!.source)).content, shared.content);
    await assert.rejects(a.clean({ apply: true }), /in use/);
    await s.select('default', {}, true);
  });
  assert.equal((await a.clean({ apply: true })).objects.length, 1);
  assert.equal((await b.clean({ apply: true })).objects.length, 1);
});

test('a failed rewrite leaves the previous selection readable and foreign files untouched', async (t) => {
  const root = await temporary(t);
  const store = new Store(root);
  const first = artifact({
    name: 'cache',
    version: 1,
    budget: 32,
    run: (_, dir) => writeFile(join(dir, 'data'), 'first'),
  });
  const next = artifact({
    name: 'cache',
    version: 2,
    budget: 32,
    async run(_, dir) {
      await writeFile(join(dir, 'data'), 'partial');
      throw Error('broken');
    },
  });
  const prior = await store.use(async (s) => {
    const { a } = await s.build({ a: first });
    await assert.rejects(s.build({ next }), /broken/);
    assert.equal((await s.plan(next)).status, 'build');
    await writeFile(join(a.directory, 'mine'), 'foreign');
    return a;
  });
  assert.equal((await store.clean({ apply: true })).objects.length, 0);
  assert.equal(await readFile(join(prior.directory, 'mine'), 'utf8'), 'foreign');
  await writeFile(join(prior.directory, 'data'), 'error');
  await assert.rejects(
    store.use((s) => s.open(prior.key, true)),
    /Damaged/,
  );
  await assert.rejects(
    store.use((s) => s.open('../escape')),
    /Invalid artifact key/,
  );
});

test('publish under the path recorded by a nested cache and enumerate only this product’s selections', async (t) => {
  const root = await temporary(t);
  const store = new Store(root, { owner: 'scene' });
  const target = artifact({
    name: 'export',
    version: 1,
    budget: 64,
    async run(_, stage, published) {
      assert.notEqual(stage, published);
      await writeFile(join(stage, 'root'), published);
    },
  });
  await store.use(async (session) => {
    const { result } = await session.build({ result: target });
    assert.equal(await readFile(join(result.directory, 'root'), 'utf8'), result.directory);
    await session.select('local', { result: result.key });
  });
  await new Store(root, { owner: 'other' }).use(async (s) =>
    assert.deepEqual(await s.selections(), []),
  );
  await store.use(async (s) => assert.deepEqual(await s.selections(), ['local']));
});
