import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { stringifyRegionJson } from '../scripts/region/region-json.mjs';
import { importModule, setGlobal } from './importModule.ts';

const target = { regionKey: 'Wuling', subregion: 'WL_11', level: 'map02_lv011' };
const annex = { ...target, level: 'indie_dg011' };
const index = { version: 2, regions: { WL_11: target.level } };
const geometrySize = { positions: 9, indices: 3 };
const point = { position: [0, 1, 0], floor: 1 };
const scope = { regionKey: target.regionKey, subregionKey: target.subregion, pointId: 'test-point' };
const terrainFile = (level: string) => level + '-000000000000.bin';
const landmarkFile = target.level + '-landmarks-000000000001.bin';
const geometry = () => new Response(new ArrayBuffer(48));
const manifest = {
    ...target, version: 2, binary: terrainFile(target.level), batches: [{ id: 1, ...geometrySize }],
    points: {}, portals: [{ regionKey: annex.regionKey, subregion: annex.subregion, target: annex.level }],
    landmark: { binary: landmarkFile, ...geometrySize },
};
const worldRegion = {
    ...target, terrain: { binary: manifest.binary, batches: manifest.batches },
    relief: geometrySize, bounds: { min: [0, 0, 0], max: [1, 1, 1] },
};
const worldManifest = { version: 2, binary: 'world-000000000000.bin', regions: [worldRegion] };

async function setup(t: TestContext, respond: (file: string, signal: AbortSignal) => Response | Promise<Response>) {
    const requests: { file: string; signal: AbortSignal }[] = [];
    setGlobal(t, 'location', { origin: 'https://layers.example' });
    t.mock.method(globalThis, 'fetch', (input: URL, { signal }: { signal: AbortSignal }) => {
        const file = input.pathname.split('/').pop()!;
        requests.push({ file, signal });
        return respond(file, signal);
    });
    const region: typeof import('../src/model/region.ts') = await importModule(t, new URL('../src/model/region.ts', import.meta.url));
    return { ...region, requests, files: () => requests.map(({ file }) => file) };
}

async function worldModel(t: TestContext, layers: typeof import('../src/model/region.ts')): Promise<typeof import('../src/model/world.ts')> {
    return importModule(t, new URL('../src/model/world.ts', import.meta.url), { './region': layers });
}

test('region JSON rounds Float32 noise and serializes tiny values as unsigned zero', () => {
    const values = [Math.fround(12.345), Math.fround(-6.789), -1.2246467991473532e-16, -0.0001, -0];
    const metadata = { count: 17, heading: 3.14159, label: '1.23456', enabled: true, missing: Infinity };

    assert.notEqual(values[0], 12.345);
    assert.deepEqual(JSON.parse(stringifyRegionJson({ values, metadata })), {
        values: [12.345, -6.789, 0, 0, 0],
        metadata: { ...metadata, heading: 3.142, missing: null },
    });
});

test('rounded rotor motion at both angle limits passes the region landmark loader', async (t) => {
    const angles = [3.14159, -3.14159, Math.PI, -Math.PI];
    const rotor = { ...geometrySize, pivot: [0, 0, 0], axis: [0, 1, 0], speed: 2,
        motion: { frameRate: 24, angles } };
    const data = { ...manifest, landmark: { ...manifest.landmark, rotors: [rotor] } };
    const { loadRegionLandmark } = await setup(t, (file) => {
        if (file === target.level + '.json') return new Response(stringifyRegionJson(data));
        assert.equal(file, landmarkFile);
        return new Response(new ArrayBuffer(96));
    });

    const expected = [3.141, -3.141, 3.141, -3.141];
    const landmark = await loadRegionLandmark(target, new AbortController().signal);
    assert.deepEqual(landmark?.rotors[0].motion?.angles, expected);
    const world = JSON.parse(stringifyRegionJson({ regions: [data] }));
    assert.deepEqual(world.regions[0].landmark.rotors[0].motion.angles, expected);
    assert.deepEqual(angles, [3.14159, -3.14159, Math.PI, -Math.PI]);
});

test('region and world loaders validate bridge surfaces and world portal positions before caching', async (t) => {
    const bridge = {
        id: 'ink', kind: 'bridge', floors: [0], positions: [[0, 1, 0], [1, 1, 0], [0, 1, 1]],
        surface: { indices: [0, 1, 2] },
    };
    const { floors: _, ...withoutFloors } = bridge;
    let connections: unknown[] = [];
    let portals: unknown;
    const layers = await setup(t, (file) => {
        if (file.endsWith('.bin')) return geometry();
        if (file === 'index.json') return Response.json(index);
        if (file === 'world.json') return Response.json({ ...worldManifest, regions: [{ ...worldRegion, connections, portals }] });
        assert.equal(file, target.level + '.json');
        return Response.json({ ...manifest, connections });
    });
    const { loadWorld } = await worldModel(t, layers);
    const { signal } = new AbortController();
    for (const invalid of [
        { ...bridge, surface: { indices: [0, 1] } },
        { ...bridge, surface: { indices: [0, 1, 3] } },
        { ...bridge, surface: { indices: [0, 1, 1.5] } },
        { ...bridge, surface: { ...bridge.surface, deck: 'true' } },
        { ...bridge, positions: [[0, 1, 0], [1, 'bad', 0], [0, 1, 1]] },
        { ...bridge, kind: 'zipline' },
        { ...bridge, surface: null },
        withoutFloors,
        { ...bridge, floors: null },
        { ...bridge, floors: 0 },
        { ...bridge, floors: ['0'] },
        null,
        'ink',
    ]) {
        connections = [invalid];
        await assert.rejects(layers.loadRegion(target), /Unsupported layer map region data/, JSON.stringify(invalid));
        await assert.rejects(loadWorld(signal), /Unsupported diorama overview data/, JSON.stringify(invalid));
    }
    assert.ok(layers.files().every((file) => !file.endsWith('.bin')));
    connections = [bridge, { ...bridge, id: 'deck', surface: { ...bridge.surface, deck: true } }];
    for (const invalid of [null, [0, 1, 2], [[1, 2]], [[0, '1', 2]], [[0, Infinity, 2]]]) {
        portals = invalid;
        await assert.rejects(loadWorld(signal), /Unsupported diorama overview data/, JSON.stringify(invalid));
    }
    portals = [[42, 15, -7]];
    assert.deepEqual((await layers.loadRegion(target)).connections, connections);
    const [world] = (await loadWorld(signal)).regions;
    assert.deepEqual(world.connections, connections);
    assert.deepEqual(world.portals, portals);
});

test('the prefetched index is shared with live callers and the successful response is retained', async (t) => {
    const response = Promise.withResolvers<Response>();
    const { loadRegionIndex, peekRegionIndex, requests } = await setup(t, () => response.promise);
    const prefetch = loadRegionIndex();
    assert.equal(peekRegionIndex(), undefined);
    const canceled = new AbortController();
    const firstView = loadRegionIndex(canceled.signal);
    const secondView = loadRegionIndex(new AbortController().signal);
    canceled.abort();
    await assert.rejects(firstView, { name: 'AbortError' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);

    response.resolve(Response.json(index));
    const available = await prefetch;
    assert.strictEqual(peekRegionIndex(), available);
    assert.strictEqual(await secondView, available);
    assert.strictEqual(await loadRegionIndex(), available);
    assert.equal(requests.length, 1);
});

test('world readers share metadata and relief, cancel independently and retry after the last reader leaves', async (t) => {
    const failedIndex = Promise.withResolvers<Response>();
    let indexReads = 0;
    let worldReads = 0;
    const layers = await setup(t, (file) => {
        if (file === 'index.json') return ++indexReads === 1 ? failedIndex.promise : Response.json(index);
        if (file === 'world.json') return ++worldReads === 1 ? new Response(null, { status: 503 }) : Response.json(worldManifest);
        assert.equal(file, worldManifest.binary);
        return geometry();
    });
    const { loadWorld, loadWorldRelief, getCachedWorldManifest } = await worldModel(t, layers);
    const { signal } = new AbortController();
    await assert.rejects(loadWorld(signal), /HTTP 503/);
    assert.equal(layers.requests.find(({ file }) => file === 'index.json')?.signal.aborted, true);
    failedIndex.resolve(Response.json(index));

    const last = new AbortController();
    const discarded = loadWorld(last.signal);
    last.abort();
    await assert.rejects(discarded, { name: 'AbortError' });
    assert.equal(getCachedWorldManifest(), undefined);
    assert.ok(layers.requests.slice(2).every(({ signal }) => signal.aborted));

    const first = new AbortController();
    const canceled = loadWorld(first.signal);
    const active = loadWorld(signal);
    first.abort();
    await assert.rejects(canceled, { name: 'AbortError' });
    const world = await active;
    assert.strictEqual(getCachedWorldManifest(), world);
    assert.equal(worldReads, 3);
    assert.equal(indexReads, 3);
    const [one, two] = await Promise.all([loadWorldRelief(world, signal), loadWorldRelief(world, signal)]);
    assert.strictEqual(one, two);
    assert.ok(one.has(target.subregion));
    assert.equal(layers.files().filter((file) => file === world.binary).length, 1);
});

test('index retry starts a fresh request after failure or after the last reader cancels', async (t) => {
    const canceledResponse = Promise.withResolvers<Response>();
    const responses = [new Response(null, { status: 503 }), canceledResponse.promise, Response.json(index)];
    const { loadRegionIndex, requests } = await setup(t, () => responses.shift()!);
    await assert.rejects(loadRegionIndex(), /HTTP 503/);

    const controller = new AbortController();
    const pending = loadRegionIndex(controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(requests[1].signal.aborted, true);

    assert.deepEqual(await loadRegionIndex(), index.regions);
    canceledResponse.resolve(Response.json(index));
    assert.deepEqual(await loadRegionIndex(), index.regions);
    assert.equal(requests.length, 3);
});

test('point lookup shares both manifests with concurrent lookup and the subsequent terrain load', async (t) => {
    const { loadRegion, findLayerPointLevel, files } = await setup(t, (file) => {
        if (file === 'index.json') return Response.json(index);
        if (file === target.level + '.json') return Response.json(manifest);
        if (file === annex.level + '.json') {
            return Response.json({ ...manifest, ...annex, binary: terrainFile(annex.level), points: { [scope.pointId]: point } });
        }
        assert.equal(file, terrainFile(annex.level));
        return geometry();
    });
    const { signal } = new AbortController();
    assert.deepEqual(await Promise.all([findLayerPointLevel(scope, signal), findLayerPointLevel(scope, signal)]),
        [annex.level, annex.level]);
    const first = loadRegion(annex);
    const second = loadRegion(annex, signal);
    assert.strictEqual(await first, await second);
    assert.deepEqual(files(), ['index.json', target.level + '.json', annex.level + '.json', terrainFile(annex.level)]);
});

test('canceling a manifest reader leaves the other reader active and invalid manifests can be retried', async (t) => {
    const response = Promise.withResolvers<Response>();
    let reads = 0;
    const { loadRegion, loadRegionLandmark, requests } = await setup(t, (file) => {
        if (file.endsWith('.bin')) return geometry();
        return ++reads === 1 ? response.promise : Response.json(manifest);
    });
    const controller = new AbortController();
    const canceled = loadRegionLandmark(target, controller.signal);
    const terrain = loadRegion(target);
    controller.abort();
    await assert.rejects(canceled, { name: 'AbortError' });
    assert.equal(requests[0].signal.aborted, false);
    response.resolve(Response.json({ ...manifest, version: 1 }));
    await assert.rejects(terrain, /Unsupported layer map region data/);
    assert.equal((await loadRegion(target)).level, target.level);
    assert.equal(reads, 2);
});

test('landmark prefetch overlaps terrain and the scene reuses it while terrain can finish first', async (t) => {
    const terrainBytes = Promise.withResolvers<Response>();
    const landmarkBytes = Promise.withResolvers<Response>();
    const { loadRegion, loadRegionLandmark, loadLandmark, files } = await setup(t, (file) => {
        if (file.endsWith('.json')) return Response.json(manifest);
        return file === landmarkFile ? landmarkBytes.promise : terrainBytes.promise;
    });
    const { signal } = new AbortController();
    const terrain = loadRegion(target, signal);
    const prefetch = loadRegionLandmark(target, signal);
    await setImmediate();
    assert.deepEqual(files().sort(), [target.level + '.json', terrainFile(target.level), landmarkFile].sort());
    terrainBytes.resolve(geometry());
    const region = await terrain;
    const scene = loadLandmark(region, signal);
    assert.equal(files().filter((file) => file === landmarkFile).length, 1);

    landmarkBytes.resolve(geometry());
    const loaded = await prefetch;
    assert.strictEqual((await scene)?.base.positions.buffer, loaded?.base.positions.buffer);
    const styles = [{ start: 0, count: 3, color: 0x123456 }];
    const styled = await loadLandmark({ ...region, landmark: { ...region.landmark!, styles } }, signal);
    assert.strictEqual(styled?.base.positions.buffer, loaded?.base.positions.buffer);
    assert.deepEqual(styled?.styles, styles);
    assert.equal(files().filter((file) => file === landmarkFile).length, 1);
});

test('the terrain loader leaves landmark geometry unfetched without a landmark consumer', async (t) => {
    const { loadRegion, files } = await setup(t, (file) => file.endsWith('.json') ? Response.json(manifest) : geometry());
    assert.ok((await loadRegion(target)).landmark);
    assert.deepEqual(files(), [target.level + '.json', terrainFile(target.level)]);
});

test('pinned geometry starts alongside the manifest and only finished regions can be read synchronously', async (t) => {
    setGlobal(t, '__LAYER_INDEX__', index.regions);
    setGlobal(t, '__LAYER_GEOMETRY__', { [target.level]: [manifest.binary, landmarkFile] });
    const metadata = Promise.withResolvers<Response>();
    const terrain = Promise.withResolvers<Response>();
    const layers = await setup(t, (file) => {
        if (file.endsWith('.json')) return metadata.promise;
        return file === manifest.binary ? terrain.promise : geometry();
    });
    assert.strictEqual(layers.peekRegionIndex(), index.regions);
    const { signal } = new AbortController();
    const region = layers.loadRegion(target, signal);
    const prefetch = layers.loadRegionLandmark(target, signal);
    await setImmediate();
    const scene = layers.loadRegionLandmark(target, signal);
    assert.deepEqual(layers.files().sort(), [target.level + '.json', manifest.binary, landmarkFile].sort());
    metadata.resolve(Response.json(manifest));
    const model = await scene;
    assert.ok(model);
    assert.strictEqual(model.base.positions.buffer, (await prefetch)?.base.positions.buffer);
    assert.equal(layers.peekRegion(target), undefined);
    terrain.resolve(geometry());
    const loaded = await region;
    assert.strictEqual(layers.peekRegion(target), loaded);
    assert.equal(layers.peekRegion({ ...target, regionKey: 'Valley' }), undefined);
    assert.equal(layers.peekRegion({ ...target, subregion: 'WL_12' }), undefined);
    assert.equal(layers.peekRegion(annex), undefined);
    assert.equal(layers.requests.length, 3);
});

test('a stale geometry hint cannot reject terrain or stall a manifest without landmarks', async (t) => {
    const stale = target.level + '-999999999999.bin';
    setGlobal(t, '__LAYER_GEOMETRY__', { [target.level]: [stale, landmarkFile] });
    const metadata = Promise.withResolvers<Response>();
    const obsolete = Promise.withResolvers<Response>();
    const layers = await setup(t, (file) => {
        if (file.endsWith('.json')) return metadata.promise;
        if (file === stale) return new Response(null, { status: 404 });
        if (file === landmarkFile) return obsolete.promise;
        assert.equal(file, manifest.binary);
        return geometry();
    });
    const { signal } = new AbortController();
    const region = layers.loadRegion(target, signal);
    const landmark = layers.loadRegionLandmark(target, signal);
    await setImmediate();
    metadata.resolve(Response.json({ ...manifest, landmark: undefined }));
    assert.equal((await region).binary, manifest.binary);
    assert.equal(await landmark, undefined);
    assert.equal(layers.requests.find(({ file }) => file === landmarkFile)?.signal.aborted, true);
    obsolete.resolve(geometry());
    assert.equal(await layers.loadRegionLandmark(target, signal), undefined);
    assert.deepEqual(layers.files().sort(), [target.level + '.json', stale, landmarkFile, manifest.binary].sort());
});

test('prepared world terrain is reused only for a matching region binary', async (t) => {
    const next = { ...manifest, ...annex, binary: terrainFile(annex.level) };
    setGlobal(t, '__LAYER_GEOMETRY__', { [target.level]: [manifest.binary], [annex.level]: [next.binary] });
    const layers = await setup(t, (file) => {
        if (file === next.binary) return geometry();
        return Response.json({ ...(file === target.level + '.json' ? manifest : next), landmark: undefined });
    });
    const prepared = { binary: manifest.binary, batches: [{ id: 1, positions: new Float32Array(9), indices: new Uint32Array(3) }] };
    const { signal } = new AbortController();
    const [region, model] = await Promise.all([layers.loadRegion(target, signal, prepared), layers.loadRegionLandmark(target, signal)]);
    assert.strictEqual(region.batches, prepared.batches);
    assert.equal(model, undefined);
    assert.notStrictEqual((await layers.loadRegion(annex, signal, prepared)).batches, prepared.batches);
    assert.deepEqual(layers.files(), [target.level + '.json', annex.level + '.json', next.binary]);
});

test('a failed matching terrain hint leaves no region or stale manifest on retry', async (t) => {
    setGlobal(t, '__LAYER_GEOMETRY__', { [target.level]: [manifest.binary] });
    let transfers = 0;
    const layers = await setup(t, (file) => file.endsWith('.json') ? Response.json(manifest)
        : ++transfers === 1 ? new Response(null, { status: 503 }) : geometry());
    await assert.rejects(layers.loadRegion(target), /HTTP 503/);
    assert.equal(layers.peekRegion(target), undefined);
    assert.equal((await layers.loadRegion(target)).level, target.level);
    assert.equal(layers.files().filter((file) => file === target.level + '.json').length, 2);
    assert.equal(transfers, 2);
});

test('region retry rereads the manifest after a geometry mismatch', async (t) => {
    let reads = 0;
    const { loadRegion } = await setup(t, (file) => {
        if (file.endsWith('.bin')) return geometry();
        return Response.json(++reads === 1 ? { ...manifest, batches: [] } : manifest);
    });
    await assert.rejects(loadRegion(target), /geometry size/);
    assert.equal((await loadRegion(target)).level, target.level);
    assert.equal(reads, 2);
});
