import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest } from '../functions/beta-api/[[path]].ts';

const beta = 'https://beta.opendfieldmap.org/beta-api';
const comments = '/uploads/v1/comments?markerIds=42%2C56&limit=20&replyLimit=10&scope=prod&publicOnly=1';
// Dijiang, Etchspace, Valley IV, Wuling and a manual marker share a queue.
const regionalIds = ['9800000001', '26800020291', '2100500004', '10100350000', '46300020003', 'manual:WL_16:chest-1'];
const images = '/uploads/v1/images?markerIds=42&limit=6&scope=prod&publicOnly=1';
const file = '/uploads/v1/public-file/poi/collection/ABC1234/photo-1.webp';
const stats = `/progress/v1/stats?markerIndexHash=${'a'.repeat(64)}`;
const send = (url, init) => onRequest({ request: new Request(url, init) });

test('beta public reads reconstruct anonymous GETs without forwarding Access, browser or response headers', async (t) => {
    const network = t.mock.method(globalThis, 'fetch', async (url) => new Response('public', {
        headers: {
            'Content-Type': url.endsWith('.webp') ? 'image/webp' : 'application/json; charset=utf-8',
            'Set-Cookie': 'upstream=1', 'Cache-Control': 'public, max-age=3600',
            'Access-Control-Allow-Origin': '*', Location: 'https://other.invalid/',
        },
    }));
    const regional = comments.replace('42%2C56', encodeURIComponent(regionalIds.join(',')));
    const fullBatch = images.replace('42', Array.from({ length: 100 }, (_, i) => String(2100500004 + i)).join('%2C'));
    for (const path of [comments, images, file, stats, regional, fullBatch]) {
        const response = await send(beta + path, { headers: {
            Cookie: 'example=browser', Authorization: 'test', 'Cf-Access-Jwt-Assertion': 'test',
            Origin: 'https://beta.opendfieldmap.org', Referer: 'https://beta.opendfieldmap.org/',
        } });
        assert.equal(response.status, 200);
        assert.equal(await response.text(), 'public');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        for (const header of ['set-cookie', 'access-control-allow-origin', 'location']) {
            assert.equal(response.headers.has(header), false);
        }
        const [url, init] = network.mock.calls.at(-1).arguments;
        assert.equal(url, `https://api.opendfieldmap.org${path}`);
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.cache, 'no-store');
        assert.deepEqual([...new Headers(init.headers).keys()], ['accept']);
    }
});

test('private, ambiguous, upgraded and preview requests never reach the upstream', async (t) => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected upstream'); });
    for (const path of [
        '/auth/v1/session', '/binding/v1/endfield/status', '/progress/v1/state', '/notify/v1/live',
        '/uploads/v1/images/mine', images.replace('publicOnly=1', 'includeMine=1'),
        images.replace('scope=prod', 'scope=test'), `${images}&includeMine=1`, `${images}&markerIds=12`,
        comments.replace('42%2C56', '42%26userId%3D1'), comments.replace('42%2C56', Array(101).fill('1').join('%2C')),
        images.replace('42', 'manual%3AWL_1%3A' + 'a'.repeat(128)), images.replace('42', 'manual%3AWL_1%3A..%2Ffile'),
        images.replace('42', Array(100).fill('manual%3AWL_1%3A' + 'a'.repeat(40)).join('%2C')),
        `${file}?token=test`, file.replace('poi/', '_test/poi/'), file.replace('photo-1', 'dir%2Ffile'),
        file.replace('.webp', '.svg'), stats.slice(0, -1), `${stats}&something=1`,
    ]) {
        assert.equal((await send(beta + path)).status, 403, path);
    }
    for (const origin of ['https://opendfieldmap.org', 'https://beta.example.pages.dev', 'http://beta.opendfieldmap.org']) {
        assert.equal((await send(`${origin}/beta-api${stats}`)).status, 404);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
        assert.equal((await send(beta + stats, { method })).status, 405);
    }
    assert.equal((await send(beta + stats, { headers: { Upgrade: 'websocket' } })).status, 405);
    assert.equal(network.mock.callCount(), 0);
});

test('redirects, private responses and upstream errors do not leak or fall back', async (t) => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('network failed'); });
    network.mock.mockImplementationOnce(async () => Response.redirect('https://other.invalid/'), 0);
    network.mock.mockImplementationOnce(async () => new Response('private', { headers: { 'Content-Type': 'text/html' } }), 1);
    network.mock.mockImplementationOnce(async () => Response.json({ items: [{ upvoted: true }] }, {
        headers: { 'x-oem-viewer-overlay': 'image' },
    }), 2);
    for (let i = 0; i < 4; i++) {
        const response = await send(beta + images);
        assert.equal(response.status, 502);
        assert.equal(response.headers.has('location'), false);
        assert.equal(await response.text(), '');
    }
    assert.equal(network.mock.callCount(), 4);
});
