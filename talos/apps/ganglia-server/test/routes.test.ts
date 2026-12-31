import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { createClient } from '@atlos/ganglia-server/client';
import type { Point } from '@endfield/noclip-format/oem';
import { bindTargets, matchTraversal } from '../src/binding.ts';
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

await test('only an original static collectible reaches the solver through the SDK', async (t) => {
    const { scene, level, point } = target;
    const id = scene + '/' + level + '/' + point;
    const source = 'LevelData/' + level + '.json';
    const position: Point['position'] = [8, 2, 6];
    const placed = { id, level, source, position };
    const location: Pick<
        Point,
        'id' | 'scene' | 'level' | 'subregion' | 'position' | 'source'
    > = {
        id: point,
        scene,
        level,
        subregion: 'VL_3',
        position,
        source: { kind: 'interactives', path: source, createState: 0 },
    };
    const binding = {
        pointIndex: { [point]: 'VL_3' },
        pointScenes: { [point]: scene },
    };
    let dispatched = 0;
    function search(row: typeof location) {
        return bindTargets(
            binding,
            new Map([['VL_3', [row]]]),
            [placed],
            async () => {
                dispatched++;
                return {
                    status: 'unavailable',
                    reason: 'no-route',
                    message: 'Fixture search',
                };
            },
        );
    }
    const rows = [
        location,
        { ...location, position: [8, 2.01, 6] as Point['position'] },
        { ...location, source: { ...location.source, kind: 'marker' } },
        { ...location, source: { ...location.source, path: 'wrong' } },
    ];
    for (const row of rows) {
        const client = await connect(t, search(row));
        const result = await client.route(target);
        assert.equal(result.status, 'unavailable');
        assert.equal(
            result.reason,
            row === location ? 'no-route' : 'unsupported-target',
        );
        const wrongLevel = await client.route({
            ...target,
            level: 'map01_lv007',
        });
        assert.equal(wrongLevel.status, 'unavailable');
        assert.equal(wrongLevel.reason, 'unsupported-target');
    }
    assert.equal(dispatched, 1);
    assert.throws(() => search({ ...location, scene: 'map02' }), /mismatched/);
    assert.throws(
        () =>
            bindTargets(
                binding,
                new Map([['VL_3', [location, location]]]),
                [placed],
                search(location),
            ),
        /Ambiguous/,
    );
});

await test('the open scene controls must agree with both collision indices and navigation bits', () => {
    const states: Parameters<typeof matchTraversal>[0] = {
        categories: [],
        conditionalSets: [],
        groups: [],
        streamAreas: null,
        missions: [],
        mainStory: [],
        controls: [],
    };
    const control = {
        id: 'sceneState:3',
        kind: 'sceneState',
        name: 'Terminal',
        category: 0,
        default: 1,
        values: [
            { value: 0, label: 'off' },
            { value: 1, label: 'on' },
        ],
        source: { kind: 'user' as const },
        assumption: '',
        levels: [],
        drivers: [],
        place: null,
        story: null,
    };
    states.controls.push(control, {
        ...control,
        kind: 'door',
        id: 'door:5',
        default: 0,
    });
    const profile = { area: 0, states: [0, 4], navigationMask: 8 };
    assert.deepEqual(matchTraversal(states, profile), { 'door:5': 1 });
    assert.throws(
        () => matchTraversal(states, { ...profile, states: [0, 3] }),
        /collision/,
    );
    assert.throws(
        () => matchTraversal(states, { ...profile, navigationMask: 16 }),
        /navigation/,
    );
});
