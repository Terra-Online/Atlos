import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { describe, test } from 'node:test';
import { createRunner, ROOT } from './task-runner.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseTask, runTask } from './tasks.mjs';
import { verifyArtifact, verifyOutput } from './release-artifact.mjs';
import { archiveImages } from './lib/archive-images.mjs';
import { hashFiles, verifyLive, verifyReferences } from './release-snapshot.mjs';
import { createReleaseStore } from './release-store.mjs';
import { isManagedAsset, cleanupCandidates, expiredReleaseAssets } from './lib/release-retention.mjs';
import { createServer } from 'node:http';
import { distribution, writeProductionReport } from './report-production.mjs';
import { createProductionServer, readProductionArtifact } from './lib/production-server.mjs';
import { buildMarkerLookup } from './build-marker-lookup.mjs';
import { buildClipIndex } from './tile-index.js';
import { completeSeoOgFullVerification, enqueueSeoOgPublishChanges, readSeoOgPublishQueue } from './seo-og-publish-queue.js';
import { localBuildCache } from './lib/local-build-cache.mjs';
import { stagePublic } from './lib/stage-files.mjs';

test('staged public copies exclude stale point exports, keep independent files and materialize links', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-public-copy-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'public');
    const directory = path.join(source, 'images');
    const file = path.join(directory, 'icon.txt');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, 'v1');
    const finderFiles = ['.DS_Store', 'images/.DS_Store'];
    for (const finder of finderFiles) await fs.writeFile(path.join(source, finder), 'finder');
    for (const target of ['oss', 'r2']) {
        const pages = path.join(source, 'seo/points', target);
        await fs.mkdir(pages, { recursive: true });
        await fs.writeFile(path.join(pages, '1234567.html'), target);
    }
    async function copy(name) {
        const output = path.join(root, name);
        await fs.mkdir(output);
        await stagePublic(source, output);
        return output;
    }
    const regular = await copy('regular');
    await fs.writeFile(file, 'v2');
    assert.equal(await fs.readFile(path.join(regular, 'images/icon.txt'), 'utf8'), 'v1');
    await fs.symlink(directory, path.join(source, 'linked'), 'junction');
    const linked = await copy('with-link');
    assert.ok((await fs.lstat(path.join(linked, 'linked'))).isDirectory());
    assert.equal(await fs.readFile(path.join(linked, 'linked/icon.txt'), 'utf8'), 'v2');
    for (const output of [regular, linked]) {
        await assert.rejects(fs.stat(path.join(output, 'seo/points')), { code: 'ENOENT' });
        const entries = await fs.readdir(output, { recursive: true });
        assert.ok(entries.every((entry) => path.basename(entry) !== '.DS_Store'));
    }
    for (const finder of finderFiles) assert.equal(await fs.readFile(path.join(source, finder), 'utf8'), 'finder');
});

test('point lookup indexes source shards separately from moved positions and archive uniqueness', () => {
    const markers = [
        { id: '1', type: 'archive', subregId: 'B', x: 0, y: 0, z: 0 },
        { id: '2', type: 'common', subregId: 'B', x: 1, y: 0, z: 0 },
        { id: '3', type: 'common', subregId: 'A', x: 2, y: 0, z: 0 },
    ];
    const index = buildMarkerLookup(markers, new Map([['1', 'A'], ['2', 'B'], ['3', 'A'], ['4', 'A']]), {
        archive: { category: { main: 'files' } }, common: { category: { main: 'files' } },
    });
    assert.deepEqual(index.subregions, ['A', 'B']);
    // An untyped source row remains addressable without becoming a guide target.
    assert.deepEqual(index.points, { 1: 0, 2: 1, 3: 0, 4: 0 });
    assert.deepEqual(Object.entries(index.moved), [['1', 'B']]);
    assert.deepEqual(index.archives, { archive: '1', common: null });
    assert.deepEqual(index.firstTypes, { archive: '1', common: '2' });
    assert.deepEqual(index.representatives, { archive: ['1'], common: ['2', '3'] });
});

test('world lookup preserves same-shard first representatives and rejects a new cross-shard ambiguity', () => {
    const rows = [
        { id: '1', type: 'item', subregId: 'A', x: 0, y: 0, z: 0 },
        { id: '2', type: 'item', subregId: 'A', x: 0, y: 0, z: 0 },
    ];
    const types = { item: { category: { main: 'item' } } };
    const index = buildMarkerLookup(rows, new Map([['1', 'A'], ['2', 'A']]), types);
    assert.deepEqual(index.representatives, { item: ['1'] });
    assert.throws(() => buildMarkerLookup(rows, new Map([['1', 'A'], ['2', 'B']]), types), /spans source shards/);
});

test('unknown raw types keep bitmap IDs but do not enter user-visible statistics', () => {
    const rows = [{ id: '1', type: 'unmapped', subregId: 'A', x: 0, y: 0, z: 0 }];
    const index = buildMarkerLookup(rows, new Map([['1', 'A']]), {});
    assert.deepEqual(index.points, { 1: 0 });
    assert.deepEqual(index.representatives, {});
});

const fixture = async (t, fail = () => false) => {
    await fs.mkdir(path.join(ROOT, '.cache'), { recursive: true });
    const root = await fs.mkdtemp(path.join(ROOT, '.cache/workflow-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const states = new Map();
    const deletedAssets = [];
    const live = new Map();
    let buildNumber = 0;
    const write = async (file, text = 'fixture') => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, text);
    };
    const execute = async (command, args, { env, cwd }) => {
        const call = { command, args, env, cwd };
        calls.push(call);
        if (fail(call)) throw new Error('injected failure');
        const stagedMain = args.includes('./scripts/build-staged-main.mjs');
        const directApp = path.basename(args[0] || '') === 'vite.js';
        if (stagedMain || ((directApp || args.includes('vite')) && args.includes('build'))) {
            const dir = stagedMain ? args[1] : args[args.indexOf('--outDir') + 1];
            await fs.rm(dir, { recursive: true, force: true });
            const app = directApp ? `@atlos/${path.basename(cwd)}` : args.find((arg) => arg.startsWith('@atlos/'));
            const name = app === '@atlos/intel'
                ? 'intel'
                : app === '@atlos/user-hub'
                  ? 'me'
                  : app === '@atlos/layers'
                    ? 'layer'
                    : '';
            if (name === 'layer') await write(path.join(dir, 'regions/index.json'), '{}');
            const prefix = name
                ? `/${name}`
                : `https://test.invalid/${env.DEPLOY_CHANNEL === 'beta' ? 'beta' : 'prod'}`;
            const asset = `app-${++buildNumber}`;
            await write(
                path.join(dir, 'index.html'),
                `<html><script type="module" src="${prefix}/assets/${asset}.js"></script><link rel="stylesheet" href="${prefix}/assets/${asset}.css"></html>`,
            );
            await write(
                path.join(dir, `assets/${asset}.js`),
                `export default ${buildNumber};`,
            );
            await write(
                path.join(dir, `assets/${asset}.css`),
                `body{opacity:1}`,
            );
            if (!name && env.ATLOS_SOURCE_ONLY !== '1') {
                const { default: sharp } = await import('sharp');
                const webp = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } }).webp().toBuffer();
                for (const file of archiveImages) await write(path.join(dir, file), webp);
            }
        }
        if (env.SEO_PUBLIC_OUT_DIR) {
            await write(path.join(env.SEO_PUBLIC_OUT_DIR, 'robots.txt'));
            await write(path.join(env.SEO_PUBLIC_OUT_DIR, 'sitemap.xml'));
            await write(
                path.join(
                    env.SEO_PUBLIC_OUT_DIR,
                    'seo/points',
                    env.BUILD_TARGET,
                    'Ab12345.html',
                ),
            );
        }
        if (
            (args.includes('pages') && args.includes('deploy')) ||
            args.includes('./scripts/deploy-cn-server.sh')
        ) {
            const files = await hashFiles(env.DIST_DIR);
            const contents = new Map();
            for (const file of Object.keys(files))
                contents.set(
                    file,
                    await fs.readFile(path.join(env.DIST_DIR, file)),
                );
            live.set(`${env.BUILD_TARGET}-${env.DEPLOY_CHANNEL}`, contents);
        }
    };
    for (const storage of ['oss', 'r2'])
        await write(
            path.join(
                root,
                'config',
                storage === 'oss' ? 'config.json' : 'config.r2.json',
            ),
            JSON.stringify({
                web: {
                    build: {
                        cdn: 'https://test.invalid',
                        [storage]: { prefix: '/prod', bucket: 'test' },
                        deployChannels: {
                            beta: { [`${storage}Prefix`]: '/beta' },
                        },
                    },
                },
            }),
        );
    const releaseStore = async (_runner, options, target) => {
        const key = `${target}-${options.channel}`;
        return {
            read: async () => states.get(key),
            write: async (state) => {
                states.set(key, state);
            },
            deleteAssets: async (id) => {
                assert.equal(states.get(key).id, id);
                assert.equal(states.get(key).status, 'ready');
                deletedAssets.push(...expiredReleaseAssets(states.get(key).assets, Date.now()));
            },
        };
    };
    const fetch = async (url) => {
        const storage = url.hostname.endsWith('.cn') ? 'oss' : 'r2';
        const channel = url.hostname.startsWith('beta.') ? 'beta' : 'prod';
        const file =
            url.pathname.replace(/^\//, '').replace(/\/$/, '/index.html') ||
            'index.html';
        const assetFile = file.replace(/^(?:prod|beta)\//, '');
        const body =
            live.get(`${storage}-${channel}`)?.get(file) ||
            [...live.values()].map((site) => site.get(assetFile)).find(Boolean);
        return new Response(body || 'not found', {
            status: body ? 200 : 404,
            headers: {
                'Content-Type': file.endsWith('.html')
                    ? 'text/html'
                    : file.endsWith('.css')
                      ? 'text/css'
                      : 'application/javascript',
            },
        });
    };
    return {
        root,
        calls,
        execute,
        env: {},
        write,
        releaseStore,
        fetch,
        states,
        deletedAssets,
        live,
        log: () => {},
    };
};
const isRemote = ({ args }) =>
    args.some(
        (arg) => /publish-|deploy-cn-server/.test(arg) || arg === 'deploy',
    );
const countScript = (calls, file) =>
    calls.filter(({ args }) => args.includes(`./scripts/${file}`)).length;

test('rejects invalid release arguments before any work and accepts pnpm separators', () => {
    assert.equal(
        parseTask(['deploy', '--target', 'all', '--', '--skip-og']).skipOg,
        true,
    );
    assert.equal(
        parseTask(['build', '--target=org', '--channel=beta']).target,
        'org',
    );
    assert.equal(parseTask(['og', '--compact']).compact, true);
    for (const command of ['build', 'deploy', 'publish', 'package', 'og'])
        assert.equal(parseTask([command]).target, 'org');
    for (const args of [
        ['build', '--deploy'],
        ['og', '--action', 'refresh', '--compact'],
        ['og', '--action', 'publish', '--compact'],
        ['build', '--target', 'typo'],
        ['deploy', '--target', 'all', '--channel', 'beta'],
        ['publish', '--target', 'org', '--only', 'server'],
        ['publish', '--target', 'cn', '--only', 'server', '--channel', 'beta'],
        ['build', '--channel', 'typo'],
        ['build', '--target', 'all', '--dist-dir', 'x'],
        ['build', '--split-tiles', '--source-only'],
        ['deploy', '--split-tiles', '--app', 'intel'],
        ['type-check', '--app', 'scripts'],
        ['test', '--app', 'search'],
        ['deploy', '--app', 'main'],
        ['publish', '--app', 'all'],
        ['publish', '--app', 'intel', '--only', 'pages'],
    ])
        assert.throws(() => parseTask(args, {}));
});

test('full build delegates font sync once to the catalog without publishing', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'all'], {
        ...f,
        env: { VITE_AUTH_BASE: 'https://auth.test.invalid' },
    });
    assert.equal(countScript(f.calls, 'build-markers.mjs'), 1);
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 1);
    assert.equal(
        f.calls.filter(({ command }) => command === 'python3').length,
        0,
    );
    assert.equal(countScript(f.calls, 'fonts/catalog.mjs'), 1);
    assert.equal(f.calls.filter(({ args }) => args.includes('vite')).length, 8);
    assert.equal(f.calls.filter(({ args }) => args.includes('@atlos/layers') && args.includes('build')).length, 2);
    assert.equal(f.calls.some(isRemote), false);
    assert.ok(
        f.calls
            .filter(({ args }) => args.includes('@atlos/user-hub'))
            .every(
                ({ env }) => env.VITE_AUTH_BASE === 'https://auth.test.invalid',
            ),
    );
    for (const target of ['cn', 'org'])
        await verifyArtifact(
            path.join(f.root, 'dist', target === 'cn' ? 'oss' : 'r2'),
            { channel: 'prod' },
            target,
        );
});

test('skip OG and subset propagate through both site pipelines and shared Worker waits for both', async (t) => {
    const f = await fixture(t);
    await runTask(
        ['deploy', '--target', 'all', '--skip-og', '--skip-subset-fonts'],
        f,
    );
    assert.equal(
        f.calls.some(({ command }) => command === 'python3'),
        false,
    );
    assert.equal(
        f.calls.some(({ env }) => env.SEO_IMAGE_ONLY === '1'),
        false,
    );
    for (const call of f.calls
        .filter(isRemote)
        .filter(({ args }) => !args.includes('oem-relink')))
        assert.equal(call.env.SEO_SKIP_OG_UPLOAD, '1');
    assert.deepEqual(f.calls.at(-1).args, [
        '--filter',
        'oem-relink',
        'run',
        'deploy',
    ]);
});

test('keeping objects saves both release receipts and optional HTTP failures do not invalidate publication', async (t) => {
    const f = await fixture(t);
    const cleanup = [];
    const releaseStore = async (...args) => ({
        ...await f.releaseStore(...args),
        deleteAssets: async () => cleanup.push(args[2]),
    });
    const deps = { ...f, releaseStore };
    const expired = 'assets/expired-Ab012345cDef.js';
    const active = 'assets/main-Ab012345cDef.js';
    for (const target of ['org', 'cn'])
        f.states.set(`${target}-prod`, { assets: { active: [active], retired: { [expired]: 1 } } });
    await runTask(['deploy', '--target', 'all', '--keep-remote-objects'], deps);
    for (const [target, script] of [['org', 'publish-R2.js'], ['cn', 'deploy-cn-server.sh']]) {
        const call = f.calls.find(({ args }) => args.includes(`./scripts/${script}`));
        assert.equal(call.env.ATLOS_KEEP_REMOTE_OBJECTS, '1');
        assert.equal(call.env.SEO_SKIP_OG_UPLOAD, '0');
        const state = f.states.get(`${target}-prod`);
        assert.equal(state.status, 'ready');
        assert.ok(state.assets.retired[active] > 1);
        assert.equal(state.assets.retired[expired], 1);
        await fs.access(path.join(f.root, `.release-work/${target}-prod/published/.atlos-snapshot.json`));
        await runTask(['publish', '--target', target, '--keep-remote-objects'], deps);
    }
    assert.deepEqual(cleanup, []);
    await runTask(['publish', '--target', 'org'], deps);
    assert.deepEqual(cleanup, ['org']);
    let requests = 0;
    const offline = { ...deps, fetch: async () => { requests++; throw new Error('live check failed'); } };
    await runTask(['publish', '--keep-remote-objects'], offline);
    assert.equal(requests, 0);
    await runTask(['publish', '--keep-remote-objects', '--verify-live'], offline);
    assert.equal(requests, 1);
    assert.equal(f.states.get('org-prod').status, 'ready');
});

test('a failed Pages deployment resumes after R2 and a failed Worker retries without either site', async (t) => {
    let reject = 'pages';
    const f = await fixture(t, ({ args }) => args.includes('deploy') && args.includes(reject));
    const deploy = ['deploy', '--target', 'all', '--skip-og'];
    await assert.rejects(runTask(deploy, f), AggregateError);
    const cn = f.states.get('cn-prod').id;
    const org = f.states.get('org-prod').id;
    const resume = [...deploy, '--resume'];
    f.calls.length = 0;
    reject = 'oem-relink';
    await assert.rejects(runTask(resume, f), /injected failure/);
    assert.equal(f.calls.length, 3);
    assert.equal(f.calls[0].args[0], './scripts/package-pages.mjs');
    assert.ok(f.calls[1].args.includes('pages'));
    assert.ok(f.calls[2].args.includes('oem-relink'));
    assert.equal(f.states.get('cn-prod').id, cn);
    assert.equal(f.states.get('org-prod').id, org);
    assert.equal(f.states.get('org-prod').status, 'ready');
    f.calls.length = 0;
    reject = '';
    await runTask(resume, f);
    assert.deepEqual(f.calls.map(call => call.args), [['--filter', 'oem-relink', 'run', 'deploy']]);
    await assert.rejects(runTask(resume, f), /No pending release/);
});

test('CN retries the server switch without OSS and refuses stale progress', async (t) => {
    let fail = true;
    const f = await fixture(t, ({ args }) => fail && args.includes('./scripts/deploy-cn-server.sh'));
    const deploy = ['deploy', '--target', 'cn'];
    await assert.rejects(runTask(deploy, f), AggregateError);
    assert.equal(countScript(f.calls, 'publish-oss.js'), 1);
    // A new candidate that fails before upload must not erase the existing
    // server-only retry while the original build is still available.
    await assert.rejects(runTask(deploy, {
        ...f, execute: async (command, args, opts) => {
            if (opts.env.SEO_PUBLIC_OUT_DIR) throw new Error('new candidate failed');
            return f.execute(command, args, opts);
        },
    }), AggregateError);
    assert.equal(countScript(f.calls, 'publish-oss.js'), 1);
    f.calls.length = 0;
    fail = false;
    const resume = [...deploy, '--resume'];
    await assert.rejects(runTask([...resume, '--skip-og'], f), /options or Worker inputs changed/);
    const previous = f.states.get('cn-prod');
    f.states.set('cn-prod', { ...previous, id: 'other-release' });
    await assert.rejects(runTask(resume, f), AggregateError);
    f.states.set('cn-prod', previous);
    const file = path.join(f.root, 'dist/oss/index.html');
    const saved = await fs.readFile(file);
    await fs.appendFile(file, 'tampered');
    await assert.rejects(runTask(resume, f), AggregateError);
    assert.equal(f.calls.length, 0);
    await fs.writeFile(file, saved);
    await runTask(resume, f);
    assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].args.includes('--server-only'));
});

test('a superseded upload cannot switch CN or Pages entrypoints', async (t) => {
    for (const [target, upload] of [['cn', 'publish-oss.js'], ['org', 'publish-R2.js']]) {
        const f = await fixture(t);
        await runTask(['build', '--target', target], f);
        const replacement = { id: 'another-release', status: 'ready' };
        const execute = async (command, args, opts) => {
            await f.execute(command, args, opts);
            if (args.includes('./scripts/' + upload)) f.states.set(target + '-prod', replacement);
        };
        await assert.rejects(runTask(['publish', '--target', target], { ...f, execute }), /Another publication/);
        assert.equal(countScript(f.calls, upload), 1);
        assert.equal(f.live.size, 0);
        assert.deepEqual(f.states.get(target + '-prod'), replacement);
    }
});

test('a failed CN rebuild preserves the last site for an independent app release', async (t) => {
    const f = await fixture(t);
    await runTask(['deploy', '--target', 'cn', '--skip-og'], f);
    const before = await hashFiles(path.join(f.root, 'dist/oss'));
    const execute = async (command, args, opts) => {
        if (opts.env.SEO_PUBLIC_OUT_DIR) throw new Error('point page generation failed');
        return f.execute(command, args, opts);
    };
    f.calls.length = 0;
    await assert.rejects(runTask(['deploy', '--target', 'cn', '--skip-og'], { ...f, execute }), AggregateError);
    assert.equal(f.calls.some(isRemote), false);
    assert.deepEqual(await hashFiles(path.join(f.root, 'dist/oss')), before);
    await runTask(['deploy', '--target', 'cn', '--app', 'user-hub'], f);
});

test('a failed ready-state write can finish locally without repeating any upload', async (t) => {
    const f = await fixture(t);
    await runTask(['build'], f);
    const releaseStore = async (...args) => {
        const store = await f.releaseStore(...args);
        return { ...store, write: state => {
            if (state.status === 'ready') throw new Error('storage offline');
            return store.write(state);
        } };
    };
    await assert.rejects(runTask(['publish'], { ...f, releaseStore }), /storage offline/);
    f.calls.length = 0;
    await runTask(['publish', '--resume'], f);
    assert.equal(f.calls.length, 0);
    assert.equal(f.states.get('org-prod').status, 'ready');
});

test('only a trusted previous full release enables incremental publication', async (t) => {
    const f = await fixture(t);
    const plans = [];
    const execute = async (command, args, opts) => {
        if (args.includes('./scripts/publish-R2.js')) {
            const plan = opts.env.ATLOS_RELEASE_CHANGES;
            plans.push(plan ? JSON.parse(await fs.readFile(plan)) : null);
        }
        return f.execute(command, args, opts);
    };
    const publish = (...args) => runTask(['publish', ...args], { ...f, execute });
    await runTask(['build'], f);
    const tile = 'satellite/WL/1/2_3.webp';
    await f.write(path.join(f.root, 'dist/r2', tile), 'one');
    await publish();
    await publish();
    await f.write(path.join(f.root, 'dist/r2', tile), 'two');
    await publish();
    await fs.unlink(path.join(f.root, 'dist/r2', tile));
    await publish();
    await publish('--reconcile');
    f.states.get('org-prod').id = 'another-host';
    await publish();
    assert.equal(plans[0], null);
    assert.deepEqual(plans[1].changed, []);
    assert.deepEqual(plans[2].changed, [tile]);
    assert.deepEqual(plans[3].reconcile, ['satellite']);
    assert.deepEqual(plans.slice(4), [null, null]);
});

test('an independently built candidate remains an incremental and standalone baseline', async (t) => {
    const f = await fixture(t);
    const plans = [];
    const execute = async (command, args, opts) => {
        if (args.includes('./scripts/publish-oss.js')) {
            const plan = opts.env.ATLOS_RELEASE_CHANGES;
            plans.push(plan ? JSON.parse(await fs.readFile(plan)) : null);
        }
        await f.execute(command, args, opts);
    };
    const candidate = path.join(f.root, 'dist/releases/fix/oss');
    const site = ['--target', 'cn', '--dist-dir', candidate];
    await runTask(['build', ...site], f);
    const publish = (...args) => runTask(['publish', ...site, ...args], { ...f, execute });
    await publish();
    await f.write(path.join(candidate, 'robots.txt'), 'new');
    await publish();
    assert.deepEqual(plans, [null, { changed: ['robots.txt'], reconcile: [] }]);
    const server = () => f.calls.filter(({ args }) => args.includes('./scripts/deploy-cn-server.sh')).at(-1);
    assert.ok(server().args.includes('--rsync'));
    await publish('--reconcile');
    assert.equal(plans.at(-1), null);
    assert.ok(!server().args.includes('--rsync'));

    // Other work may have replaced both the candidate and the default build.
    await fs.rm(candidate, { recursive: true });
    await f.write(path.join(f.root, 'dist/oss/robots.txt'), 'unrelated');
    await runTask(['deploy', '--target', 'cn', '--app', 'intel'], f);
    assert.ok(server().args.includes('--rsync'));
    assert.equal(f.live.get('oss-prod').get('robots.txt').toString(), 'new');
});

test('R2 and OSS publishers defer tile and OG deletes, then reconcile on a normal retry', async (t) => {
    const { root, write } = await fixture(t);
    // Run the real publishers, including their OG subprocesses, against local SDK substitutes.
    for (const file of ['publish-R2.js', 'publish-oss.js', 'publish-seo-og-R2.js', 'publish-seo-og-OSS.js',
        'release-channel.js', 'tile-index.js', '../src/data/map/tilePath.js', 'seo-og-publish-queue.js',
        'lib/shared-assets.mjs', 'lib/cdn-object-policy.mjs'])
        await write(path.join(root, 'scripts', file), await fs.readFile(new URL(file, import.meta.url)));
    await write(path.join(root, 'package.json'), '{"type":"module"}');
    const { default: sharp } = await import('sharp');
    const webp = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } }).webp().toBuffer();
    const tile = 'WL/1/2_3.webp';
    const neighbor = 'WL/1/3_3.webp';
    const etag = createHash('md5').update(webp).digest('hex');
    for (const sdk of ['ali-oss', '@aws-sdk/client-s3']) {
        const dir = path.join(root, 'node_modules', sdk);
        await write(path.join(dir, 'package.json'), '{"type":"module","exports":"./index.js"}');
        await write(path.join(dir, 'index.js'), `
            const listed = prefix => {
                if (process.env.ATLOS_RELEASE_CHANGES) throw new Error('Unexpected full listing: ' + prefix);
                if (prefix.includes('/seo/og/')) return [
                    { name: prefix + 'region-ES.jpg' }, { name: prefix + '0000Vuq.jpg' },
                ];
                // Same-size wrong clip, absent satellite, unchanged neighbors in both sources.
                const files = [{ name: prefix + 'obsolete.webp' },
                    { name: prefix + '${neighbor}', size: ${webp.length}, etag: '${etag}' }];
                if (prefix.endsWith('/clips/')) files.push({
                    name: prefix + '${tile}', size: ${webp.length}, etag: '00000000000000000000000000000000',
                });
                return files;
            };
            class Command { constructor(input) { this.input = input; } }
            export class ListObjectsV2Command extends Command {}
            export class PutObjectCommand extends Command {}
            export class HeadObjectCommand extends Command {}
            export class DeleteObjectsCommand extends Command {}
            export class S3Client {
                send(command) {
                    const { Prefix, Key, Delete, Body } = command.input;
                    if (command instanceof ListObjectsV2Command) return { Contents: listed(Prefix).map(
                        ({ name, size, etag }) => ({ Key: name, Size: size, ETag: etag })) };
                    if (command instanceof DeleteObjectsCommand) return this.deleteMulti(Delete.Objects.map(o => o.Key));
                    if (!(command instanceof PutObjectCommand)) throw new Error('Unexpected request');
                    Body.resume();
                    this.put(Key);
                }
                listV2({ prefix }) { return { objects: listed(prefix) }; }
                deleteMulti(keys) { for (const key of keys) console.log('DELETE', key); }
                put(key) { console.log('PUT', key); }
                copy(key, source) { console.log('COPY', source, key); }
            }
            export default S3Client;
        `);
    }
    const og = path.join(root, 'og');
    await write(path.join(og, 'region-WL.jpg'));
    const dist = path.join(root, 'dist');
    const sources = ['clips', 'satellite'];
    const finderFiles = ['.DS_Store', ...sources.flatMap((source) => [
        `${source}/.DS_Store`, `${source}/WL/1/.DS_Store`,
    ])];
    for (const source of sources) {
        await write(path.join(dist, source, tile), webp);
        await write(path.join(dist, source, neighbor), webp);
    }
    await write(path.join(dist, 'index.html'));
    for (const finder of finderFiles) await write(path.join(dist, finder), 'finder');
    for (const [script, store] of [['publish-R2.js', 'r2'], ['publish-oss.js', 'oss']]) {
        const run = (env) => execFileSync(process.execPath, [`./scripts/${script}`], {
            cwd: root, encoding: 'utf8', env: {
                PATH: path.dirname(process.execPath), DIST_DIR: 'dist', SEO_OG_OUTPUT_DIR: og, ...env,
            },
        }).split(/\r?\n/);
        await completeSeoOgFullVerification(og);
        const changes = path.join(root, 'changes.json');
        await write(changes, JSON.stringify({ changed: ['satellite/' + tile], reconcile: [] }));
        assert.deepEqual(run({ ATLOS_RELEASE_CHANGES: changes, SEO_SKIP_OG_UPLOAD: '1' })
            .filter(line => line.startsWith('PUT ') || line.startsWith('DELETE ')), ['PUT prod/satellite/' + tile]);
        const split = path.join(root, 'application');
        const layer = path.join(root, 'tiles', 'a'.repeat(64));
        await write(path.join(split, '.atlos-build.json'), JSON.stringify({ tileDigest: path.basename(layer) }));
        await write(path.join(split, 'satellite/index.html'), 'satellite shell');
        for (const source of sources) await write(path.join(layer, source, tile), webp);
        const uploaded = run({ DIST_DIR: split, ATLOS_TILE_DIR: layer, SEO_SKIP_OG_UPLOAD: '1' });
        for (const source of sources) {
            assert.ok(uploaded.includes('PUT prod/' + source + '/' + tile));
            const manifest = JSON.parse(await fs.readFile(path.join(split, source, '_index/manifest.v1.json')));
            assert.deepEqual(manifest.tileFiles, [tile]);
        }
        assert.ok(uploaded.includes('PUT prod/satellite/index.html'));
        if (store === 'oss') {
            const point = 'seo/points/oss/Ab12345.html';
            await write(path.join(dist, point), 'point page');
            await write(changes, JSON.stringify({ changed: [point], reconcile: [] }));
            const delta = { ATLOS_RELEASE_CHANGES: changes, SEO_SKIP_OG_UPLOAD: '1' };
            const requests = env => run(env).filter(line => /^(PUT|COPY|DELETE) /.test(line));
            assert.deepEqual(requests(delta), [`PUT prod/${point}`, `COPY prod/${point} prod/Ab12345/index.html`]);
            assert.deepEqual(requests({ ...delta, SEO_UPLOAD_POINT_ALIASES: '0' }), [`PUT prod/${point}`]);
            await fs.unlink(path.join(dist, point));
        }
        for (const force of ['0', '1']) {
            await enqueueSeoOgPublishChanges(og, { uploadTokens: ['region-WL'], deleteTokens: ['region-ES'] });
            const before = await readSeoOgPublishQueue(og);
            const kept = run({ ATLOS_KEEP_REMOTE_OBJECTS: '1', SEO_OG_FORCE_VERIFY: force });
            assert.deepEqual(kept.filter(line => line.startsWith('DELETE ')), []);
            for (const file of ['clips/_index/manifest.v1.json', 'satellite/_index/manifest.v1.json',
                `seo/og/${store}/region-WL.jpg`, 'index.html'])
                assert.ok(kept.includes(`PUT prod/${file}`), file);
            assert.ok(kept.every((line) => !line.includes('.DS_Store')));
            for (const source of sources) {
                assert.ok(kept.includes(`PUT prod/${source}/${tile}`));
                assert.ok(!kept.includes(`PUT prod/${source}/${neighbor}`));
                const manifest = JSON.parse(await fs.readFile(path.join(dist, source, '_index/manifest.v1.json'), 'utf8'));
                assert.deepEqual(manifest.tileFiles, [tile, neighbor]);
                assert.deepEqual(await fs.readFile(path.join(dist, source, tile)), webp);
            }
            const after = await readSeoOgPublishQueue(og);
            assert.deepEqual(after.entries, { 'region-ES': before.entries['region-ES'] });
            assert.equal(after.requiresFullVerification, force === '1');
            const expected = ['clips/obsolete.webp', 'satellite/obsolete.webp', `seo/og/${store}/region-ES.jpg`];
            if (force === '1') expected.push(`seo/og/${store}/0000Vuq.jpg`);
            assert.deepEqual(run({}).filter(line => line.startsWith('DELETE ')).sort(),
                expected.map(file => `DELETE prod/${file}`).sort());
            const done = await readSeoOgPublishQueue(og);
            assert.deepEqual(done.entries, {});
            assert.equal(done.requiresFullVerification, false);
        }
    }
    for (const finder of finderFiles) assert.equal(await fs.readFile(path.join(dist, finder), 'utf8'), 'finder');
});

test('explicit all-target deploy builds OG for both targets and independent beta deploy only publishes ORG', async (t) => {
    const f = await fixture(t);
    await runTask(['deploy', '--target', 'all', '--skip-subset'], f);
    assert.equal(
        f.calls.filter(({ env }) => env.SEO_IMAGE_ONLY === '1').length,
        2,
    );
    const beta = await fixture(t);
    await runTask(
        [
            'deploy',
            '--target',
            'org',
            '--channel',
            'beta',
            '--skip-subset',
            '--skip-og',
        ],
        beta,
    );
    assert.equal(
        beta.calls.some(({ env }) => env.BUILD_TARGET === 'oss'),
        false,
    );
    assert.equal(
        beta.calls.some(({ args }) => args.includes('oem-relink')),
        false,
    );
    const pages = beta.calls.find(
        ({ args }) => args.includes('pages') && args.includes('deploy'),
    );
    assert.ok(pages.args.includes('oem-root-uatenv'));
    assert.ok(pages.args.includes('beta'));
});

test('a failed site waits for its peer and prevents the shared Worker deployment', async (t) => {
    const f = await fixture(t, ({ args }) =>
        args.includes('./scripts/publish-R2.js'),
    );
    await assert.rejects(
        runTask(['deploy', '--target', 'all', '--skip-subset', '--skip-og'], f),
        AggregateError,
    );
    assert.equal(
        f.calls.some(({ args }) =>
            args.includes('./scripts/deploy-cn-server.sh'),
        ),
        true,
    );
    assert.equal(
        f.calls.some(
            ({ args }) =>
                args.includes('oem-relink') && args.includes('deploy'),
        ),
        false,
    );
});

test('a full artifact from before WebP conversion can still be republished', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'cn', '--skip-subset'], f);
    const dir = path.join(f.root, 'dist/oss');
    const receipt = path.join(dir, '.atlos-build.json');
    const info = JSON.parse(await fs.readFile(receipt, 'utf8'));
    assert.equal(info.archiveWebp, true);
    delete info.archiveWebp;
    await fs.writeFile(receipt, JSON.stringify(info));
    for (const file of archiveImages) await fs.rm(path.join(dir, file));

    await runTask(['publish', '--target', 'cn', '--only', 'server'], f);
    assert.ok(f.calls.some(({ args }) => args.includes('./scripts/deploy-cn-server.sh')));
});

test('publish-only refuses wrong channels, missing resources or apps, stale partial rebuilds, and source-only artifacts', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'cn', '--skip-subset'], f);
    const initial = f.calls.length;
    await assert.rejects(
        runTask(
            ['publish', '--target', 'cn', '--only', 'oss', '--channel', 'beta'],
            f,
        ),
        /mismatch/,
    );
    assert.equal(f.calls.length, initial);
    const image = path.join(f.root, 'dist/oss', archiveImages[0]);
    const webp = await fs.readFile(image);
    await fs.rm(image);
    await assert.rejects(runTask(['publish', '--target', 'cn', '--only', 'oss'], f), /Missing or invalid archive WebP/);
    await fs.writeFile(image, webp);
    assert.equal(f.calls.length, initial);
    await fs.rm(path.join(f.root, 'dist/oss/me/index.html'));
    await assert.rejects(
        runTask(['publish', '--target', 'cn', '--only', 'server'], f),
        /ENOENT/,
    );
    await runTask(
        ['build', '--target', 'cn', '--app', 'main', '--skip-subset'],
        f,
    );
    await assert.rejects(
        runTask(['publish', '--target', 'cn', '--only', 'oss'], f),
        /ENOENT/,
    );
    await runTask(
        ['build', '--target', 'cn', '--source-only', '--skip-subset'],
        f,
    );
    await assert.rejects(
        runTask(['publish', '--target', 'cn', '--only', 'oss'], f),
        /Source-only/,
    );
});

test('offline preflight checks built coverage without contacting the release store or publishing', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--channel', 'beta'], f);
    const snapshot = (layer) => JSON.stringify({ version: 1, regions: { WL: { 1: { [layer]: { 1: [1, 1] } } } } });
    const dist = path.join(f.root, 'dist/r2');
    await f.write(path.join(f.root, 'src/data/map/tileCoverage.json'), snapshot(''));
    await f.write(path.join(f.root, 'src/data/map/satelliteCoverage.json'), snapshot('night'));
    await f.write(path.join(dist, 'clips/WL/1/1_1.webp'));
    const night = path.join(dist, 'satellite/WL/night/1/1_1.webp');
    await f.write(night);
    const offline = () => assert.fail('unexpected remote access');
    const check = () => runTask(['preflight', '--channel', 'beta'], {
        ...f, releaseStore: offline, fetch: offline, execute: offline,
    });
    await check();
    await fs.rm(night);
    await assert.rejects(check(), /Built satellite coverage differs/);
    await assert.rejects(runTask(['preflight'], f), /target\/channel mismatch/);
});

test('split candidates pin the two tile trees, reuse them for app releases and isolate repairs', async (t) => {
    const f = await fixture(t);
    const dist = path.join(f.root, 'dist/releases/task/oss');
    const site = ['--target', 'cn', '--dist-dir', dist];
    const tile = 'clips/WL/1/1_1.webp';
    const night = 'satellite/WL/night/1/1_1.webp';
    const input = path.join(f.root, 'public', tile);
    await f.write(input, 'old');
    await f.write(path.join(f.root, 'public', night), 'night');
    await f.write(path.join(f.root, 'public/clips/Jinlong/1/1_1.webp'));
    await f.write(path.join(f.root, 'public/clips/tool.sh'));
    await f.write(path.join(f.root, 'node_modules/example/package.json'), '{}');
    for (const [name, layer] of [['tile', ''], ['satellite', 'night']]) {
        await f.write(path.join(f.root, `src/data/map/${name}Coverage.json`),
            JSON.stringify({ regions: { WL: { 1: { [layer]: { 1: [1, 1] } } } } }));
    }
    const build = () => runTask(['build', ...site, '--split-tiles'], f);
    const publish = () => runTask(['publish', ...site, '--skip-og'], f);
    await build();
    await runTask(['preflight', ...site], f);
    await f.write(input, 'new');
    await assert.rejects(publish(), /Tile inputs differ/);
    assert.equal(f.states.size, 0);
    await f.write(input, 'old');
    await publish();
    const server = () => f.calls.filter(call => call.args.includes('./scripts/deploy-cn-server.sh')).at(-1);
    const layer = server().env.ATLOS_TILE_DIR;
    assert.deepEqual(Object.keys(await hashFiles(layer)), [tile, night]);
    await fs.access(path.join(dist, 'clips/_index/manifest.v1.json'));
    await assert.rejects(fs.access(path.join(dist, tile)), { code: 'ENOENT' });
    await f.write(input, 'new');
    await runTask(['deploy', '--target', 'cn', '--app', 'intel'], f);
    assert.equal(server().env.ATLOS_TILE_DIR, layer);
    await build();
    await publish();
    const updated = server().env.ATLOS_TILE_DIR;
    assert.notEqual(updated, layer);
    assert.equal(await fs.readFile(path.join(layer, tile), 'utf8'), 'old');
    assert.equal(await fs.readFile(path.join(updated, tile), 'utf8'), 'new');
    const pinned = path.join(updated, tile);
    const prior = await fs.stat(pinned);
    await f.write(pinned, 'bad');
    await fs.utimes(pinned, prior.atime, prior.mtime);
    f.calls.length = 0;
    await assert.rejects(publish(), /Modified tile layer/);
    assert.equal(f.calls.some(isRemote), false);
    await f.write(pinned, 'new');
    await fs.unlink(path.join(updated, night));
    f.calls.length = 0;
    await assert.rejects(publish(), /Missing satellite tiles/);
    assert.equal(f.calls.some(isRemote), false);
});

test('publish preflight does not count macOS metadata as app assets', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'cn'], f);
    const dist = path.join(f.root, 'dist/oss');
    const assets = path.join(dist, 'assets');
    const existing = await fs.readdir(assets);
    await f.write(path.join(assets, '.DS_Store'), 'finder');
    for (const file of existing) await fs.rename(path.join(assets, file), path.join(dist, file));
    const publish = () => runTask(['publish', '--target', 'cn', '--keep-remote-objects'], f);
    await assert.rejects(publish(), /Empty main assets/);
    assert.equal(f.calls.some(isRemote), false);
    assert.equal(f.states.size, 0);
    assert.equal(await fs.readFile(path.join(assets, '.DS_Store'), 'utf8'), 'finder');
});

test('CN deploy and offline archives exclude Finder metadata without changing their source', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'cn'], f);
    const dist = path.join(f.root, 'dist/oss');
    const bin = path.join(f.root, 'bin');
    const archive = path.join(f.root, 'cn.zip');
    const finderFiles = ['.DS_Store', 'files/.DS_Store', 'clips/.DS_Store', 'clips/WL/1/.DS_Store'];
    for (const file of finderFiles) await f.write(path.join(dist, file), 'finder');
    const tile = 'WL/1/1_1.webp';
    const dirty = { version: 1, generatedAt: '2026-11-28', clipFileCount: 3, regions: ['WL'],
        tileFiles: ['.DS_Store', tile, 'WL/1/.DS_Store'], coverageFiles: ['_index/coverage/WL.v1.json'] };
    for (const source of ['clips', 'satellite']) {
        await f.write(path.join(dist, source, tile), 'tile');
        await f.write(path.join(dist, source, '_index/manifest.v1.json'), JSON.stringify(dirty));
        await f.write(path.join(dist, source, dirty.coverageFiles[0]), 'scope');
    }
    const tools = {
        scp: '#!/bin/sh\nexec /bin/cp "$1" "$ATLOS_TEST_ARCHIVE"\n',
        ssh: '#!/bin/sh\nexit 0\n',
    };
    for (const [command, content] of Object.entries(tools)) {
        const file = path.join(bin, command);
        await f.write(file, content);
        await fs.chmod(file, 0o755);
    }
    // Zip for real; redirect all external commands before running the CN shell.
    execFileSync('/bin/bash', [fileURLToPath(new URL('./deploy-cn-server.sh', import.meta.url)),
        '--skip-build', '--server-only', '--dist-dir', dist, '--host', 'test.invalid'], {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, ATLOS_TEST_ARCHIVE: archive },
    });
    const inspect = (file, prefix) => {
        const entries = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }).trim().split('\n');
        assert.ok(entries.includes(`${prefix}index.html`));
        assert.ok(entries.every((entry) => !entry.split('/').includes('.DS_Store')));
        const read = (entry) => execFileSync('unzip', ['-p', file, prefix + entry], { encoding: 'utf8' });
        for (const source of ['clips', 'satellite']) {
            assert.equal(read(`${source}/${tile}`), 'tile');
            assert.equal(read(`${source}/${dirty.coverageFiles[0]}`), 'scope');
            assert.deepEqual(JSON.parse(read(`${source}/_index/manifest.v1.json`)), {
                ...dirty, clipFileCount: 1, tileFiles: [tile],
            });
        }
    };
    inspect(archive, '');
    const output = path.join(f.root, 'archive');
    execFileSync(process.execPath, [fileURLToPath(new URL('./package-dist.mjs', import.meta.url)),
        '--target', 'cn', '--skip-build', '--dist-dir', dist, '--output-dir', output]);
    const files = await fs.readdir(output);
    inspect(path.join(output, files.find((file) => file.endsWith('.zip'))), 'dist/');
    for (const source of ['clips', 'satellite'])
        assert.equal(await fs.readFile(path.join(dist, source, '_index/manifest.v1.json'), 'utf8'), JSON.stringify(dirty));
    for (const file of finderFiles) assert.equal(await fs.readFile(path.join(dist, file), 'utf8'), 'finder');
});

test('CN swaps readable ZIP and incremental releases and leaves non-public files private', async (t) => {
    const f = await fixture(t);
    const dist = path.join(f.root, 'payload');
    const bin = path.join(f.root, 'bin');
    // Production rejects whitespace in SSH paths, even when the local checkout has spaces.
    const remote = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-cn-'));
    t.after(() => fs.rm(remote, { recursive: true, force: true }));
    const live = path.join(remote, 'dist');
    const tools = {
        scp: '#!/bin/sh\nexec /bin/cp "$1" "${2#*:}"\n',
        // Match SSH's shell parsing for the rsync receiver, keeping both ends local.
        ssh: '#!/bin/sh\ntest "$1" = test.invalid || exit 1\nshift\numask 077\nexec /bin/sh -c "$*"\n',
    };
    for (const [command, content] of Object.entries(tools)) {
        const file = path.join(bin, command);
        await f.write(file, content);
        await fs.chmod(file, 0o755);
    }
    let tileDir = '';
    const run = (...options) => execFileSync('/bin/bash', [fileURLToPath(new URL('./deploy-cn-server.sh', import.meta.url)),
        '--skip-build', '--server-only', '--dist-dir', dist, '--host', 'test.invalid', '--remote-dir', remote, ...options], {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, RSYNC_RSH: 'ssh', ATLOS_TILE_DIR: tileDir },
    });
    const mode = async (file) => (await fs.stat(file)).mode & 0o777;
    const assets = ['index.html', 'assets/main.js', 'layer/regions/WL/level.bin',
        'clips/WL/1/1_1.webp', 'files/images/reading_sm2l11m1_pic04'];
    const privateFiles = ['.atlos-build.json', '.env', 'assets/credentials.json', 'layer/hidden.key'];
    const build = async (version) => {
        for (const file of [...assets, ...privateFiles, '.vault/keys.json']) {
            const at = path.join(dist, file);
            await f.write(at, version);
            await fs.chmod(at, 0o600);
            for (let dir = path.dirname(at); dir !== f.root; dir = path.dirname(dir)) await fs.chmod(dir, 0o700);
        }
    };
    for (const version of ['older rollback', 'next release']) {
        await build(version);
        run();
        assert.equal(await mode(live), 0o755);
        for (const asset of assets) {
            assert.equal(await fs.readFile(path.join(live, asset), 'utf8'), version);
            assert.equal(await mode(path.join(live, asset)), 0o644, asset);
            assert.equal(await mode(path.dirname(path.join(live, asset))), 0o755, asset);
            assert.equal(await mode(path.join(dist, asset)), 0o600, asset);
        }
        for (const file of privateFiles) assert.equal(await mode(path.join(live, file)), 0o600, file);
        assert.equal(await mode(path.join(live, '.vault')), 0o700);
    }
    const tile = 'clips/WL/1/1_1.webp';
    const original = await fs.stat(path.join(live, tile));
    const entry = path.join(dist, 'index.html');
    const changed = 'same length!';
    const old = await fs.stat(path.join(live, 'index.html'));
    assert.equal(old.size, changed.length);
    await f.write(entry, changed);
    await fs.utimes(entry, old.atime, old.mtime);
    await fs.unlink(path.join(dist, 'assets/main.js'));
    await f.write(path.join(dist, 'assets/new.js'), 'new');
    await f.write(path.join(dist, 'assets/.DS_Store'));
    await f.write(path.join(live, 'layer/regions/index.json'), 'legacy');
    run('--rsync');
    assert.equal((await fs.stat(path.join(live, tile))).ino, original.ino);
    assert.equal(await fs.readFile(path.join(live, 'index.html'), 'utf8'), changed);
    assert.equal(await fs.readFile(path.join(live, 'layer/regions/index.json'), 'utf8'), 'legacy');
    assert.equal(await mode(path.join(live, 'assets/new.js')), 0o644);
    assert.equal(await mode(path.join(live, '.atlos-build.json')), 0o600);
    await assert.rejects(fs.access(path.join(live, 'assets/main.js')), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(live, 'assets/.DS_Store')), { code: 'ENOENT' });
    const previous = path.join(remote, 'dist.previous');
    assert.equal(await fs.readFile(path.join(previous, 'index.html'), 'utf8'), 'next release');
    await f.write(path.join(dist, tile), 'changed tile');
    await f.write(path.join(previous, 'assets/.DS_Store'));
    run('--rsync');
    // Reused paths must not leak from the older tree. Replacing a shared
    // hard link must also leave the previous release's bytes intact.
    assert.equal(await fs.readFile(path.join(live, tile), 'utf8'), 'changed tile');
    assert.equal(await fs.readFile(path.join(previous, tile), 'utf8'), 'next release');
    await assert.rejects(fs.access(path.join(live, 'assets/main.js')), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(live, 'assets/.DS_Store')), { code: 'ENOENT' });

    // Fail the second rename after the live directory has moved away.
    const mv = path.join(bin, 'mv');
    await f.write(mv, '#!/bin/sh\ncase "$1" in .dist-next.*/dist) exit 9;; esac\nexec /bin/mv "$@"\n');
    await fs.chmod(mv, 0o755);
    await f.write(entry, 'unpublished');
    assert.throws(() => run('--rsync'), { status: 9 });
    assert.equal(await fs.readFile(path.join(live, 'index.html'), 'utf8'), changed);
    await fs.unlink(mv);
    await fs.unlink(path.join(live, 'layer/regions/index.json'));
    // Neither a link in the local zip input nor one carried from an old catalog
    // may cross the public swap.
    const link = path.join(dist, 'assets', 'linked.js');
    await fs.symlink(path.join(dist, 'index.html'), link);
    assert.throws(run, /CN build contains a link or special file/);
    await fs.unlink(link);
    await fs.symlink(path.join(dist, 'index.html'), path.join(live, 'layer/regions/index.json'));
    assert.throws(run, /Staged CN release contains a link or special file/);
    assert.equal(await fs.readFile(path.join(live, 'index.html'), 'utf8'), changed);
    await fs.unlink(path.join(live, 'layer/regions/index.json'));
    await fs.unlink(path.join(dist, tile));
    tileDir = path.join(f.root, 'f'.repeat(64));
    await f.write(path.join(dist, '.atlos-build.json'), JSON.stringify({ tileDigest: path.basename(tileDir) }));
    await f.write(path.join(tileDir, tile), 'tiles only');
    await f.write(path.join(tileDir, 'satellite/WL/night/1/1_1.webp'), 'night');
    for (const args of [[], ['--rsync']]) {
        const shell = args.length ? 'updated' : 'original';
        await f.write(path.join(dist, 'satellite/index.html'), shell);
        run(...args);
        assert.equal(await fs.readFile(path.join(live, tile), 'utf8'), 'tiles only');
        assert.equal(await fs.readFile(path.join(live, 'satellite/index.html'), 'utf8'), shell);
        assert.equal(await fs.readFile(path.join(live, 'satellite/WL/night/1/1_1.webp'), 'utf8'), 'night');
    }
});

test('publish-only selects each recovery transport without rebuilding', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'all', '--skip-subset'], f);
    for (const [target, only, script] of [
        ['cn', 'oss', 'publish-oss.js'],
        ['cn', 'server', 'deploy-cn-server.sh'],
        ['org', 'r2', 'publish-R2.js'],
        ['org', 'resources', 'publish-R2.js'],
        ['org', 'pages', 'package-pages.mjs'],
    ]) {
        f.calls.length = 0;
        await runTask(
            ['publish', '--target', target, '--only', only, '--skip-og'],
            f,
        );
        assert.equal(
            f.calls.some(({ args }) => args.includes('build')),
            false,
        );
        assert.equal(countScript(f.calls, script), 1);
        if (only === 'server')
            assert.ok(f.calls[0].args.includes('--server-only'));
        if (only === 'resources')
            assert.equal(f.calls[0].env.R2_UPLOAD_PROFILE, 'resources');
        if (only === 'pages')
            assert.equal(countScript(f.calls, 'publish-R2.js'), 0);
    }
});

test('CI check builds all targets after preparing types only once and covers standalone tests', async (t) => {
    const f = await fixture(t);
    await runTask(['check', '--build', '--source-only', '--skip-subset'], f);
    assert.deepEqual(f.calls.filter(({ args }) => args.includes('./scripts/build-markers.mjs'))
        .map(({ args }) => args.includes('--check')), [false, true]);
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 1);
    assert.equal(f.calls.filter(({ args }) => args.includes('tsc')).length, 18);
    for (const pkg of ['3d-data-builder', '@atlos/game-client', '@atlos/world-data'])
        for (const command of ['typecheck', 'test'])
            assert.ok(f.calls.some(({ args }) => args.includes(pkg) && args.includes(command)), pkg + ' ' + command);
    assert.ok(f.calls.some(({ args }) =>
        args.includes('@opendfieldmap/ganglia') && args.includes('tsc'),
    ));
    assert.ok(f.calls.some(({ args }) =>
        args.includes('@opendfieldmap/ganglia') && args.includes('test'),
    ));
    assert.ok(f.calls.some(({ args }) =>
        args.includes('@atlos/world') && args.includes('tsconfig.worker.json'),
    ));
    assert.ok(f.calls.some(({ args }) => args.includes('@atlos/layers') && args.includes('test')));
    for (const suite of ['./scripts/world-source.test.mjs', './scripts/world-cdn.test.mjs',
        'packages/world-packer/**/*.test.ts', 'packages/world-viewer/**/*.test.ts', 'apps/world/dev/routing/moving-coin.test.mjs'])
        assert.ok(f.calls.some(({ args }) => args.includes('--test') && args.includes(suite)));
    assert.equal(
        f.calls.filter(({ args }) => args.includes('vitest')).length,
        4,
    );
    assert.ok(
        f.calls.some(({ args }) =>
            args.includes('apps/intel/vitest.config.ts'),
        ),
    );
    assert.ok(
        f.calls.some(({ args }) =>
            args.includes('apps/user-hub/vitest.config.ts'),
        ),
    );
    assert.equal(f.calls.some(isRemote), false);
});

test('ci-build prepares map data once and stops before building when type checking fails', async (t) => {
    const f = await fixture(t, ({ args }) => args.includes('tsc') && args.includes('oem-relink'));
    await assert.rejects(runTask(['ci-build', '--source-only'], f), /injected failure/);
    assert.deepEqual(f.calls.filter(({ args }) => args.includes('./scripts/build-markers.mjs'))
        .map(({ args }) => args.includes('--check')), [false, true]);
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 1);
    const typeChecks = f.calls.filter(({ args }) => args.includes('tsc'));
    assert.equal(typeChecks.length, 18);
    for (const pkg of ['3d-data-builder', '@atlos/game-client', '@atlos/world-data'])
        assert.ok(f.calls.some(({ args }) => args.includes(pkg) && args.includes('typecheck')), pkg);
    for (const config of ['tsconfig.app.json', 'tsconfig.node.json'])
        assert.ok(typeChecks.some(({ args }) => args.includes('@atlos/world-viewer') && args.includes(config)));
    for (const pkg of ['world-format', 'endfield-formats', 'endfield-install', 'endfield-cli'])
        assert.ok(typeChecks.some(({ args }) => args.includes('@atlos/' + pkg)));
    for (const required of ['@atlos/world-packer', '@opendfieldmap/ganglia', 'tsconfig.worker.json'])
        assert.ok(typeChecks.some(({ args }) => args.includes(required)));
    assert.ok(typeChecks.some(({ args }) => args.includes('apps/layers')));
    assert.equal(f.calls.some(({ args }) => args.includes('vite')), false);
});

test('local builds reuse only matching source, installed dependencies, environment and artifact', async (t) => {
    const f = await fixture(t);
    const dist = path.join(f.root, 'dist/r2');
    const source = path.join(f.root, 'src/main.tsx');
    const dependency = path.join(f.root, 'node_modules/example/index.js');
    const output = path.join(dist, 'index.html');
    const runner = { root: f.root, env: {} };
    const inspect = () => localBuildCache(runner, { command: 'build', channel: 'prod' }, 'org', dist)();
    await f.write(source, 'abc');
    await f.write(dependency, 'foo');
    await f.write(output, 'old');
    await (await inspect()).record(dist);
    assert.equal((await inspect()).matches, true);
    await f.write(path.join(f.root, 'src/.DS_Store'), 'finder input');
    await f.write(path.join(dist, '.DS_Store'), 'finder output');
    assert.equal((await inspect()).matches, true);
    const prior = await fs.stat(source);
    await f.write(source, 'xyz');
    await fs.utimes(source, prior.atime, prior.mtime);
    assert.equal((await inspect()).matches, false);
    await (await inspect()).record(dist);
    await f.write(output, 'new');
    assert.equal((await inspect()).matches, false);
    await (await inspect()).record(dist);
    await f.write(dependency, 'bar');
    assert.equal((await inspect()).matches, false);
    await (await inspect()).record(dist);
    await f.write(path.join(f.root, '.cache/seo/pages-r2-en-US.json'), '{"entries":{}}');
    assert.equal((await inspect()).matches, false);
    await (await inspect()).record(dist);
    const pending = await inspect();
    await f.write(path.join(f.root, 'src/new.ts'), 'edited while compiling');
    await assert.rejects(pending.record(dist), /inputs changed/);
    await (await inspect()).record(dist);
    runner.env.VITE_AUTH_BASE = 'https://other.invalid';
    assert.equal((await inspect()).matches, false);
});

test('selective CN builds reuse only independent bundles and recompose shared assets across candidates', async (t) => {
    const f = await fixture(t);
    await f.write(path.join(f.root, 'node_modules/example/package.json'), '{}');
    const built = [];
    const image = text => 'assets/shared/' + createHash('sha256').update(text).digest('hex').slice(0, 20) + '.png';
    const intel = path.join(f.root, 'apps/intel/src/App.tsx');
    await f.write(intel, 'old');
    await f.write(path.join(f.root, 'src/pages/MapPage.tsx'));
    const execute = async (command, args, context) => {
        await f.execute(command, args, context);
        const main = args.includes('./scripts/build-staged-main.mjs');
        if (!main && path.basename(args[0] || '') !== 'vite.js') return;
        const app = main ? 'main' : path.basename(context.cwd);
        built.push(app);
        const out = main ? args[1] : args[args.indexOf('--outDir') + 1];
        const content = app === 'intel' ? await fs.readFile(intel, 'utf8') : app;
        await f.write(path.join(out, image(content)), content);
        await f.write(path.join(out, image('common')), 'common');
        if (main) await f.write(path.join(out, 'clips/WL/1/1_1.webp'));
    };
    const build = async (dir, expected, action = 'build') => {
        built.length = 0;
        f.calls.length = 0;
        const args = action === 'deploy' ? ['--skip-og'] : ['--dist-dir', dir];
        await runTask([action, '--target', 'cn', ...args], { ...f, execute });
        assert.deepEqual(built.sort(), expected);
        assert.equal(countScript(f.calls, 'build-seo-pages.mjs'), Number(expected.includes('main')));
        const info = await verifyArtifact(dir, { channel: 'prod' }, 'cn');
        const files = await verifyReferences(dir, info, 'https://opendfieldmap.cn');
        const images = ['common', 'main', 'layers', 'user-hub', await fs.readFile(intel, 'utf8')];
        assert.deepEqual(Object.keys(files).filter(file => file.startsWith('assets/shared/')).sort(), images.map(image).sort());
    };
    const first = path.join(f.root, 'dist/releases/first/oss');
    const next = path.join(f.root, 'dist/oss');
    const all = ['intel', 'layers', 'main', 'user-hub'];
    await build(first, all);
    await f.write(intel, 'new');
    f.env.CODEX_TOOL_CALL_ID = 'another-call';
    await build(next, ['intel']);
    await fs.access(path.join(first, image('old')));
    await f.write(path.join(f.root, 'src/pages/sideBar/Button.tsx'));
    await build(next, ['layers', 'main']);
    await f.write(path.join(f.root, 'apps/user-hub/src/App.tsx'));
    await build(next, ['user-hub'], 'deploy');
    assert.equal(f.states.get('cn-prod').status, 'ready');
    await build(next, []);
    await f.write(path.join(f.root, 'apps/intel/src/locale/data/ui/zh-CN.json'), '{}');
    await build(next, all);
    await f.write(path.join(next, 'me/index.html'), 'damaged');
    await build(next, all);
});

test('failed local rebuild preserves the verified site and corrupt receipts rebuild normally', async (t) => {
    let fail = false;
    const f = await fixture(t, ({ args, cwd }) =>
        fail && path.basename(args[0] || '') === 'vite.js' && path.basename(cwd) === 'layers');
    await f.write(path.join(f.root, 'node_modules/example/package.json'), '{}');
    const dist = path.join(f.root, 'dist/r2');
    const build = () => runTask(['build'], f);
    const html = () => fs.readFile(path.join(dist, 'index.html'), 'utf8');
    await build();
    const first = await html();
    await build();
    assert.equal(await html(), first);
    const receipts = path.join(f.root, '.cache/local-builds');
    const [filename] = await fs.readdir(receipts);
    await f.write(path.join(receipts, filename), '{broken');
    await build();
    const second = await html();
    assert.notEqual(second, first);
    fail = true;
    await f.write(path.join(f.root, 'public/favicon.svg'), '<svg/>');
    await assert.rejects(build(), /build failed/);
    assert.equal(await html(), second);
    await verifyArtifact(dist, { channel: 'prod' }, 'org');
    fail = false;
    await build();
    assert.notEqual(await html(), second);
});

test('overlapping local builds install complete sites in a shared output', async (t) => {
    const f = await fixture(t);
    await f.write(path.join(f.root, 'node_modules/example/package.json'), '{}');
    const dist = path.join(f.root, 'dist/r2');
    await Promise.all(['prod', 'beta'].map((channel) => runTask(['build', '--channel', channel], f)));
    const info = JSON.parse(await fs.readFile(path.join(dist, '.atlos-build.json'), 'utf8'));
    await verifyArtifact(dist, { channel: info.channel }, 'org');
    for (const app of ['', 'intel', 'layer', 'me']) {
        const html = await fs.readFile(path.join(dist, app, 'index.html'), 'utf8');
        for (const [, file] of html.matchAll(/assets\/(app-\d+\.(?:js|css))/g))
            await fs.access(path.join(dist, app, 'assets', file));
    }
});

test('data prepare reuses complete search and relink outputs, checks edited inputs and repairs missing shards', async (t) => {
    const f = await fixture(t);
    const search = 'public/search/docs/v2/en-US.json';
    const write = (file, content) => f.write(path.join(f.root, file), content);
    await write('src/data/marker/data/WL_1.json', '[]');
    await write('src/data/marker/type.json', '{}');
    await write('src/data/map/region.json', '{}');
    await write('src/locale/data/game/en-US.json', '{}');
    const inputs = {
        ...f,
        async execute(command, args, options) {
            await f.execute(command, args, options);
            if (args.includes('./scripts/build-search-index.mjs')) {
                await write('public/search/docs/index.json', '{}');
                await write(search, '{}');
            }
            if (args.includes('./scripts/build-relink-preview.mjs')) {
                await write('oem-relink/src/seo-preview-shards.generated.ts', 'export {};');
                await write('oem-relink/src/region-catalog.generated.ts', 'export {};');
            }
        },
    };
    const prepare = () => runTask(['data', 'prepare'], inputs);
    await prepare();
    await prepare();
    assert.equal(countScript(f.calls, 'build-search-index.mjs'), 1);
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 1);

    await fs.unlink(path.join(f.root, search));
    await prepare();
    assert.equal(countScript(f.calls, 'build-search-index.mjs'), 2);
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 1);

    await write('src/locale/data/game/en-US.json', '{"markerType":{}}');
    await prepare();
    assert.equal(countScript(f.calls, 'build-search-index.mjs'), 3);
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 2);

    const execute = inputs.execute;
    inputs.execute = async (command, args, options) => {
        await execute(command, args, options);
        if (args.includes('./scripts/generate-tile-coverage.mjs')) {
            await new Promise(resolve => setImmediate(resolve));
            await write('src/data/map/satelliteCoverage.json', '{"regions":{"Weekraid_1":{}}}');
        }
    };
    await prepare();
    assert.equal(countScript(f.calls, 'build-relink-preview.mjs'), 3);
    assert.equal(countScript(f.calls, 'build-search-index.mjs'), 3);
});

test('dry-run performs no commands, writes, packaging, or network publication', async (t) => {
    const f = await fixture(t);
    await runTask(['deploy', '--dry-run'], {
        ...f,
        execute: () => {
            throw new Error('dry-run executed a command');
        },
    });
    await runTask(['deploy', '--app', 'intel', '--dry-run'], {
        ...f,
        execute: () => {
            throw new Error('dry-run executed a command');
        },
    });
    assert.deepEqual(await fs.readdir(f.root), ['config']);
});

test('only versioned release paths qualify, with independent retirement and modification clocks', () => {
    const shard = 'assets/fonts/shards/v1/HK-db-base-0123456789abcdef0123.woff2';
    const mesh = 'layer/regions/world-012345abcdef.bin';
    const app = 'intel/assets/intel-SJi3ZfOG.js';
    for (const file of [shard, mesh, app, 'assets/index-Ab1234_--0123456789ab.js',
        'me/assets/fonts/Harmony/HMSans-DuIZy5U_.woff2',
        'layer/dial/0123456789abcdef/assets/textures/a.webp'])
        assert.ok(isManagedAsset(file), file);
    for (const file of ['assets/images/icon-SJi3ZfOG.webp', 'layer/regions/index.json',
        'layer/regions/world.json', 'layer/dial/0123456789abcdef/index.html',
        'layer/dial/assets/scene.json', 'me/index.html', 'assets/shared/0123456789abcdef0123.woff2',
        'assets/main.js', 'assets/icon-fallback.png', 'assets/fonts/shards/v1/base.woff2', 'files/index-Ab1234_-.js'])
        assert.ok(!isManagedAsset(file), file);
    const now = Date.now();
    const objects = [shard, mesh, app].map(file => ({ file, modified: 1 }));
    assert.deepEqual(cleanupCandidates({ active: [], retired: { [shard]: now } }, objects, now, [mesh]), [app]);
    assert.deepEqual(cleanupCandidates({ active: [app], retired: { [shard]: 1 } },
        [{ file: shard, modified: now }, { file: mesh, modified: NaN }, objects[2]], now, []), []);
});

const listReleaseObjects = (url, response) => {
    if (!url.searchParams.has('list-type')) return false;
    const prefix = url.searchParams.get('prefix');
    const first = prefix === 'prod/assets/' && !url.searchParams.has('continuation-token');
    const file = first ? 'main-0123abCDEF45.js' : 'orphan-SJi3ZfOG.js';
    response.writeHead(200, { 'Content-Type': 'application/xml' });
    response.end(`<ListBucketResult><IsTruncated>${first}</IsTruncated>
        ${first ? '<NextContinuationToken>second</NextContinuationToken>' : ''}
        ${prefix === 'prod/assets/' ? `<Contents><Key>${prefix}${file}</Key><LastModified>2024-01-01T00:00:00.000Z</LastModified><Size>1</Size></Contents>` : ''}
        </ListBucketResult>`);
    return true;
};

const assertRetiredCleanup = async (store, deletes) => {
    const old = Date.now() - 15 * 24 * 60 * 60 * 1000;
    const expired = 'assets/main-0123abCDEF45.js';
    const active = 'assets/rollback-0123abCDEF45.js';
    const shared = 'assets/shared/0123456789abcdef0123.woff2';
    const state = { status: 'ready', id: 'current', assets: {
        active: [active], retired: { [expired]: old, [active]: old, [shared]: old },
    } };
    await store.write(state);
    await store.deleteAssets('previous');
    await assert.rejects(store.deleteAssets('current'), /Incomplete active/);
    assert.deepEqual(deletes, []);
    state.assets.active.push('assets/fonts/shards/v1/CN-b-base-0123456789abcdef0123.woff2',
        'intel/assets/index-SJi3ZfOG.js', 'me/assets/index-SJi3ZfOG.js', 'layer/assets/index-SJi3ZfOG.js',
        'layer/regions/world-012345abcdef.bin', 'layer/regions/0123456789abcdef/index.json',
        'layer/dial/0123456789abcdef/assets/index.json');
    await store.write(state);
    await store.deleteAssets('current');
    assert.deepEqual(deletes, [`prod/${expired}`, 'prod/assets/orphan-SJi3ZfOG.js']);
    assert.deepEqual((await store.read()).assets.retired, { [active]: old, [shared]: old });
};

test('OSS release state can be updated without lock or bucket-versioning requests', async (t) => {
    const f = await fixture(t);
    const objects = new Map();
    const deletes = [];
    const server = createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost');
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        if (request.method === 'POST' && url.searchParams.has('delete')) {
            const keys = [...Buffer.concat(chunks).toString().matchAll(/<Key>([^<]+)<\/Key>/g)];
            deletes.push(...keys.map(([, key]) => key));
            response.writeHead(200, { 'Content-Type': 'application/xml' });
            response.end(`<DeleteResult>${keys.map(([entry]) => `<Deleted>${entry}</Deleted>`).join('')}</DeleteResult>`);
            return;
        }
        if (listReleaseObjects(url, response)) return;
        assert.equal(url.search, '');
        assert.ok(url.pathname.endsWith('/state.json'));
        if (request.method === 'PUT') {
            assert.equal(request.headers['x-oss-forbid-overwrite'], undefined);
            objects.set(url.pathname, Buffer.concat(chunks).toString());
            response.writeHead(200, { ETag: '"test-etag"' });
        } else if (request.method === 'GET') {
            if (!objects.has(url.pathname)) {
                response.writeHead(404, { 'Content-Type': 'application/xml' });
                response.end(
                    '<Error><Code>NoSuchKey</Code><Message>Missing object</Message></Error>',
                );
                return;
            }
            response.end(objects.get(url.pathname));
            return;
        } else if (request.method === 'DELETE') {
            objects.delete(url.pathname);
            response.writeHead(204);
        }
        response.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(
        () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(resolve);
            }),
    );
    await f.write(
        path.join(f.root, 'config/config.json'),
        JSON.stringify({
            web: {
                build: {
                    oss: {
                        endpoint: `http://127.0.0.1:${server.address().port}`,
                        cname: true,
                        region: 'oss-cn-hangzhou',
                        bucket: 'test-bucket',
                        prefix: '/prod',
                        accessKeyId: 'test-key',
                        accessKeySecret: 'test-secret',
                    },
                },
            },
        }),
    );
    const first = await createReleaseStore(f, { channel: 'prod' }, 'cn');
    const second = await createReleaseStore(f, { channel: 'prod' }, 'cn');
    assert.equal(await first.read(), null);
    await first.write({ status: 'ready', id: 'cn-release' });
    assert.deepEqual(await second.read(), {
        status: 'ready',
        id: 'cn-release',
    });
    await second.write({ status: 'publishing', id: 'cn-retry' });
    assert.deepEqual(await first.read(), {
        status: 'publishing',
        id: 'cn-retry',
    });
    await assertRetiredCleanup(first, deletes);
});

test('refuses source outputs, symlink escapes and unowned external packaging directories', async (t) => {
    const f = await fixture(t);
    await assert.rejects(verifyOutput(f.root, f.root), /Unsafe/);
    await assert.rejects(
        verifyOutput(f.root, path.join(f.root, 'src')),
        /Unsafe/,
    );
    await assert.rejects(
        verifyOutput(f.root, path.join(f.root, 'src'), 'pages'),
        /Unsafe/,
    );
    await fs.mkdir(path.join(f.root, 'src'));
    await fs.mkdir(path.join(f.root, 'dist'));
    await fs.symlink(
        path.join(f.root, 'src'),
        path.join(f.root, 'dist/escape'),
    );
    await assert.rejects(
        verifyOutput(f.root, path.join(f.root, 'dist/escape')),
        /Unsafe/,
    );
    await assert.rejects(
        runTask(
            [
                'build',
                '--app',
                'intel',
                '--dist-dir',
                'dist/escape',
                '--skip-subset',
            ],
            f,
        ),
        /Unsafe/,
    );
    assert.equal(f.calls.length, 0);
    await verifyOutput(f.root, path.join(f.root, 'dist/oss'));
});

test('refuses changed resource destinations and beta overrides pointing at prod', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--target', 'cn', '--skip-subset'], f);
    await assert.rejects(
        runTask(['publish', '--target', 'cn', '--only', 'oss'], {
            ...f,
            env: { DEPLOY_PREFIX: '/other' },
        }),
        /resource destination/,
    );
    await assert.rejects(
        runTask(
            ['build', '--target', 'org', '--channel', 'beta', '--skip-subset'],
            { ...f, env: { DEPLOY_PREFIX: '/prod' } },
        ),
        AggregateError,
    );
    await assert.rejects(
        runTask(
            ['build', '--target', 'org', '--channel', 'beta', '--skip-subset'],
            {
                ...f,
                env: {
                    DEPLOY_PROD_PREFIX: '/live',
                    DEPLOY_BETA_PREFIX: '/live',
                },
            },
        ),
        AggregateError,
    );
});

test('default packaging builds the ORG artifact and never publishes', async (t) => {
    const f = await fixture(t);
    await runTask(['package', '--skip-subset'], f);
    await verifyArtifact(
        path.join(f.root, 'dist/r2'),
        { channel: 'prod' },
        'org',
    );
    const archive = f.calls.find(({ args }) =>
        args.includes('./scripts/package-dist.mjs'),
    );
    assert.equal(archive.args[archive.args.indexOf('--target') + 1], 'org');
    assert.equal(archive.env.BUILD_TARGET, 'r2');
    assert.equal(f.calls.some(isRemote), false);
});

test('rebuilds owned external app outputs while rejecting symlinks into unrelated directories', async (t) => {
    const f = await fixture(t);
    const external = await fs.mkdtemp(
        path.join(os.tmpdir(), 'atlos-artifact-'),
    );
    t.after(() => fs.rm(external, { recursive: true, force: true }));
    const dir = path.join(external, 'site');
    const args = ['build', '--dist-dir', dir, '--skip-subset'];
    await runTask(args, f);
    await runTask(args, f);
    await verifyArtifact(dir, { channel: 'prod' }, 'org');
    const unrelated = path.join(external, 'unrelated');
    await f.write(path.join(unrelated, 'keep.txt'));
    await fs.rm(path.join(dir, 'me'), { recursive: true });
    await fs.symlink(unrelated, path.join(dir, 'me'));
    const count = f.calls.length;
    await assert.rejects(runTask(args, f), /unrelated directory/);
    assert.equal(f.calls.length, count);
    assert.equal(
        await fs.readFile(path.join(unrelated, 'keep.txt'), 'utf8'),
        'fixture',
    );
});

test('standalone builds leave the complete-site artifact and receipt intact', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--skip-subset'], f);
    const before = await hashFiles(path.join(f.root, 'dist/r2'));
    for (const app of ['intel', 'user-hub']) {
        await runTask(['build', '--app', app, '--skip-subset'], f);
        assert.deepEqual(await hashFiles(path.join(f.root, 'dist/r2')), before);
        const name = app === 'user-hub' ? 'me' : app;
        const info = JSON.parse(
            await fs.readFile(
                path.join(
                    f.root,
                    'dist/apps/org-prod',
                    name,
                    '.atlos-app.json',
                ),
            ),
        );
        assert.equal(info.app, app);
    }
    await verifyArtifact(
        path.join(f.root, 'dist/r2'),
        { channel: 'prod' },
        'org',
    );
});

test('app releases on both hosts preserve other apps and retain previous hashed chunks', async (t) => {
    for (const target of ['org', 'cn']) {
        const f = await fixture(t);
        await runTask(
            ['deploy', '--target', target, '--skip-subset', '--skip-og'],
            f,
        );
        const published = path.join(
            f.root,
            `.release-work/${target}-prod/published`,
        );
        const original = path.join(f.root, 'dist', target === 'org' ? 'r2' : 'oss');
        let previous = await hashFiles(original);
        assert.deepEqual(await fs.readdir(published), ['.atlos-snapshot.json']);
        const key = `${target}-prod`;
        const retained = 'layer/assets/previous-SJi3ZfOG.js';
        f.states.get(key).assets.active.push(retained);
        f.states.get(key).assets.retired['assets/old-SJi3ZfOG.js'] = 1;
        for (const app of ['intel', 'user-hub']) {
            f.calls.length = 0;
            await runTask(
                ['deploy', '--target', target, '--app', app, '--skip-subset'],
                f,
            );
            const next = await hashFiles(published);
            assert.ok(f.states.get(key).assets.active.includes(retained));
            assert.deepEqual(f.deletedAssets, []);
            const prefix = app === 'user-hub' ? 'me/' : `${app}/`;
            for (const [file, hash] of Object.entries(previous)) {
                if (!file.startsWith(prefix) && file !== '.atlos-build.json')
                    assert.equal(next[file], hash, file);
                if (file.startsWith(`${prefix}assets/`))
                    assert.equal(next[file], hash, file);
            }
            assert.notEqual(
                next[`${prefix}index.html`],
                previous[`${prefix}index.html`],
            );
            assert.equal(
                f.calls.filter(({ args }) => args.includes('vite')).length,
                1,
            );
            assert.ok(
                f.calls
                    .filter(({ args }) => args.includes('vite'))
                    .every(({ args }) => args.includes(`@atlos/${app}`)),
            );
            assert.equal(
                f.calls.some(({ env }) => env.SEO_IMAGE_ONLY === '1'),
                false,
            );
            const transport = f.calls.find(({ args }) =>
                args.includes(
                    target === 'org'
                        ? './scripts/publish-R2.js'
                        : './scripts/deploy-cn-server.sh',
                ),
            );
            assert.equal(transport.env.PUBLISH_APP_PATH, prefix.slice(0, -1));
            const info = JSON.parse(
                await fs.readFile(path.join(published, '.atlos-build.json')),
            );
            assert.ok(info.appVersions[app].source);
            assert.equal(f.states.get(`${target}-prod`).status, 'ready');
            previous = next;
        }
    }
});

test('standalone releases verify and upload only the selected shared content before switching the site', async (t) => {
    const bytes = Buffer.from('new app font');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const key = `assets/shared/${hash.slice(0, 20)}.woff2`;
    for (const target of ['org', 'cn']) {
        const f = await fixture(t);
        await runTask(['deploy', '--target', target, '--skip-subset', '--skip-og'], f);
        const execute = f.execute;
        f.execute = async (command, args, options) => {
            await execute(command, args, options);
            if (!args.includes('vite')) return;
            const dir = args[args.indexOf('--outDir') + 1];
            await f.write(path.join(dir, key), bytes);
            await fs.appendFile(path.join(dir, 'index.html'),
                `<link rel="preload" href="https://test.invalid/prod/${key}" as="font" crossorigin>`);
        };
        await runTask(['build', '--target', target, '--app', 'intel', '--skip-subset'], f);
        const dir = path.join(f.root, 'dist/apps', target + '-prod');
        const app = JSON.parse(await fs.readFile(path.join(dir, 'intel/.atlos-app.json')));
        assert.deepEqual(app.sharedAssets, { [key]: hash });
        await fs.writeFile(path.join(dir, key), 'modified');
        const before = f.calls.length;
        const publish = ['publish', '--target', target, '--app', 'intel'];
        await assert.rejects(runTask(publish, f), /Modified shared asset/);
        assert.equal(f.calls.length, before);
        await fs.writeFile(path.join(dir, key), bytes);
        await f.write(path.join(dir, 'assets/shared/00000000000000000000.png'), 'unrelated build');
        await runTask(publish, f);
        const transport = f.calls.slice(before).find(({ env }) => env.PUBLISH_APP_PATH === 'intel');
        assert.deepEqual(JSON.parse(transport.env.PUBLISH_SHARED_ASSETS), [key]);
        const live = f.live.get(target === 'org' ? 'r2-prod' : 'oss-prod');
        assert.deepEqual(live.get(key), bytes);
        assert.equal(live.has('assets/shared/00000000000000000000.png'), false);

        // Recovering just the entrypoints may follow a separate resource upload.
        const entrypoints = ['publish', '--target', target, '--only', target === 'org' ? 'pages' : 'server',
            '--dist-dir', transport.env.DIST_DIR];
        live.delete(key);
        const beforeRecovery = f.calls.length;
        await assert.rejects(runTask(entrypoints, f), /Publish resources first/);
        live.set(key, Buffer.from('wrong bytes'));
        await assert.rejects(runTask(entrypoints, f), /Publish resources first/);
        assert.equal(f.calls.length, beforeRecovery);
        live.set(key, bytes);
        await runTask(entrypoints, f);
    }
});

test('an app artifact with a new shared font shard requires a full publish', async (t) => {
    const f = await fixture(t);
    await runTask(['deploy', '--skip-og'], f);
    const execute = f.execute;
    f.execute = async (command, args, options) => {
        await execute(command, args, options);
        if (!args.includes('vite')) return;
        const output = args[args.indexOf('--outDir') + 1];
        const bytes = 'new font glyph coverage';
        const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
        const file = `HK-db-base-${hash}.woff2`;
        const directory = path.join(output, 'assets/fonts/shards/v1');
        await f.write(path.join(directory, file), bytes);
        // The app build hoists WOFF2s to the shared root and keeps the regional
        // manifest as the app-local dependency contract.
        const manifest = JSON.stringify({ region: 'HK', faces: { db: { base: { file } } } });
        const manifestHash = createHash('sha256').update(manifest).digest('hex').slice(0, 20);
        await f.write(path.join(directory, `HK-${manifestHash}.json`), manifest);
    };
    await runTask(['build', '--app', 'intel'], f);
    const before = f.calls.length;
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /Shared font changed: .*Complete a full publish first/,
    );
    assert.equal(f.calls.length, before);
});

test('app publish refuses missing, stale, tampered and wrong-channel baselines without uploads', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--app', 'intel', '--skip-subset'], f);
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /full release baseline/,
    );
    assert.equal(f.calls.some(isRemote), false);
    await runTask(['deploy', '--skip-subset', '--skip-og'], f);
    const state = f.states.get('org-prod');
    const previousCalls = f.calls.length;
    f.states.set('org-prod', { ...state, id: 'another-host-release' });
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /stale or modified/,
    );
    f.states.set('org-prod', state);
    const appIndex = path.join(f.root, 'dist/apps/org-prod/intel/index.html');
    const index = await fs.readFile(appIndex);
    await fs.writeFile(appIndex, 'tampered');
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /App artifact is modified/,
    );
    await fs.writeFile(appIndex, index);
    await f.write(
        path.join(f.root, 'dist/r2/index.html'),
        'tampered baseline',
    );
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /stale or modified/,
    );
    await assert.rejects(
        runTask(['publish', '--app', 'intel', '--channel', 'beta'], f),
        /full release baseline/,
    );
    assert.equal(f.calls.length, previousCalls);
    assert.equal(f.states.get('org-prod').id, state.id);
});

test('out-of-band live entrypoint changes and shared-resource changes block app publication', async (t) => {
    const f = await fixture(t);
    await runTask(['deploy', '--skip-subset', '--skip-og'], f);
    await runTask(['build', '--app', 'user-hub', '--skip-subset'], f);
    const before = f.calls.length;
    const live = f.live.get('r2-prod');
    const main = live.get('index.html');
    live.set('index.html', Buffer.from('a different release'));
    await assert.rejects(
        runTask(['publish', '--app', 'user-hub'], f),
        /Live entrypoint differs/,
    );
    live.set('index.html', main);
    await f.write(
        path.join(f.root, 'src/assets/images/emoji/new.webp'),
        'new emoji',
    );
    await assert.rejects(
        runTask(['publish', '--app', 'user-hub'], f),
        /Shared resource changed/,
    );
    assert.equal(f.calls.length, before);
});

test('live Layers verification tolerates CDN indentation changes but detects changed inline scripts', async (t) => {
    const f = await fixture(t);
    const dir = path.join(f.root, 'dist/oss');
    const html = [
        '<html>',
        '  <head>',
        '    <script>const title = `>',
        '  <`;</script>',
        '',
        '    <title>Layers</title>',
        '    <link',
        '      rel="preload"',
        '      href="font.css" data-label="two  spaces">',
        '  </head>',
        '  <body>',
        '    <div id="root"></div>',
        '  </body>',
        '</html>',
    ].join('\n');
    await f.write(path.join(dir, 'layer/index.html'), html);
    let live = html.replace(/\n[ \t]*(?=<)/g, '\n').replace('\n\n', '\n');
    live = live.replace('\n<`;', '\n  <`;').replace(/<link\s+rel="preload"\s+href=/, '<link rel="preload" href=');
    const check = () => verifyLive(
        { fetch: async () => new Response(live, { headers: { 'Content-Type': 'text/html' } }) },
        dir,
        { apps: ['layers'] },
        'https://opendfieldmap.cn',
    );
    await check();
    live = live.replace('two  spaces', 'two spaces');
    await assert.rejects(check(), /Live entrypoint differs.*\/layer\//);
    live = live.replace('two spaces', 'two  spaces');
    live = live.replace('\n  <`;', '\n<`;');
    await assert.rejects(check(), /Live entrypoint differs.*\/layer\//);
});

test('CN Layers entry assets follow only their verified OSS redirect and still check the bytes', async (t) => {
    const f = await fixture(t);
    const dir = path.join(f.root, 'dist/oss');
    const html = '<script src="/layer/assets/main.js"></script>';
    await f.write(path.join(dir, 'layer/index.html'), html);
    await f.write(path.join(dir, 'layer/assets/main.js'), 'export const release = 1;');
    const assetsHost = 'https://cdn.example.test/release';
    let destination = assetsHost + '/layer/assets/main.js';
    let script = 'export const release = 1;';
    const check = () => verifyLive({
        fetch: async (url, init) => {
            if (url.pathname === '/layer/') return new Response(html, { headers: { 'Content-Type': 'text/html' } });
            if (url.hostname === 'opendfieldmap.cn') {
                assert.equal(init.redirect, 'manual');
                return Response.redirect(destination, 302);
            }
            assert.equal(init.redirect, 'error');
            return new Response(script, { headers: { 'Content-Type': 'application/javascript' } });
        },
    }, dir, { target: 'cn', apps: ['layers'], resources: { assetsHost } }, 'https://opendfieldmap.cn');
    await check();
    script = 'export const release = 2;';
    await assert.rejects(check(), /Live asset is missing or differs/);
    destination = assetsHost + '/layer/assets/other.js';
    await assert.rejects(check(), /Unexpected Layers CDN redirect/);
});

test('missing stylesheet and module dependencies are rejected before any remote mutation', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--skip-subset'], f);
    const directory = path.join(f.root, 'dist/r2');
    const index = await fs.readFile(path.join(directory, 'index.html'), 'utf8');
    const css = index.match(/assets\/([^"']+\.css)/)[1];
    await fs.rm(path.join(directory, 'assets', css));
    await assert.rejects(runTask(['publish'], f), /Missing referenced asset/);
    assert.equal(f.calls.some(isRemote), false);
    assert.equal(f.states.size, 0);
    await f.write(
        path.join(directory, 'assets', css),
        'body{background:url("data:image/svg+xml,<svg><path clip-path=\'url(%23clip)\'/></svg>")}',
    );
    await verifyReferences(
        directory,
        JSON.parse(
            await fs.readFile(path.join(directory, '.atlos-build.json')),
        ),
        'https://opendfieldmap.org',
    );
    const js = index.match(/assets\/([^"']+\.js)/)[1];
    await f.write(path.join(directory, 'assets', js), 'import "./missing.js";');
    await assert.rejects(runTask(['publish'], f), /Missing referenced asset/);
    assert.equal(f.states.size, 0);
});

test('failed or transport-only publications invalidate the app baseline until a full publish succeeds', async (t) => {
    let failPages = false;
    const f = await fixture(
        t,
        ({ args }) =>
            failPages && args.includes('pages') && args.includes('deploy'),
    );
    await runTask(['deploy', '--skip-subset', '--skip-og'], f);
    const baseline = f.states.get('org-prod').id;
    failPages = true;
    await assert.rejects(
        runTask(['deploy', '--app', 'intel', '--skip-subset'], f),
        AggregateError,
    );
    assert.equal(f.states.get('org-prod').status, 'publishing');
    const saved = JSON.parse(
        await fs.readFile(
            path.join(
                f.root,
                '.release-work/org-prod/published/.atlos-snapshot.json',
            ),
        ),
    );
    assert.equal(saved.id, baseline);
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /full release baseline/,
    );
    failPages = false;
    await runTask(['publish', '--skip-og'], f);
    assert.equal(f.states.get('org-prod').status, 'ready');
    await runTask(['publish', '--only', 'pages', '--skip-og'], f);
    assert.equal(f.states.get('org-prod').status, 'partial');
    await assert.rejects(
        runTask(['publish', '--app', 'intel'], f),
        /full release baseline/,
    );
});

test('full publication retires managed assets only after successful replacement on both sites', async (t) => {
    const day = 24 * 60 * 60 * 1000;
    const active = 'assets/main-Ab012345cDef.js';
    const partial = 'assets/partial-Ab012345cDef.css';
    const expired = 'assets/expired-Ab012345cDef.js';
    const untouched = 'assets/images/icon-Ab012345cDef.webp';
    for (const [target, storage, transport] of [['org', 'r2', 'pages'], ['cn', 'oss', 'oss']]) {
        let fail = false;
        const f = await fixture(t, ({ args }) => fail && (
            args.includes('deploy') || args.includes('./scripts/deploy-cn-server.sh')
        ));
        const dir = path.join(f.root, 'dist', storage);
        const key = `${target}-prod`;
        const publish = (...args) => runTask(['publish', '--target', target, ...args], f);
        await runTask(['build', '--target', target, '--skip-subset'], f);
        await f.write(path.join(dir, active));
        await publish();
        assert.deepEqual(f.states.get(key).assets, { active: [active], retired: {} });
        f.states.get(key).assets.retired = {
            [expired]: Date.now() - 15 * day,
            [untouched]: Date.now() - 15 * day,
        };

        await fs.rm(path.join(dir, active));
        await f.write(path.join(dir, partial));
        fail = true;
        await assert.rejects(publish(), /injected failure/);
        assert.deepEqual(f.states.get(key).assets.active, [active, partial]);
        assert.deepEqual(f.deletedAssets, []);
        fail = false;
        await publish('--only', transport);
        assert.deepEqual(f.states.get(key).assets.active, [active, partial]);
        assert.deepEqual(f.deletedAssets, []);

        await publish();
        const retired = f.states.get(key).assets.retired;
        assert.ok(Date.now() - retired[active] < day);
        assert.deepEqual(f.deletedAssets, [expired]);

        // A rollback reactivates files even when their previous retirement expired.
        retired[active] = Date.now() - 15 * day;
        await fs.rm(path.join(dir, partial));
        await f.write(path.join(dir, active));
        await publish();
        assert.deepEqual(f.states.get(key).assets.active, [active]);
        assert.equal(f.states.get(key).assets.retired[active], undefined);
        assert.ok(!f.deletedAssets.includes(active));
    }
});

test('legacy local locks cannot block builds, deployment or retry after failure', async (t) => {
    let failPages = true;
    const f = await fixture(
        t,
        ({ args }) =>
            failPages && args.includes('pages') && args.includes('deploy'),
    );
    const lock = path.join(f.root, '.cache/release.lock');
    // Include a live PID: legacy lock files have no authority anymore.
    const owner = JSON.stringify({ pid: process.pid, host: os.hostname() });
    await f.write(lock, owner);
    await runTask(['build', '--skip-subset'], f);
    await assert.rejects(
        runTask(['deploy', '--skip-subset', '--skip-og'], f),
        AggregateError,
    );
    failPages = false;
    await runTask(['publish', '--skip-og'], f);
    assert.equal(f.states.get('org-prod').status, 'ready');
    assert.equal(await fs.readFile(lock, 'utf8'), owner);
});

test('R2 release state ignores legacy remote locks and supports immediate retry', async (t) => {
    const f = await fixture(t);
    const objects = new Map([
        ['/test/prod/_release/org-prod/lock.json', 'legacy-owner'],
    ]);
    const deletes = [];
    const server = createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost');
        const key = url.pathname;
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        if (request.method === 'POST' && url.searchParams.has('delete')) {
            const keys = [...Buffer.concat(chunks).toString().matchAll(/<Key>([^<]+)<\/Key>/g)];
            deletes.push(...keys.map(([, key]) => key));
            response.writeHead(200, { 'Content-Type': 'application/xml' });
            response.end('<DeleteResult/>');
            return;
        }
        if (listReleaseObjects(url, response)) return;
        assert.ok(key.endsWith('/state.json'));
        assert.equal(request.headers['if-none-match'], undefined);
        if (request.method === 'PUT') {
            objects.set(key, Buffer.concat(chunks).toString());
            response.writeHead(200, { ETag: '"test-etag"' });
        } else if (request.method === 'GET') {
            if (!objects.has(key)) {
                response.writeHead(404, { 'Content-Type': 'application/xml' });
                response.end('<Error><Code>NoSuchKey</Code></Error>');
                return;
            }
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(objects.get(key));
            return;
        } else if (request.method === 'DELETE') {
            objects.delete(key);
            response.writeHead(204);
        }
        response.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(
        () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(resolve);
            }),
    );
    await f.write(
        path.join(f.root, 'config/config.r2.json'),
        JSON.stringify({
            web: {
                build: {
                    r2: {
                        endpoint: `http://127.0.0.1:${server.address().port}`,
                        region: 'auto',
                        bucket: 'test',
                        prefix: '/prod',
                        accessKeyId: 'test-key',
                        accessKeySecret: 'test-secret',
                    },
                },
            },
        }),
    );
    const options = { channel: 'prod' };
    const first = await createReleaseStore(f, options, 'org');
    const second = await createReleaseStore(f, options, 'org');
    assert.equal(await first.read(), null);
    await first.write({ status: 'publishing', id: 'release-id' });
    assert.deepEqual(await second.read(), {
        status: 'publishing',
        id: 'release-id',
    });
    await second.write({ status: 'ready', id: 'retry-id' });
    assert.deepEqual(await first.read(), { status: 'ready', id: 'retry-id' });
    assert.equal(
        objects.get('/test/prod/_release/org-prod/lock.json'),
        'legacy-owner',
    );
    await assertRetiredCleanup(second, deletes);
});

test('cancelled runners do not start another command or local stage', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    let called = false;
    const runner = createRunner({
        signal: controller.signal,
        log: () => {},
        execute: () => {
            called = true;
        },
    });
    await assert.rejects(runner.run('node'), (error) => error === reason);
    await assert.rejects(
        runner.local('next stage', () => {
            called = true;
        }),
        (error) => error === reason,
    );
    assert.equal(called, false);
});

const interruptCommands = async (t, name, stubborn = false) => {
    const f = await fixture(t);
    const command = path.join(f.root, 'command.mjs');
    const harness = path.join(f.root, 'harness.mjs');
    const count = stubborn ? 1 : 2;
    await f.write(
        command,
        `
        import fs from 'node:fs';
        import { spawn } from 'node:child_process';
        const worker = spawn(process.execPath, ['-e', ${JSON.stringify(`
            ${stubborn ? "process.on('SIGTERM', () => {});" : ''}
            setInterval(() => {}, 1000);
            process.send('ready');
        `)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        ${stubborn ? "process.on('SIGTERM', () => {});" : ''}
        worker.once('message', () => {
            fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, worker.pid]));
            console.log('READY');
        });
        setInterval(() => {}, 1000);
    `,
    );
    await f.write(
        harness,
        `
        import fs from 'node:fs';
        import { createRunner, runCli } from ${JSON.stringify(new URL('./task-runner.mjs', import.meta.url).href)};
        runCli(async (signal) => {
            const runner = createRunner({ signal, root: ${JSON.stringify(f.root)}, log: () => {} });
            await Promise.all(Array.from({ length: ${count} }, (_, i) => runner.run(process.execPath, [${JSON.stringify(command)}, ${JSON.stringify(f.root)} + '/pids-' + i + '.json'])));
            await runner.local('must not run', () => fs.writeFileSync(${JSON.stringify(path.join(f.root, 'after-cancel'))}, 'bad'));
        });
    `,
    );
    const cli = spawn(process.execPath, [harness], {
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(cli, 'close');
    let output = '';
    cli.stderr.on('data', (data) => {
        output += data;
    });
    const pids = [];
    t.after(() => {
        cli.kill('SIGKILL');
        for (const pid of pids) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch (error) {
                if (error.code !== 'ESRCH') throw error;
            }
        }
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`Command startup timed out: ${output}`)),
            5000,
        );
        let ready = '';
        const onData = (data) => {
            ready += data;
            if ((ready.match(/READY/g) || []).length === count) {
                clearTimeout(timer);
                cli.stdout.removeListener('data', onData);
                resolve();
            }
        };
        cli.stdout.on('data', onData);
        closed.then(() => {
            clearTimeout(timer);
            reject(new Error(`CLI exited before ready: ${output}`));
        });
    });
    for (let i = 0; i < count; i++)
        pids.push(
            ...JSON.parse(
                await fs.readFile(path.join(f.root, `pids-${i}.json`), 'utf8'),
            ),
        );
    cli.kill(name);
    const [code, exitSignal] = await closed;
    assert.equal(exitSignal, null);
    assert.equal(code, name === 'SIGINT' ? 130 : 143, output);
    assert.match(output, new RegExp(`Interrupted \\(${name}\\)`));
    await assert.rejects(fs.access(path.join(f.root, 'after-cancel')), {
        code: 'ENOENT',
    });
    for (const pid of pids) {
        for (let attempt = 0; attempt < 40; attempt++) {
            try {
                process.kill(pid, 0);
            } catch (error) {
                if (error.code === 'ESRCH') break;
                throw error;
            }
            await delay(50);
        }
        assert.throws(
            () => process.kill(pid, 0),
            { code: 'ESRCH' },
            `Process ${pid} survived cancellation`,
        );
    }
};

for (const signal of ['SIGINT', 'SIGTERM']) {
    test(
        `${signal} cancels parallel command trees without leaving workers or starting later stages`,
        { timeout: 15000, skip: process.platform === 'win32' },
        (t) => interruptCommands(t, signal),
    );
}

describe('CLI shutdown deadlines', { concurrency: true }, () => {
    test(
        'cancellation kills unresponsive command trees within the shutdown deadline',
        { timeout: 15000, skip: process.platform === 'win32' },
        (t) => interruptCommands(t, 'SIGTERM', true),
    );

    test(
        'an uncancellable network operation cannot hold the CLI after cancellation',
        { timeout: 15000, skip: process.platform === 'win32' },
        async (t) => {
            const f = await fixture(t);
            const harness = path.join(f.root, 'blocked-sdk.mjs');
            await f.write(
                harness,
                `
            import { runCli } from ${JSON.stringify(new URL('./task-runner.mjs', import.meta.url).href)};
            runCli(async () => {
                setInterval(() => {}, 1000);
                console.log('READY');
                await new Promise(() => {});
            });
        `,
            );
            const cli = spawn(process.execPath, [harness], {
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            const closed = once(cli, 'close');
            t.after(() => cli.kill('SIGKILL'));
            let output = '';
            cli.stderr.on('data', (data) => {
                output += data;
            });
            await once(cli.stdout, 'data');
            cli.kill('SIGTERM');
            const [code, signal] = await closed;
            assert.equal(signal, null);
            assert.equal(code, 143, output);
            assert.match(output, /Interrupted \(SIGTERM\)/);
        },
    );
});


test('frozen production preview preserves app routes, rejects missing assets and confines resource paths', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-preview-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [name, value] of Object.entries({ 'index.html': 'main', 'intel/index.html': 'intel', 'me/index.html': 'hub',
        'layer/index.html': 'layers', 'layer/regions/index.json': '{}', 'satellite/index.html': 'satellite',
        'assets/runtime.js': 'export const ready = true;', '.atlos-build.json': JSON.stringify({ sourceOnly: false,
            apps: ['main', 'intel', 'user-hub', 'layers'], resources: { assetsHost: 'https://cdn.example.test/version' } }) })) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), value);
    }
    const server = await createProductionServer({ dist: root });
    t.after(() => server.close());
    assert.equal(await (await fetch(server.origin + '/me/profile')).text(), 'hub');
    assert.equal(await (await fetch(server.origin + '/intel/')).text(), 'intel');
    const layerRedirect = await fetch(server.origin + '/layer?r=WL', { redirect: 'manual' });
    assert.equal(layerRedirect.headers.get('location'), '/layer/?r=WL');
    assert.equal(await (await fetch(server.origin + '/layer/')).text(), 'layers');
    const satellite = await fetch(server.origin + '/satellite?r=ES');
    assert.equal(satellite.url, server.origin + '/satellite/?r=ES');
    assert.equal(await satellite.text(), 'satellite');
    assert.deepEqual(await (await fetch(server.origin + '/layer/regions/index.json')).json(), {});
    assert.equal((await fetch(server.origin + '/minimap/')).status, 404);
    const asset = await fetch(server.origin + '/assets/runtime.js');
    assert.equal(asset.headers.get('content-type'), 'text/javascript');
    assert.match(asset.headers.get('cache-control'), /max-age/);
    assert.equal((await fetch(server.origin + '/assets/missing.js')).status, 404);
    assert.equal((await fetch(server.origin + '/unknown')).status, 404);
    const outside = path.join(root, '..', path.basename(root) + '-outside.txt');
    await fs.writeFile(outside, 'not public'); t.after(() => fs.rm(outside, { force: true }));
    await fs.symlink(outside, path.join(root, 'escape.txt'));
    assert.equal((await fetch(server.origin + '/escape.txt')).status, 404);
    assert.equal(server.resourceUrl(new URL('https://cdn.example.test/version/assets/runtime.js?q=1'), server.origin), server.origin + '/assets/runtime.js?q=1');
    assert.equal(server.resourceUrl(new URL('https://other.example.test/version/assets/runtime.js'), server.origin), null);
    assert.equal(server.resourceUrl(new URL('https://cdn.example.test/version-other/runtime.js'), server.origin), null);
    const receipt = JSON.parse(await fs.readFile(path.join(root, '.atlos-build.json'), 'utf8'));
    receipt.sourceOnly = true; await fs.writeFile(path.join(root, '.atlos-build.json'), JSON.stringify(receipt));
    await assert.rejects(readProductionArtifact(root), /complete local-asset/);
});


test('performance summaries retain real zero measurements and do not turn unsupported metrics into zero', () => {
    assert.equal(distribution([null, undefined, NaN]), null);
    const original = [50, 0, 20, 10, 40];
    assert.deepEqual(distribution(original), { n: 5, min: 0, p50: 20, p95: 50, max: 50 });
    assert.deepEqual(original, [50, 0, 20, 10, 40]);
});


test('performance acceptance rejects interrupted WebKit collection and invalid CPU counters', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-perf-acceptance-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const report = { errors: [], method: { rounds: 1, workloads: 1, webkitRounds: 1 },
        startup: Array.from({ length: 2 }, () => ({ app: 'main', profile: 'desktop', cpu: { ScriptDuration: 10 } })),
        memory: [{}], interactions: Array.from({ length: 6 }, () => ({ app: 'main' })) };
    const save = () => fs.writeFile(path.join(root, 'runtime.json'), JSON.stringify(report));
    await save();
    await assert.rejects(writeProductionReport(root), /Incomplete interaction\/WebKit/);
    report.interactions.push({ app: 'intel' }, { app: 'intel' });
    report.startup[1].cpu.ScriptDuration = -5;
    await save();
    await assert.rejects(writeProductionReport(root), /Invalid CPU counters/);
    await assert.rejects(fs.access(path.join(root, 'summary.json')), { code: 'ENOENT' });
});

test('standard and satellite indexes retain independent coverage and publishing roots', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-tile-index-'));
    try {
        for (const source of ['clips', 'satellite']) {
            await fs.mkdir(path.join(root, source, 'Dijiang', '3'), { recursive: true });
            await fs.writeFile(path.join(root, source, 'Dijiang', '3', `${source === 'clips' ? 1 : -1}_4.webp`), 'fixture');
        }
        await fs.writeFile(path.join(root, 'satellite/index.html'), '<html>satellite entry</html>');
        for (const source of ['clips', 'satellite']) {
            const index = await buildClipIndex({ distDir: root, source });
            assert.equal(index.tileFileCount, 1);
            assert.ok(index.expectedClipFiles.every((file) => file.startsWith(`${source}/`)));
            assert.equal(index.expectedClipFiles.includes('satellite/index.html'), source === 'satellite');
            assert.ok(!index.tileFiles.includes('index.html'));
            const coverage = JSON.parse(await fs.readFile(path.join(root, source, '_index/coverage/Dijiang.v1.json'), 'utf8'));
            const x = source === 'clips' ? 1 : -1;
            assert.deepEqual(coverage.zooms['3']['']['4'], [x, x]);
        }
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('tile indexes ignore build time and isolate regional coverage changes', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-tile-index-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
    const source = 'satellite';
    const indexDir = path.join(root, source, '_index');
    for (const region of ['Wuling', 'Valley_4']) {
        const dir = path.join(root, source, region, 'light', '0');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, '0_0.webp'), 'fixture');
    }
    const first = await buildClipIndex({ distDir: root, source });
    const before = await hashFiles(indexDir);
    t.mock.timers.tick(60000);
    const second = await buildClipIndex({ distDir: root, source });
    assert.notEqual(first.generatedAt, second.generatedAt);
    assert.deepEqual(await hashFiles(indexDir), before);

    await fs.writeFile(path.join(root, source, 'Wuling/light/0/1_0.webp'), 'fixture');
    await buildClipIndex({ distDir: root, source });
    const after = await hashFiles(indexDir);
    assert.equal(after['coverage/Valley_4.v1.json'], before['coverage/Valley_4.v1.json']);
    assert.notEqual(after['coverage/Wuling.v1.json'], before['coverage/Wuling.v1.json']);
    assert.notEqual(after['manifest.v1.json'], before['manifest.v1.json']);
});

test('World builds independently without composing or publishing the main site', async (t) => {
    const f = await fixture(t);
    await runTask(['build', '--app', 'world'], f);
    for (const command of ['deploy', 'publish'])
        assert.throws(() => parseTask([command, '--app', 'world']), /World builds and deploys independently/);
    assert.equal(countScript(f.calls, 'world.mjs'), 1);
    assert.equal(countScript(f.calls, 'fonts/catalog.mjs'), 0);
    assert.equal(f.calls.some(isRemote), false);
    assert.ok(!f.calls.some(({args}) => args.includes('@atlos/minimap')));
});
