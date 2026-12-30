import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { createClient } from '@atlos/ganglia-server/client';
import { routeServer } from '../src/server.ts';

const target = {
    release: 'release-a',
    scene: 'map01',
    level: 'map01_lv003',
    point: '300002236',
    buildGuid: 'build',
    contentHash: 'content',
    generation: 'current',
    state: 'fully-enabled',
} as const;

async function connect(
    t: TestContext,
    solve: Parameters<typeof routeServer>[1],
) {
    const server = routeServer(
        {
            release: 'release-a',
            source: { buildGuid: 'build', contentHash: 'content' },
            packages: {
                map01: {
                    path: 'packages/map01/',
                    version: 2,
                    generation: 'current',
                },
            },
            pointIndex: { '300002236': 'VL_3' },
        },
        solve,
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const address = server.address();
    assert(address && typeof address !== 'string');
    return createClient({ baseURL: `http://127.0.0.1:${address.port}` });
}

await test('rejects a stale World snapshot before requesting any solver data', async (t) => {
    const client = await connect(t, () =>
        Promise.reject(new Error('stale request reached the solver')),
    );
    await assert.rejects(
        client.route({ ...target, release: 'other-point-catalog' }),
        { code: 'stale-snapshot' },
    );
    await assert.rejects(client.route({ ...target, generation: 'previous' }), {
        code: 'stale-snapshot',
    });
    await assert.rejects(client.route({ ...target, contentHash: 'older' }), {
        code: 'stale-snapshot',
    });
});

await test(
    'cancelling the SDK request stops an in-flight search',
    { timeout: 3000 },
    async (t) => {
        const started = Promise.withResolvers<AbortSignal>();
        const client = await connect(t, async (_, signal) => {
            started.resolve(signal);
            await once(signal, 'abort');
            throw signal.reason;
        });
        const controller = new AbortController();
        const pending = client.route(target, controller.signal);
        const signal = await started.promise;
        const stopped = once(signal, 'abort');
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        await stopped;
    },
);

await test('direct connection failures and offline dev proxies both report connection errors', async () => {
    for (const fetch of [
        () => Promise.reject<Response>(new TypeError('Failed to fetch')),
        () => Promise.resolve(new Response(null, { status: 500 })),
    ]) {
        await assert.rejects(createClient({ fetch }).route(target), {
            code: 'connection',
        });
    }
});
