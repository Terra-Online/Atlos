import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { importModule, setGlobal } from './importModule.ts';
import { isLayerLevel, type RegionIndex } from '../src/region.ts';
import { containsSubregionPixel } from '../../../src/services/map/subregionGeometry.ts';

const REGION_DICT = JSON.parse(readFileSync(new URL('../../../src/data/map/region.json', import.meta.url), 'utf8'));
const index: RegionIndex = {
    VL_1: 'map01_lv001', VL_2: 'map01_lv002',
    WL_2: 'map02_lv002', WL_4: 'map02_lv004', WL_16: 'indie_dg016',
    ES_1: 'dung01_wrdg001',
};
const position = { lat: -5, lng: 5 };
const layers = (regionKey: string, subregion: string, level: string, exact = true) => ({
    kind: 'layers', destination: { regionKey, subregion, level }, exact,
});
const edge = (target: string, subregion: string) => ({ target, subregion, regionKey: 'Wuling' });
const manifest = (level: string, subregion: string, portals: ReturnType<typeof edge>[]) =>
    ({ version: 2, level, subregion, regionKey: 'Wuling', portals });

test('locator destinations use indexed levels, portal metadata, and the shared scene polygons', async (t) => {
    const { window } = new JSDOM('');
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    t.after(() => window.close());
    const L = (await import('leaflet')).default;
    const square = (id: string, left: number) => ({ id, polygon: [[[left, 0], [left + 80, 0], [left + 80, 80], [left, 80]]] });
    const SUBREGION_DICT = {
        WL_2: square('WL_2', 0),
        WL_4: square('WL_4', 80),
        WL_16: square('WL_16', 160),
    };
    const area = await importModule(t, new URL('../../../src/services/map/subregionArea.ts', import.meta.url), {
        '@/data/map': { REGION_DICT, SUBREGION_DICT },
        './subregionGeometry': { containsSubregionPixel },
    });
    const entries = {
        'map02_lv002.json': manifest('map02_lv002', 'WL_2', [edge('indie_dg002', 'WL_2'), edge('indie_dg007', 'WL_4')]),
        'indie_dg002.json': manifest('indie_dg002', 'WL_2', [edge('map02_lv002', 'WL_2'), edge('indie_dg005', 'WL_2')]),
        'indie_dg005.json': manifest('indie_dg005', 'WL_2', [edge('map02_lv002', 'WL_2')]),
        'map02_lv004.json': manifest('map02_lv004', 'WL_4', [edge('indie_dg007', 'WL_4')]),
        'indie_dg007.json': manifest('indie_dg007', 'WL_4', [edge('map02_lv004', 'WL_4')]),
    };
    const readAsset = t.mock.fn(async (file: keyof typeof entries, signal: AbortSignal) => {
        signal.throwIfAborted();
        assert.ok(file.endsWith('.json'), file);
        if (!entries[file]) throw new Error('Layer map data returned HTTP 404 · ' + file);
        return Response.json(entries[file]);
    });
    const module: typeof import('../src/locatorTarget') = await importModule(t,
        new URL('../src/locatorTarget.ts', import.meta.url), {
            leaflet: { default: L },
            '@/data/map': { REGION_DICT },
            '@/services/map/subregionArea': area,
            './region': { isLayerLevel, readAsset },
        });
    const { resolveLocatorTarget, resolvePlanarLocatorTarget, confirmsInferredDestination, confirmsOutdoorArrival } = module;
    const resolve = (mapId: string, levelId: string, options: { subregionKey?: string; lat?: number; lng?: number } = {},
        current?: { level: string; subregion: string; regionKey: string; portals: ReturnType<typeof edge>[] }) =>
        resolveLocatorTarget({ ...position, mapId, levelId, ...options }, index, current, new AbortController().signal);

    await t.test('uses exact index entries and region membership', async () => {
        assert.deepEqual(await resolve('map01', 'map01_lv002'), layers('Valley_4', 'VL_2', 'map01_lv002'));
        assert.deepEqual(await resolve('map02_lv004', ''), layers('Wuling', 'WL_4', 'map02_lv004'));
        assert.deepEqual(await resolve('map02', 'indie_dg016', { subregionKey: 'WL_2' }), layers('Wuling', 'WL_16', 'indie_dg016'));
        assert.deepEqual(await resolve('dung01', 'dung01_wrdg001'), layers('Weekraid_1', 'ES_1', 'dung01_wrdg001'));
        assert.deepEqual(await resolve('dung01', ''), layers('Weekraid_1', 'ES_1', 'dung01_wrdg001'));
        assert.equal(readAsset.mock.callCount(), 0);
    });

    await t.test('uses loaded portals before requests and follows only same-subregion JSON edges', async () => {
        const loaded = manifest('map02_lv002', 'WL_2', [edge('indie_dg005', 'WL_2')]);
        assert.deepEqual(await resolve('map02', 'indie_dg005', {}, loaded), layers('Wuling', 'WL_2', 'indie_dg005'));
        assert.equal(readAsset.mock.callCount(), 0);
        assert.deepEqual(await resolve('map02', 'indie_dg005', { subregionKey: 'WL_2' }), layers('Wuling', 'WL_2', 'indie_dg005'));
        assert.deepEqual(await resolve('map02', 'indie_dg007', { subregionKey: 'WL_2' }), { kind: 'unresolved' });
        assert.deepEqual(await resolve('indie_dg007', ''), layers('Wuling', 'WL_4', 'indie_dg007'));
        assert.deepEqual(await resolve('map02', 'indie_dg005', { subregionKey: 'WL_2' }), layers('Wuling', 'WL_2', 'indie_dg005'));
        assert.deepEqual(readAsset.mock.calls.map(({ arguments: [file] }) => file),
            ['map02_lv002.json', 'indie_dg002.json', 'indie_dg005.json', 'indie_dg007.json', 'map02_lv004.json']);
    });

    await t.test('uses a valid hint or spatial fallback and confirms two consecutive inferred packets', async () => {
        assert.deepEqual(await resolve('map02', '', { subregionKey: 'WL_4' }), layers('Wuling', 'WL_4', 'map02_lv004', false));
        const first = await resolve('map02', '');
        const adjacent = await resolve('map02', '', { lng: 15 });
        assert.deepEqual(first, layers('Wuling', 'WL_2', 'map02_lv002', false));
        assert.deepEqual(adjacent, layers('Wuling', 'WL_4', 'map02_lv004', false));
        assert.deepEqual(await resolve('map02', '', { lng: 25, subregionKey: 'WL_16' }), { kind: 'unresolved' });
        assert.deepEqual(await resolve('map02', '', { lat: 1000, lng: 1000 }), { kind: 'unresolved' });
        assert.ok(first.kind === 'layers' && adjacent.kind === 'layers');
        const sample = { destination: first.destination, sequence: 10 };
        assert.equal(confirmsInferredDestination(undefined, first.destination, 10), false);
        assert.equal(confirmsInferredDestination(sample, first.destination, 10), false);
        assert.equal(confirmsInferredDestination(sample, adjacent.destination, 11), false);
        assert.equal(confirmsInferredDestination(sample, first.destination, 12), false);
        assert.equal(confirmsInferredDestination(sample, first.destination, 11), true);
        const previous = { ...position, mapId: 'map02', levelId: '', sequence: 10,
            gameX: 0, gameY: 0, gameZ: 0, receivedAtMs: 100 };
        assert.equal(confirmsOutdoorArrival(previous, first.destination, 10, index), false);
        assert.equal(confirmsOutdoorArrival(previous, first.destination, 11, index), true);
        assert.equal(confirmsOutdoorArrival({ ...previous, levelId: 'map02_lv002' }, first.destination, 11, index), false);
    });

    await t.test('waits for the index before choosing the exact Dijiang deck or planar fallback', async () => {
        const withDijiang = { ...index, DJ_1: 'base01_lv001' };
        const signal = new AbortController().signal;
        const planar = { kind: 'planar', scope: { regionKey: 'Dijiang', subregionKey: null } };
        for (const [mapId, levelId] of [['base01', 'base01_lv001'], ['base01', ''], ['', 'base01_lv001']]) {
            const location = { ...position, mapId, levelId, subregionKey: 'DJ_1' };
            assert.equal(resolvePlanarLocatorTarget(location), undefined);
            assert.deepEqual(await resolveLocatorTarget(location, withDijiang, undefined, signal),
                layers('Dijiang', 'DJ_1', 'base01_lv001'));
            assert.deepEqual(await resolveLocatorTarget(location, index, undefined, signal), planar);
        }
        assert.deepEqual(await resolve('base01', 'base01_lv003'), planar);
    });

    await t.test('rejects conflicting, empty, unknown, and aborted lookups', async () => {
        for (const [mapId, levelId] of [
            ['', ''], ['map02', 'unknown'], ['map02', 'map01_lv001'], ['base01', 'map02_lv004'],
            ['map02_lv002', 'map02_lv004'], ['map01', 'map02'],
        ]) {
            assert.deepEqual(await resolve(mapId, levelId), { kind: 'unresolved' });
        }
        const signal = AbortSignal.abort();
        await assert.rejects(resolveLocatorTarget({ ...position, mapId: 'map02', levelId: 'indie_dg005' },
            index, undefined, signal), { name: 'AbortError' });
    });
});
