import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { assertWorldBuild } from './world-source.mjs';
import { joinCatalogs, selectScene } from './world-scene.mjs';
import { packIndex, unpackIndex } from '@atlos/world-format/edition';
import {
    buildDelivery,
    materialize,
    partition,
    rangeParts,
    repackDelivery,
    verifyDelivery,
    verifyEditions,
} from './world-cdn.mjs';

const MiB = 1024 ** 2;

test('an unmanaged catalog cannot authorize deployment even when both receipts are absent', async () => {
    const catalog = 'https://external.test/scenes/index.json';
    const { delivery } = await verifyEditions(catalog);
    const saved = { app: 'world', catalog, renderer: 'current', files: { 'index.html': 'a' } };
    const deploy = (receipt, verified) => assertWorldBuild(receipt, saved.renderer, saved.files, verified);
    assert.throws(() => deploy(saved, delivery), /CDN receipt/);
    const staged = { release: 'a', materialized: true };
    const built = { ...saved, delivery: staged };
    assert.throws(() => deploy(saved, staged), /CDN receipt/);
    assert.throws(() => deploy(built, delivery), /CDN receipt/);
    assert.throws(() => deploy(built, { ...staged, release: 'b' }), /CDN receipt/);
    deploy(built, { ...staged });
    assert.equal((await verifyEditions('http://localhost/scenes/index.json')).delivery, undefined);
});

test('bundled launch tables preserve large IDs, mixed scenes and delivery digests', () => {
    const catalog = {
        packages: { a: {}, b: {} },
        pointIndex: { 68000000003: 'shared', 0: 'shared', 1: 'shared', 4: 'other', 68000000001: 'shared' },
        pointScenes: { 68000000003: 'a', 0: 'a', 1: 'b', 4: 'a', 68000000001: 'a' },
        delivery: { layouts: { a: 'digest' } },
    };
    const encoded = JSON.stringify(packIndex(catalog));
    assert.deepEqual(unpackIndex(JSON.parse(encoded)), catalog);
    for (const [pointIndex, pointScenes] of [
        [{ 1: 'partition' }, undefined],
        [{ 1: 'partition' }, { 1: 'a', 2: 'a' }],
        [{ 1: 'partition' }, { 2: 'a' }],
        [{ '01': 'partition' }, { '01': 'a' }],
        [{ 1: 'partition' }, { 1: 'unknown' }],
    ]) assert.equal(packIndex({ ...catalog, pointIndex, pointScenes }), undefined);
});

test('shared releases bind each point to its original region, game build and scene', () => {
    const part = (id, name) => ({
        source: { buildGuid: 'game', contentHash: 'content' },
        framing: { profile: 'completed', version: 7, points: 1 },
        release: id,
        navigation: 'navigation.json',
        files: { [name]: 'points/' + name + '.json' },
        packages: { [name]: { path: 'packages/' + name + '/' } },
        pointIndex: { [id]: name },
        pointScenes: { [id]: name },
    });
    const a = part('3', 'ship');
    const b = part('68000000001', 'valley');
    const full = joinCatalogs([a, b], 'preview');
    assert.equal(full.framing.points, 2);
    assert.equal(full.release, 'preview');
    assert.equal(full.pointScenes[3], 'ship');
    assert.equal(full.pointIndex['68000000001'], 'valley');
    assert.deepEqual(a, part('3', 'ship'));
    const merge = (patch) => joinCatalogs([a, { ...b, ...patch }], 'other');
    assert.throws(() => merge({ source: { ...b.source, contentHash: 'older' } }), /different game/);
    assert.throws(() => merge({ pointScenes: { 68000000001: 'ship' } }), /Unbound/);
    assert.throws(() => merge({ files: { valley: a.files.ship } }), /Duplicate partition/);
    assert.throws(() => merge(part('4', 'ship')), /Overlapping packages/);
    assert.throws(() => merge(part('3', 'valley')), /Overlapping pointIndex/);
});

test('named editions isolate a region and validate its catalog, layout and metadata', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'world-region-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const mount = 'Dijiang/v1';
    const root = join(dir, 'public', mount);
    const catalog = mount + '/index.json';
    const url = 'https://cdn.test/_dev/endfield/atlos/world/' + catalog;
    const release = 'a'.repeat(16);
    const source = { buildGuid: 'test', contentHash: 'fixture' };
    const meta = brotliCompressSync('core');
    const nav = brotliCompressSync(
        JSON.stringify({ routes: [{ region: 'Dijiang' }] }),
    );
    const bytes = Buffer.from('abcdef');
    const digest = hash('sha256', bytes);
    const archive = { folder: 'assets/1', lengths: [2, 4] };
    const layout = brotliCompressSync(
        JSON.stringify({ payload: { ...archive, digest, size: bytes.length } }),
    );
    const body = brotliCompressSync(
        JSON.stringify({
            release,
            source,
            packages: { ship: { path: 'packages/ship/' } },
            files: { DJ_1: 'points/DJ_1.json' },
            pointIndex: { '3': 'DJ_1' },
            navigation: 'navigation.json',
            delivery: {
                version: 3,
                mount,
                mode: 'range',
                files: {
                    'navigation.json': hash('sha256', nav),
                    'packages/ship/core.czar': hash('sha256', meta),
                },
                layouts: { 'packages/ship/': hash('sha256', layout) },
            },
        }),
    );
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'navigation.json'), nav);
    await writeFile(join(root, 'layout.json'), layout);
    await writeFile(join(root, 'core.bin'), meta);
    await writeFile(join(root, 'index.json'), body);
    await writeFile(
        join(dir, 'receipt.json'),
        JSON.stringify({
            catalog,
            release,
            source,
            mount,
            mode: 'range',
            materialized: true,
            catalogSha256: hash('sha256', body),
        }),
    );
    await writeFile(join(dir, 'payload'), bytes);
    await materialize(dir, dir, {
        mount,
        archives: { [digest]: { file: 'payload', ...archive } },
    });
    assert.equal((await verifyDelivery(url, dir)).release, release);
    await assert.rejects(repackDelivery([dir, dir], dir + '-new', 'Dijiang/v2'), /Shared/);
    for (const next of [mount, 'Valley_4/v2'])
        await assert.rejects(repackDelivery(dir, dir + '-new', next), /fresh edition/);
    const nested = join(dir, 'nested', 'edition');
    await assert.rejects(repackDelivery(dir, nested, 'Dijiang/v2'), /outside the source/);
    await assert.rejects(readFile(join(dir, 'nested')), { code: 'ENOENT' });
    await assert.rejects(verifyEditions(url, dir, [dir]), /Duplicate subregion/);
    await assert.rejects(
        verifyDelivery(url.replace('/v1/', '/v2/'), dir),
        /disagree/,
    );
    await assert.rejects(
        verifyDelivery(url.replace('/v1/', '/v01/'), dir),
        /disagree/,
    );
    await writeFile(join(root, 'core.bin'), 'bad');
    await assert.rejects(verifyDelivery(url, dir), /metadata mismatch/);
    await assert.rejects(buildDelivery(dir, dir, { mount: '../v1' }), /region/);
    await writeFile(join(root, 'core.bin'), meta);
    // Both scenes share the same archive. Each address table and boot path
    // must still be checked, including identical content at different URLs.
    const multi = JSON.parse(brotliDecompressSync(body));
    multi.packages.room = { path: 'packages/room/' };
    for (const { path } of Object.values(multi.packages)) {
        multi.delivery.layouts[path] = hash('sha256', layout);
        multi.delivery.files[path + 'core.czar'] = hash('sha256', meta);
        await mkdir(join(root, path), { recursive: true });
        await writeFile(join(root, path, 'layout.json'), layout);
        await writeFile(join(root, path, 'core.bin'), meta);
    }
    const multiBody = brotliCompressSync(JSON.stringify(multi));
    const receipt = JSON.parse(await readFile(join(dir, 'receipt.json')));
    receipt.catalogSha256 = hash('sha256', multiBody);
    await writeFile(join(root, 'index.json'), multiBody);
    await writeFile(join(dir, 'receipt.json'), JSON.stringify(receipt));
    assert.equal((await verifyDelivery(url, dir)).release, release);
    const room = join(root, 'packages/room/layout.json');
    await writeFile(room, 'bad');
    await assert.rejects(verifyDelivery(url, dir), /layout/);
    await writeFile(room, layout);
    const part = join(root, 'assets/1/1.bin');
    assert.deepEqual(await readFile(part), bytes.subarray(2));
    await writeFile(part, 'oops');
    await assert.rejects(verifyDelivery(url, dir), /Invalid regional archive/);
    await assert.rejects(repackDelivery(dir, dir + '-new', 'Dijiang/v2'), /Invalid regional archive/);
    await rm(part);
    await assert.rejects(verifyDelivery(url, dir), { code: 'ENOENT' });
});
test('a single scene has its own release even for shared point partitions', async () => {
    const original = {
        release: '0123456789abcdef',
        packages: { ship: { generation: 's' }, city: { generation: 'c' } },
        files: { shared: 'points.json', inland: 'city.json' },
        pointScenes: { 1: 'ship', 2: 'city', 3: 'city' },
        pointIndex: { 1: 'shared', 2: 'shared', 3: 'inland' },
        framing: { version: 7, points: 3 },
        navigation: 'navigation.json',
    };
    const ship = { scene: 'ship', subregion: 'shared' };
    const city = { scene: 'city', subregion: 'shared' };
    const data = {
        'points.json': {
            release: original.release,
            points: [
                { ...ship, id: '1', view: [1, 2, 3] },
                { ...city, id: '2' },
            ],
        },
        'navigation.json': {
            release: original.release,
            generations: { ship: 's', city: 'c' },
            routes: [city, ship],
        },
    };
    const read = (name) => data[name];
    const slice = () => selectScene(original, 'ship', read);
    const { catalog, companions } = await slice();
    assert.notEqual(catalog.release, original.release);
    assert.equal((await slice()).catalog.release, catalog.release);
    assert.deepEqual(catalog.files, { shared: 'points.json' });
    assert.deepEqual(catalog.pointScenes, { 1: 'ship' });
    assert.deepEqual(catalog.pointIndex, { 1: 'shared' });
    assert.equal(catalog.framing.points, 1);
    assert.deepEqual(Object.keys(catalog.packages), ['ship']);
    assert.deepEqual(companions.get('navigation.json'), {
        release: catalog.release,
        routes: [ship],
        generations: { ship: 's' },
    });
    assert.deepEqual(companions.get('points.json'), {
        release: catalog.release,
        points: [data['points.json'].points[0]],
    });
    assert.equal(data['points.json'].points.length, 2);
    const inland = { ...city, subregion: 'inland' };
    data['city.json'] = {
        release: original.release,
        points: [{ ...inland, id: '3' }],
    };
    data['navigation.json'].routes.unshift(inland);
    const both = await selectScene(original, 'city,ship', read);
    assert.deepEqual(both.catalog.pointScenes, original.pointScenes);
    assert.deepEqual(both.catalog.files, original.files);
    assert.deepEqual(both.companions.get('points.json').points, data['points.json'].points);
    assert.deepEqual(both.companions.get('navigation.json').routes, [inland, city, ship]);
    assert.equal((await selectScene(original, 'ship,city', read)).catalog.release, both.catalog.release);
    await assert.rejects(selectScene(original, 'city,city', read), /indexed scene/);
    data['points.json'].points[0].view[0]++;
    assert.notEqual((await slice()).catalog.release, catalog.release);
    await assert.rejects(
        selectScene(original, 'missing', read),
        /indexed scene/,
    );
    data['navigation.json'].routes.pop();
    await assert.rejects(slice(), /navigation/);
    data['points.json'].points.shift();
    await assert.rejects(slice(), /partition/);
});

test('flattening cannot silently drop fallbacks across scenes or leave a virtual plan', async () => {
    for (const options of [{ scene: 'ship' }, { write: true }]) {
        await assert.rejects(
            buildDelivery('source', 'destination', {
                ...options,
                flattenLayers: true,
            }),
            /--scene and --materialize/,
        );
    }
});

test('the reduced material edition must be an explicit Valley web pack', async () => {
    for (const options of [{ scene: 'map01' }, { scene: 'base01_lv001', flattenLayers: true }]) {
        await assert.rejects(
            buildDelivery('source', 'destination', {
                ...options, write: true, compactMaterials: true,
            }),
            /--scene map01 and --flatten-layers/,
        );
    }
});

test('the default range layout cuts at 192 MiB and never emits an empty tail', () => {
    const limit = 192 * MiB;
    assert.deepEqual(rangeParts(limit - 1), [limit - 1]);
    assert.deepEqual(rangeParts(2 * limit), [limit, limit]);
    assert.deepEqual(rangeParts(1_410_029_826), [
        ...Array(7).fill(limit),
        743_682,
    ]);
});
test('member boundaries preserve coverage and bound every Free-tier part', () => {
    assert.deepEqual(
        partition(100, [7, 17, 20, 29, 32, 86], 16),
        [7, 13, 12, 54, 14],
    );
    assert.deepEqual(partition(11 * MiB, [10, 10 * MiB]), [
        10,
        4 * MiB,
        4 * MiB,
        2 * MiB - 10,
        MiB,
    ]);
    assert.deepEqual(rangeParts(513 * MiB, 256 * MiB), [
        256 * MiB,
        256 * MiB,
        MiB,
    ]);
    assert.throws(() => rangeParts(MiB, 257 * MiB));
    assert.throws(() => partition(42, [13, 12]));
    assert.throws(() => partition(42, [44]));
    assert.throws(() => partition(42, [], 0));
});

test('materializes immutable body slices, including a multi-buffer member, and detects source drift', async () => {
    const root = await mkdtemp(join(tmpdir(), 'world-delivery-'));
    try {
        const data = Buffer.alloc(5 * MiB + 100, 75);
        data[4 * MiB + 54] = 42;
        const digest = hash('sha256', data);
        const lengths = [20, 5 * MiB, 80];
        const plan = { archives: { [digest]: { file: 'payload', lengths } } };
        await writeFile(join(root, 'payload'), data);
        await materialize(root, join(root, 'a'), plan);
        let at = 0;
        for (const n of lengths) {
            const path = join(
                root,
                'a',
                'public',
                'objects',
                digest,
                at + '-' + n + '.bin',
            );
            assert.deepEqual(await readFile(path), data.subarray(at, at + n));
            at += n;
        }
        await assert.rejects(
            materialize(root, join(root, 'a'), plan),
            /EEXIST/,
        );
        await mkdir(join(root, 'b'));
        data[0]++;
        await writeFile(join(root, 'payload'), data);
        await assert.rejects(
            materialize(root, join(root, 'b'), plan),
            /Source changed/,
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

// This is deliberately a local HTTP model, NOT a measurement of Cloudflare.
// It shows why two identical 206 responses alone do not identify fill policy.
test('one immutable fixture: cold, same span, different block, multipart and whole GET', async () => {
    const data = Buffer.alloc(3 * MiB, 23);
    const key = hash('sha256', data) + '.bin';
    const counts = [];
    for (const mode of ['whole', 'aligned']) {
        const cache = new Map();
        let gets = 0,
            bytes = 0;
        const server = createServer((req, res) => {
            assert.equal(req.url, '/' + key);
            const range = req.headers.range;
            const spans = range
                ? range
                      .slice(6)
                      .split(',')
                      .map((part) => part.split('-').map(Number))
                : [[0, data.length - 1]];
            const before = gets;
            const width = mode === 'whole' ? data.length : MiB;
            for (const [start, end] of spans) {
                for (
                    let i = Math.floor(start / width);
                    i <= Math.floor(end / width);
                    i++
                ) {
                    if (!cache.has(i)) {
                        const block = data.subarray(i * width, (i + 1) * width);
                        cache.set(i, block);
                        gets++;
                        bytes += block.length;
                    }
                }
            }
            const read = ([start, end]) => {
                const first = Math.floor(start / width);
                const pieces = [];
                for (let i = first; i <= Math.floor(end / width); i++)
                    pieces.push(cache.get(i));
                return Buffer.concat(pieces).subarray(
                    start % width,
                    end + 1 - first * width,
                );
            };
            const cr = ([a, b]) => 'bytes ' + a + '-' + b + '/' + data.length;
            let body;
            if (spans.length === 1) {
                body = read(spans[0]);
                if (range) res.setHeader('Content-Range', cr(spans[0]));
            } else {
                res.setHeader(
                    'Content-Type',
                    'multipart/byteranges; boundary=part',
                );
                body = Buffer.concat([
                    ...spans.flatMap((span) => [
                        Buffer.from(
                            '--part\r\nContent-Range: ' + cr(span) + '\r\n\r\n',
                        ),
                        read(span),
                        Buffer.from('\r\n'),
                    ]),
                    Buffer.from('--part--\r\n'),
                ]);
            }
            res.writeHead(range ? 206 : 200, {
                'Content-Length': body.length,
                'X-Model-Cache': gets > before ? 'MISS' : 'HIT',
            });
            res.end(body);
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
            const url = 'http://127.0.0.1:' + server.address().port + '/' + key;
            const result = [];
            for (const range of [
                '0-9',
                '0-9',
                '1048576-1048585',
                '20-29,2097152-2097161',
                null,
                null,
            ]) {
                const response = await fetch(
                    url,
                    range ? { headers: { Range: 'bytes=' + range } } : {},
                );
                assert.equal(response.status, range ? 206 : 200);
                const body = Buffer.from(await response.arrayBuffer());
                if (range?.includes(',')) {
                    assert.match(
                        response.headers.get('content-type'),
                        /^multipart\/byteranges/,
                    );
                    assert.equal(
                        body.toString('latin1').split('Content-Range: ').length,
                        3,
                    );
                } else if (range) {
                    assert.deepEqual(body, data.subarray(0, 10));
                } else {
                    assert.deepEqual(body, data);
                }
                result.push([
                    response.headers.get('x-model-cache'),
                    gets,
                    bytes,
                ]);
            }
            counts.push(result);
        } finally {
            server.close();
            await once(server, 'close');
        }
    }
    assert.deepEqual(
        counts[0].map((r) => r[1]),
        [1, 1, 1, 1, 1, 1],
    );
    assert.deepEqual(
        counts[1].map((r) => r[1]),
        [1, 1, 2, 3, 3, 3],
    );
    assert.deepEqual(
        counts.map((rows) => rows[1]),
        [
            ['HIT', 1, data.length],
            ['HIT', 1, MiB],
        ],
    );
});

test('binds the entry URL, release and layout; a plan cannot enable a production build', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'world-receipt-'));
    try {
        const release = 'a'.repeat(16);
        const source = { buildGuid: 'test', contentHash: 'fixture' };
        const encoded = brotliCompressSync('{}');
        const layout = hash('sha256', encoded);
        const mode = 'parts';
        const body = brotliCompressSync(
            JSON.stringify({
                release,
                source,
                delivery: { version: 1, layout, mode },
            }),
        );
        const catalog =
            'releases/' + release + '/index-' + hash('sha256', body) + '.bin';
        const rx = { release, source, catalog, mode, materialized: false };
        const url = 'http://localhost:9901/' + catalog;
        const layoutPath = join(dir, 'public/objects', layout + '.bin');
        await mkdir(join(dir, 'public/objects'), { recursive: true });
        await mkdir(join(dir, 'public/releases', release), { recursive: true });
        await writeFile(join(dir, 'receipt.json'), JSON.stringify(rx));
        await writeFile(join(dir, 'public', catalog), body);
        await writeFile(layoutPath, encoded);
        assert.equal((await verifyDelivery(url, dir)).release, release);
        await assert.rejects(
            verifyDelivery(url.replace(release, 'b'.repeat(16)), dir),
            /disagree/,
        );
        await assert.rejects(verifyDelivery(url + '?clock=99', dir), /stable/);
        await assert.rejects(
            verifyDelivery('https://cdn.test/' + catalog, dir),
            /not a staged/,
        );
        await writeFile(layoutPath, 'tampered');
        await assert.rejects(verifyDelivery(url, dir), /mismatch/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('verifies every scene table in a v2 receipt, not just the default scene', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'world-scene-layout-'));
    try {
        const release = 'a'.repeat(16);
        const source = { buildGuid: 'test', contentHash: 'fixture' };
        const mode = 'parts';
        const packages = {
            a: { path: 'packages/a/' },
            b: { path: 'packages/b/' },
        };
        const layouts = {};
        await mkdir(join(dir, 'public/objects'), { recursive: true });
        for (const { path } of Object.values(packages)) {
            const body = brotliCompressSync(JSON.stringify({ scene: path }));
            const digest = hash('sha256', body);
            layouts[path] = digest;
            await writeFile(join(dir, 'public/objects', digest + '.bin'), body);
        }
        const body = brotliCompressSync(
            JSON.stringify({
                release,
                source,
                packages,
                delivery: { version: 2, mode, layouts },
            }),
        );
        const catalog =
            'releases/' + release + '/index-' + hash('sha256', body) + '.bin';
        const url = 'https://cdn.test/' + catalog;
        await mkdir(join(dir, 'public/releases', release), { recursive: true });
        await writeFile(join(dir, 'public', catalog), body);
        await writeFile(
            join(dir, 'receipt.json'),
            JSON.stringify({
                release,
                source,
                catalog,
                mode,
                materialized: true,
            }),
        );
        assert.deepEqual((await verifyDelivery(url, dir)).layouts, layouts);
        await writeFile(
            join(dir, 'public/objects', layouts['packages/b/'] + '.bin'),
            'wrong scene',
        );
        await assert.rejects(verifyDelivery(url, dir), /mismatch/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
