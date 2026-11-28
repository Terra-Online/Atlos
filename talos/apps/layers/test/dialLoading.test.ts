import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { BufferGeometry, Group, Vector2 } from 'three';
import { importModule, setGlobal } from './importModule.ts';

const binary = 'region01-000000000000.bin';
const meta = { binary, counts: [0, 0, 0, 0, 0], mount: [], mountain: [], anchors: {} };
const materials = { M_GreatWall: {}, M_countor_map02: {} };
const root = new Group();
const buildings = new Group();
root.add(buildings);
const engineScene = {
    built: { panel: new Group(), buildings, region02: new Group(), grounds: new Group() },
    materials,
};

async function setup(t: TestContext, catalog: Response) {
    const assets = Promise.withResolvers<Response>();
    const mountainBytes = Promise.withResolvers<Response>();
    const lifetime = new AbortController();
    const requests: { file: string; signal: AbortSignal }[] = [];
    setGlobal(t, 'window', Object.assign(new EventTarget(), { location: { origin: 'https://layers.example' } }));
    t.mock.method(globalThis, 'fetch', (input: string, { signal }: { signal: AbortSignal }) => {
        const file = new URL(input).pathname.split('/').pop()!;
        requests.push({ file, signal });
        if (file === 'index.json') return assets.promise;
        if (file === 'atlos-valley.json') return Promise.resolve(catalog);
        assert.equal(file, binary);
        return mountainBytes.promise;
    });
    const buildGeometry = t.mock.fn(() => new BufferGeometry());
    const { createDialRuntime } = await importModule(t, new URL('../dial/bridge.js', import.meta.url), {
        '../.dial-runtime/loader.js': { buildGeometry, toV3() {}, toQuat() {} },
        './engine.js': {
            createEngine(_canvas: unknown, assetUrl: (file: string) => string) {
                const { signal } = lifetime;
                return {
                    ready: fetch(assetUrl('index.json'), { signal }).then(() => engineScene),
                    signal, state: { size: 750, center: new Vector2() },
                    createMaterial: () => ({ dispose() {} }),
                    bindLimit() {}, bindFrame() {}, requestRender() {},
                    dispose: () => lifetime.abort(),
                };
            },
        },
    });
    return { createDialRuntime, assets, mountainBytes, requests, buildGeometry, signal: lifetime.signal };
}

test('Valley starts the catalog and binary while dial assets are pending and reuses them on configure', async (t) => {
    const { createDialRuntime, assets, mountainBytes, requests, signal, buildGeometry } = await setup(t, Response.json(meta));
    const runtime = createDialRuntime(new EventTarget(), '/dial/', 'Valley_4');
    await setImmediate();
    assert.deepEqual(requests.map(({ file }) => file), ['index.json', 'atlos-valley.json', binary]);
    assert.ok(requests.every((request) => request.signal === signal));

    assets.resolve(new Response());
    const overview = await runtime.ready;
    const first = overview.configure([], {});
    const second = overview.configure([], {});
    mountainBytes.resolve(new Response(new ArrayBuffer(0)));
    await Promise.all([first, second]);
    assert.equal(requests.length, 3);
    assert.equal(buildGeometry.mock.callCount(), 1);
    runtime.dispose();
    assert.equal(signal.aborted, true);
});

test('an early Valley catalog failure reaches configure', async (t) => {
    const { createDialRuntime, assets } = await setup(t, new Response(null, { status: 503 }));
    const runtime = createDialRuntime(new EventTarget(), '/dial/', 'Valley_4');
    await setImmediate();
    assets.resolve(new Response());
    const overview = await runtime.ready;
    await assert.rejects(overview.configure([], {}), /Could not load the Region01 catalog/);
    runtime.dispose();
});

test('other Diorama regions only start their own dial assets', async (t) => {
    const { createDialRuntime, assets, requests } = await setup(t, Response.json(meta));
    const runtime = createDialRuntime(new EventTarget(), '/dial/', 'Weekraid');
    assets.resolve(new Response());
    await (await runtime.ready).configure([], {});
    assert.deepEqual(requests.map(({ file }) => file), ['index.json']);
    runtime.dispose();
});
