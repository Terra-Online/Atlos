import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { artifact, Store } from '3d-data-builder';

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), '3d-concurrency-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const worker = `
import {artifact,Store} from '3d-data-builder';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const [dir,mode]=process.argv.slice(1);
const target=artifact({
  name:'save',version:1,budget:mode==='hold'?2**31:128,
  async run(_,out){
    if(mode==='hold'){
      process.send('writing');
      await new Promise(()=>setInterval(()=>{},1000));
    }
    await new Promise(resolve=>setTimeout(resolve,100));
    await writeFile(join(out,'data'),String(process.pid));
  }
});
const r=await new Store(dir).use(s=>s.build({target}));
console.log(JSON.stringify({hit:r.target.hit,content:r.target.content}));`;

test('two processes racing for one output observe exactly one publication', async (t) => {
  const dir = await temporary(t);
  const run = async () =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, ['--input-type=module', '-e', worker, dir]))
        .stdout,
    );
  const [a, b] = await Promise.all([run(), run()]);
  assert.notEqual(a.hit, b.hit);
  assert.equal(a.content, b.content);
});

test('reservations exclude other keys and are reclaimed after a producer crashes', async (t) => {
  const root = await temporary(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, root, 'hold'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  });
  const exited = once(child, 'exit');
  await Promise.race([
    once(child, 'message'),
    exited.then(() => {
      throw Error('producer exited before starting');
    }),
  ]);
  const { bavail, bsize } = await statfs(root);
  const store = new Store(root, { reserveBytes: Math.max(0, bavail * bsize - 2 ** 30) });
  const work = artifact({
    name: 'independent',
    version: 1,
    budget: 1024,
    run: (_, dir) => writeFile(join(dir, 'ok'), 'yes'),
  });
  await assert.rejects(
    store.use((s) => s.build({ work })),
    /Insufficient disk space/,
  );
  await assert.rejects(
    store.use((s) => s.reserve('transfer', 1024, async () => 'transfer')),
    /Insufficient disk space/,
  );
  child.kill('SIGKILL');
  await exited;
  assert.equal(
    await store.use((s) => s.reserve('transfer', 1024, async () => 'transfer')),
    'transfer',
  );
  const { work: result } = await store.use((s) => s.build({ work }));
  assert.equal(result.hit, false);
  const old = JSON.parse(
    (await promisify(execFile)(process.execPath, ['--input-type=module', '-e', worker, root]))
      .stdout,
  );
  assert.equal(old.hit, false);
});

test('a transfer worker keeps its reservation and cleanup lease after the scheduler exits', async (t) => {
  const root = await temporary(t);
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import {Store} from '3d-data-builder';
      await new Store(process.argv[1]).use(s => s.reserve('install',2**31,async (files)=>{
        process.send(files ?? []);
        await new Promise(()=>setInterval(()=>{},1000));
      }));
    `,
      root,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  t.after(() => {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  });
  const exited = once(child, 'exit');
  const [files] = await Promise.race([
    once(child, 'message'),
    exited.then(() => {
      throw Error('transfer exited before starting');
    }),
  ]);
  const handles = files.map((file: string) => {
    const db = new DatabaseSync(file);
    db.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    return db;
  });
  try {
    child.kill('SIGKILL');
    await exited;
    const { bavail, bsize } = await statfs(root);
    const store = new Store(root, { reserveBytes: Math.max(0, bavail * bsize - 2 ** 30) });
    await assert.rejects(store.clean({ apply: true }), /in use/i);
    await assert.rejects(
      store.use((s) => s.reserve('different', 1, async () => true)),
      /Insufficient disk space/,
    );
  } finally {
    for (const db of handles) db.close();
  }
  assert.equal(await new Store(root).use((s) => s.reserve('install', 1, async () => true)), true);
});
