// Local HTTP experiment, not a prediction of Cloudflare's eviction or fill policy.
// Use the actual World client, including the prepared noclip multipart reader.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { chromium } from 'playwright';
import { build } from 'vite';
import { partition, rangeParts } from './world-cdn.mjs';

const MiB = 2 ** 20;
const archive = 'shared/assets-0123456789abcdef.czar';
const data = Buffer.alloc(8 * MiB);
for (let i = 0; i < data.length; i++)
    data[i] = (i * 31) ^ (i >>> 8) ^ (i >>> 16);
const digest = hash('sha256', data);
const headers = {
    'Cache-Control': 'public, max-age=31536000, immutable, no-transform',
    'Content-Type': 'application/octet-stream',
};
const release = digest.slice(0, 16);
const part = 16 * 1024;
const first = [256];
const other = [MiB + 512];
const multiple = [...other, 3 * MiB + 128, 6 * MiB + 128];

function fixture(policy) {
    const mode = policy === 'parts' ? 'parts' : 'range';
    const lengths =
        mode === 'parts'
            ? partition(
                  data.length,
                  Array.from(
                      { length: data.length / part - 1 },
                      (_, i) => part * (i + 1),
                  ),
                  part,
              )
            : rangeParts(data.length, data.length);
    const objects = new Map();
    let at = 0;
    for (const n of lengths) {
        objects.set(
            '/objects/' + digest + '/' + at + '-' + n + '.bin',
            data.subarray(at, at + n),
        );
        at += n;
    }
    const table = brotliCompressSync(
        JSON.stringify({
            ['packages/' + archive]: { digest, lengths, size: data.length },
        }),
    );
    const layout = hash('sha256', table);
    const catalog = {
        release,
        packages: {
            scene: { path: 'packages/scene/', generation: 'a'.repeat(32) },
        },
        delivery: {
            version: 2,
            mode,
            layouts: { 'packages/scene/': layout },
            files: {},
        },
    };
    return {
        objects,
        catalog,
        table,
        tablePath: '/objects/' + layout + '.bin',
    };
}

async function listen(handle) {
    const server = createServer(handle);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        url: 'http://127.0.0.1:' + server.address().port,
        close: () => {
            server.close();
            server.closeAllConnections();
        },
    };
}

// The fixture emits ascending, bounded byte spans only. Half-open internally.
function spans(header, size) {
    if (!header) return [[0, size]];
    assert.match(header, /^bytes=\d+-\d+(,\d+-\d+)*$/);
    let prev = -1;
    return header
        .slice(6)
        .split(',')
        .map((pair) => {
            const [a, b] = pair.split('-').map(Number);
            assert(a > prev && b >= a && b < size);
            prev = b;
            return [a, b + 1];
        });
}
function send(res, range, size, pieces) {
    const cr = ([a, b]) => 'bytes ' + a + '-' + (b - 1) + '/' + size;
    let body = pieces[0];
    if (range.length > 1) {
        res.setHeader('Content-Type', 'multipart/byteranges; boundary=edge');
        body = Buffer.concat([
            ...range.flatMap((span, i) => [
                Buffer.from(
                    '--edge\r\nContent-Range: ' + cr(span) + '\r\n\r\n',
                ),
                pieces[i],
                Buffer.from('\r\n'),
            ]),
            Buffer.from('--edge--\r\n'),
        ]);
    } else if (range.length) res.setHeader('Content-Range', cr(range[0]));
    res.writeHead(range.length ? 206 : 200, { 'Content-Length': body.length });
    res.end(body);
    return body.length;
}

async function exercise(browser, script, policy) {
    const { objects, catalog, table, tablePath } = fixture(policy);
    const cache = new Map();
    const edgeKeys = new Set();
    const steps = [];
    let stats;
    const origin = await listen((req, res) => {
        if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            return res.end('<!doctype html><link rel="icon" href="data:,">');
        }
        const file = objects.get(req.url);
        assert.equal(req.method, 'GET');
        assert(file);
        const range = spans(req.headers.range, file.length);
        assert.equal(range.length, 1);
        const [[a, b]] = range;
        stats.originGets++;
        stats.originBytes += b - a;
        for (const [key, value] of Object.entries(headers))
            res.setHeader(key, value);
        res.setHeader('ETag', '"' + req.url + '"');
        send(res, req.headers.range ? range : [], file.length, [
            file.subarray(a, b),
        ]);
    });
    async function fill(path, a, b, size) {
        const init = {
            headers: { 'Accept-Encoding': 'identity' },
            redirect: 'error',
        };
        const partial = policy === 'aligned';
        if (partial) init.headers.Range = 'bytes=' + a + '-' + (b - 1);
        const response = await fetch(origin.url + path, init);
        assert.equal(response.status, partial ? 206 : 200);
        assert.equal(
            response.headers.get('content-range'),
            partial ? 'bytes ' + a + '-' + (b - 1) + '/' + size : null,
        );
        assert.equal(response.headers.get('content-encoding'), null);
        assert.equal(response.headers.get('transfer-encoding'), null);
        assert.equal(response.headers.get('content-length'), String(b - a));
        assert.equal(response.headers.get('etag'), '"' + path + '"');
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(bytes.length, b - a);
        return bytes;
    }
    const edge = await listen(async (req, res) => {
        assert.equal(req.headers.origin, origin.url);
        assert(!req.headers.cookie && !req.headers.authorization);
        res.setHeader('Access-Control-Allow-Origin', origin.url);
        res.setHeader('Timing-Allow-Origin', origin.url);
        res.setHeader(
            'Access-Control-Expose-Headers',
            'Content-Range,Content-Encoding,ETag,X-Model-Cache',
        );
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
            assert.equal(req.headers['access-control-request-method'], 'GET');
            assert.equal(
                req.headers['access-control-request-headers'],
                'range',
            );
            stats.options++;
            res.writeHead(stats.step === 'blocked' ? 403 : 204, {
                'Access-Control-Allow-Methods': 'GET,HEAD',
                'Access-Control-Allow-Headers': 'Range',
                'Access-Control-Max-Age': '600',
            });
            return res.end();
        }
        assert.equal(req.method, 'GET');
        const path = req.url;
        if (path === tablePath) {
            // Layout metadata is not archive traffic. Keep its cost separate.
            stats.layoutGets++;
            res.writeHead(200, {
                ...headers,
                'Content-Encoding': 'br',
                'Content-Length': table.length,
            });
            return res.end(table);
        }
        const file = objects.get(path);
        assert(file);
        stats.edgeGets++;
        const requested =
            stats.step === 'ignored' ? undefined : req.headers.range;
        const range = spans(requested, file.length);
        if (range.length > 1) {
            stats.multiGets++;
            if (stats.step === 'busy') {
                res.writeHead(429, { 'Cache-Control': 'no-store' });
                return res.end();
            }
        }
        assert.equal(!!req.headers.range, policy !== 'parts');
        edgeKeys.add(path);
        const width = policy === 'aligned' ? MiB : file.length;
        let hit = true;
        const pieces = await Promise.all(
            range.map(async ([a, b]) => {
                const start = Math.floor(a / width) * width;
                const blocks = [];
                for (let i = start; i < b; i += width) {
                    const key = path + ':' + i;
                    if (!cache.has(key)) {
                        cache.set(
                            key,
                            fill(
                                path,
                                i,
                                Math.min(i + width, file.length),
                                file.length,
                            ).then((bytes) => {
                                cache.set(key, bytes);
                                return bytes;
                            }),
                        );
                    }
                    // A coalesced miss is not a hot hit.
                    if (!Buffer.isBuffer(cache.get(key))) hit = false;
                    blocks.push(cache.get(key));
                }
                return Buffer.concat(await Promise.all(blocks)).subarray(
                    a - start,
                    b - start,
                );
            }),
        );
        if (hit) stats.hitGets++;
        for (const [key, value] of Object.entries(headers))
            res.setHeader(key, value);
        res.setHeader('ETag', '"' + path + '"');
        res.setHeader('X-Model-Cache', hit ? 'HIT' : 'MISS');
        stats.edgeBytes += send(
            res,
            requested ? range : [],
            file.length,
            pieces,
        );
    });

    async function run(step, offsets, copies = 1, previous) {
        stats = {
            step,
            layoutGets: 0,
            options: 0,
            edgeGets: 0,
            multiGets: 0,
            hitGets: 0,
            edgeBytes: 0,
            originGets: 0,
            originBytes: 0,
        };
        // Only the browser comparison reuses a context. Reload the JS module
        // so memory retained by the reader cannot masquerade as an HTTP hit.
        const page =
            previous ??
            (await browser.newPage({
                hasTouch: step === 'blocked' || step === 'touch',
                serviceWorkers: 'block',
            }));
        try {
            await page.goto(origin.url);
            await page.addScriptTag({ content: script });
            const url =
                edge.url +
                '/releases/' +
                release +
                '/index-' +
                hash('sha256', JSON.stringify(catalog)) +
                '.bin';
            const batches = Array.from({ length: copies }, (_, i) =>
                offsets.map((offset) => ({
                    offset: offset + (step === 'shared' ? 0 : i * part),
                    length: 1024,
                    fileSize: data.length,
                })),
            );
            const result = await page.evaluate(
                async ({ catalog, url, archive, batches, tablePath }) => {
                    const native = globalThis.fetch;
                    const home = new URL(url).origin;
                    let pending = 0,
                        peak = 0;
                    const observed = [];
                    globalThis.fetch = async (input, init) => {
                        const target = new URL(input);
                        if (
                            target.origin !== home ||
                            target.search ||
                            init.credentials !== 'omit' ||
                            init.redirect !== 'error'
                        )
                            throw new Error('Unpinned request');
                        if (target.pathname === tablePath)
                            return native(input, init);
                        peak = Math.max(peak, ++pending);
                        try {
                            const response = await native(input, init);
                            const range = new Headers(init.headers).get(
                                'range',
                            );
                            const h = response.headers;
                            observed.push({
                                status: response.status,
                                range,
                                cache: h.get('x-model-cache'),
                                etag: h.get('etag'),
                                control: h.get('cache-control'),
                                span: h.get('content-range'),
                            });
                            return response;
                        } finally {
                            pending--;
                        }
                    };
                    const delivery = globalThis.EdgeClient.createDelivery(
                        catalog,
                        url,
                        new AbortController().signal,
                    );
                    const source = delivery.source(catalog.packages.scene);
                    const reads = await Promise.all(
                        batches.map(async (ranges) => {
                            try {
                                return (
                                    await source.readRanges(archive, ranges)
                                ).map((r) => Array.from(r));
                            } catch (e) {
                                return e.message;
                            }
                        }),
                    );
                    return { observed, reads, peak };
                },
                { catalog, url, archive, batches, tablePath },
            );
            for (const [j, read] of result.reads.entries()) {
                if (step === 'busy') assert.match(read, /HTTP 429/);
                else if (step === 'ignored')
                    assert.match(read, /Invalid CDN single range: HTTP 200/);
                else {
                    assert(Array.isArray(read), String(read));
                    for (const [i, { offset, length }] of batches[j].entries())
                        assert.deepEqual(
                            Buffer.from(read[i]),
                            data.subarray(offset, offset + length),
                        );
                }
            }
            if (!previous) assert.equal(stats.layoutGets, 1);
            for (const row of result.observed) {
                if (row.status === 429) continue;
                if (step === 'ignored') {
                    assert(row.range && !row.range.includes(','));
                    assert.equal(row.status, 200);
                    continue;
                }
                assert.equal(row.status, row.range ? 206 : 200);
                assert(row.etag && row.cache);
                assert.equal(row.control, headers['Cache-Control']);
                if (row.range && !row.range.includes(','))
                    assert.equal(
                        row.span,
                        row.range.replace('=', ' ') + '/' + data.length,
                    );
            }
            stats.peakFetchesToHeaders = result.peak;
            stats.browserOnlyGets = result.observed.length - stats.edgeGets;
            stats.residentFills = cache.size;
            stats.residentKeys = edgeKeys.size;
            assert(stats.browserOnlyGets >= 0);
            const current = stats;
            steps.push(current);
            if (step === 'hot') await run('browser', offsets, 1, page);
            return current;
        } finally {
            if (!previous) await page.close();
        }
    }
    try {
        const cold = await run('cold', first);
        const repeat = await run('repeat', first);
        const next = await run('disjoint', other);
        const multi = await run('multi', multiple);
        const hot = await run('hot', multiple);
        const parts = policy === 'parts';
        assert.equal(cold.options + repeat.options + next.options, 0);
        assert.equal(cold.originGets, 1);
        assert.equal(
            cold.originBytes,
            parts ? part : policy === 'aligned' ? MiB : data.length,
        );
        assert.equal(next.originGets, policy === 'whole' ? 0 : 1);
        assert.equal(multi.originGets, policy === 'whole' ? 0 : 2);
        assert.equal(multi.options, parts ? 0 : 1);
        assert.equal(multi.multiGets, parts ? 0 : 1);
        assert.equal(multi.edgeGets, parts ? 3 : 1);
        for (const warm of [repeat, hot]) {
            assert.equal(warm.originGets, 0);
            assert.equal(warm.hitGets, warm.edgeGets);
        }
        if (policy === 'aligned') {
            for (const [device, limit] of [
                ['touch', 4],
                ['desktop', 8],
            ]) {
                const burst = await run(device, multiple, 16);
                assert.equal(burst.multiGets, 16);
                assert(burst.peakFetchesToHeaders <= limit);
            }
        }
        if (parts) {
            const shared = await run('shared', [2 * MiB], 12);
            assert.equal(shared.edgeGets, 1);
            assert.equal(shared.originGets, 1);
        } else {
            const blocked = await run(
                'blocked',
                Array.from({ length: 12 }, (_, i) => i * 32768),
            );
            assert.equal(blocked.options, 1);
            assert.equal(blocked.multiGets, 0);
            assert.equal(blocked.edgeGets, 12);
            assert(blocked.peakFetchesToHeaders <= 4);
            const busy = await run('busy', multiple);
            assert.equal(busy.edgeGets, 1);
            assert.equal(busy.originGets, 0);
        }
        if (policy === 'aligned') {
            // The client rejects 200 without consuming the body. The edge has
            // already paid for all remaining cold blocks to prepare that 200.
            const ignored = await run('ignored', [7 * MiB]);
            assert.equal(ignored.edgeGets, 1);
            assert.equal(ignored.originBytes, data.length - 4 * MiB);
        }
        return { policy, keys: objects.size, layoutBytes: table.length, steps };
    } finally {
        edge.close();
        origin.close();
    }
}

const [bundle] = await build({
    resolve: {
        alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) },
    },
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
        write: false,
        target: 'esnext',
        minify: false,
        lib: {
            entry: fileURLToPath(
                new URL(
                    '../apps/world/src/services/delivery.ts',
                    import.meta.url,
                ),
            ),
            name: 'EdgeClient',
            formats: ['iife'],
        },
    },
});
const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-gpu'],
});
try {
    const report = {
        scope: 'loopback only; server archive payloads offered, not client wire bytes or provider billing',
        browser: browser.version(),
        policies: [],
    };
    for (const policy of ['whole', 'aligned', 'parts'])
        report.policies.push(
            await exercise(browser, bundle.output[0].code, policy),
        );
    console.log(JSON.stringify(report, null, 2));
} finally {
    await browser.close();
}
