import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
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

async function setup(t: TestContext, respond: (file: string, signal: AbortSignal) => Response | Promise<Response>) {
    const requests: { file: string; signal: AbortSignal }[] = [];
    setGlobal(t, 'location', { origin: 'https://layers.example' });
    t.mock.method(globalThis, 'fetch', (input: URL, { signal }: { signal: AbortSignal }) => {
        const file = input.pathname.split('/').pop()!;
        requests.push({ file, signal });
        return respond(file, signal);
    });
    const region: typeof import('../src/region.ts') = await importModule(t, new URL('../src/region.ts', import.meta.url));
    return { ...region, requests, files: () => requests.map(({ file }) => file) };
}

test('the prefetched index is shared with live callers and the successful response is retained', async (t) => {
    const response = Promise.withResolvers<Response>();
    const { loadRegionIndex, requests } = await setup(t, () => response.promise);
    const prefetch = loadRegionIndex();
    const canceled = new AbortController();
    const firstView = loadRegionIndex(canceled.signal);
    const secondView = loadRegionIndex(new AbortController().signal);
    canceled.abort();
    await assert.rejects(firstView, { name: 'AbortError' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);

    response.resolve(Response.json(index));
    const available = await prefetch;
    assert.strictEqual(await secondView, available);
    assert.strictEqual(await loadRegionIndex(), available);
    assert.equal(requests.length, 1);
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
