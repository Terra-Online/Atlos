import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { importModule, setGlobal } from './importModule.ts';
import { indexedLayerDestination, isLayerLevel, type Destination } from '../src/region.ts';
import { requestLocatorReturnCurrent, useLocatorStore, type LocatorPosition } from '../../../src/store/locator.ts';
import type { LocatorTarget } from '../src/locatorTarget';

async function mountSurface(t: TestContext) {
    const { window } = new JSDOM('<div id="root"></div>');
    const locator = useLocatorStore.getState();
    let root: ReturnType<typeof createRoot> | undefined;
    t.after(async () => {
        await act(async () => root?.unmount());
        useLocatorStore.setState(locator, true);
        window.close();
    });
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'CustomEvent', window.CustomEvent);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    const config = { enabled: true, locatorSync: true, centerOnPosition: false };
    const index = { WL_2: 'map02_lv002', WL_11: 'map02_lv011', WL_12: 'map02_lv012' };
    const loadRegionLandmark = t.mock.fn(async (_target: Destination, _signal: AbortSignal) => undefined);
    type LoadedRegion = Destination & { floors: []; points: Record<string, never> };
    const loadRegion = t.mock.fn(async (target: Destination, _signal: AbortSignal): Promise<LoadedRegion> =>
        ({ ...target, floors: [], points: {} }));
    const resolveLocatorTarget = t.mock.fn(async ({ levelId }: { levelId: string }): Promise<LocatorTarget> => {
        if (levelId.startsWith('base01')) return { kind: 'planar', scope: { regionKey: 'Dijiang', subregionKey: null } };
        if (levelId === 'indie_dg005') return {
            kind: 'layers', exact: true, destination: { regionKey: 'Wuling', subregion: 'WL_2', level: levelId },
        };
        const item = Object.entries(index).find(([, level]) => level === levelId);
        return item ? { kind: 'layers', exact: true, destination: { regionKey: 'Wuling', subregion: item[0], level: item[1] } }
            : { kind: 'unresolved' };
    });
    const sameDestination = (a?: Destination, b?: Destination) =>
        a && b && a.level === b.level && a.subregion === b.subregion && a.regionKey === b.regionKey;
    const LayerSurface: typeof import('../src/LayerSurface') = await importModule(t,
        new URL('../src/LayerSurface.tsx', import.meta.url), {
            '@/locale': { preloadMapFonts: async () => {} },
            '@/data/marker': { loadSubregionMarkers: async () => [] },
            '@/data/map': { REGION_DICT: { Wuling: { subregions: ['WL_2', 'WL_11', 'WL_12'] } } },
            '@/store/region': { default: { setState() {} } },
            '@/store/marker': { useMarkerStore: { setState() {} } },
            '@/store/locator': { useLocatorStore, LOCATOR_RETURN_CURRENT_EVENT: 'locator:return-current' },
            '@/store/viewState': { default: { getState: () => ({ getLayerView: () => undefined }) } },
            '@/services/endfield': { readEFTrackerConf: () => config, LOCATOR_CONFIG_UPDATED_EVENT: 'fixture:config-updated' },
            '@/services/routing/mapView': { hasLayerPreview: () => true, writeMapHistory() {} },
            './locatorTarget': {
                resolveLocatorTarget, sameDestination, sharedOutdoorScene: () => undefined,
                resolveOutdoorLocatorTarget: () => undefined, resolvePlanarLocatorTarget: () => undefined,
                confirmsInferredDestination: () => false,
            },
            './region': {
                indexedLayerDestination, isLayerLevel, loadRegionLandmark, findLayerPointLevel: async () => undefined,
                loadRegionIndex: async () => index,
                loadRegion,
            },
            './LayersCanvas': { LayersCanvas: (props: typeof canvas) => { canvas = props; return null; } },
            './MapControls': { MapControls: () => null },
            './LayerLegend': { LayerLegend: () => null },
            './WorldCanvas': { WorldCanvas: () => null },
            './layers.module.scss': { default: {} },
        });
    const surface = root = createRoot(window.document.getElementById('root')!);
    let canvas: Parameters<typeof import('../src/LayersCanvas').LayersCanvas>[0];
    let chrome: typeof import('../src/LayerSurface').LayerChrome | undefined;
    const legend = () => chrome!.legend as ReactElement<{
        onShowLandmarks(visible: boolean): void;
        onMode(mode: 'mesh' | 'dial' | 'region'): void;
        region: Destination;
    }>;
    const onSelectView = t.mock.fn();
    await act(async () => surface.render(createElement(LayerSurface.default, {
        entryScope: { regionKey: 'Wuling', subregionKey: 'WL_11' }, onSelectView,
        onChromeChange(next) { chrome = next; },
    })));
    return { loadRegionLandmark, loadRegion, resolveLocatorTarget, legend, chrome: () => chrome!, canvas: () => canvas, onSelectView };
}

test('switching regions with landmarks hidden skips the destination prefetch', async (t) => {
    const { loadRegionLandmark, legend, chrome } = await mountSurface(t);
    const initial = loadRegionLandmark.mock.calls[0].arguments;
    assert.equal(initial[0].subregion, 'WL_11');
    assert.equal(initial[1].aborted, false);
    await act(async () => legend().props.onShowLandmarks(false));
    assert.equal(initial[1].aborted, true);

    const controls = chrome().controls(false) as ReactElement<{ onSelectRegion(region: string, subregion: string): void }>;
    await act(async () => controls.props.onSelectRegion('Wuling', 'WL_12'));
    assert.equal(legend().props.region.subregion, 'WL_12');
    assert.equal(loadRegionLandmark.mock.callCount(), 1);

    await act(async () => legend().props.onShowLandmarks(true));
    assert.equal(loadRegionLandmark.mock.callCount(), 2);
    assert.equal(loadRegionLandmark.mock.calls[1].arguments[0].subregion, 'WL_12');
});

test('an obsolete locator load cannot publish a region and a missing exact level has no default fallback', async (t) => {
    const { loadRegion, canvas } = await mountSurface(t);
    let complete: (region: Destination & { floors: []; points: Record<string, never> }) => void = () => {};
    loadRegion.mock.mockImplementationOnce((target, _signal) => new Promise((resolve) => {
        complete = resolve;
        assert.equal(target.level, 'map02_lv012');
    }));
    const locator = useLocatorStore.getState();
    const position = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv012', sequence: 1, receivedAtMs: 100,
    };
    await act(() => {
        locator.setViewMode('tracking');
        locator.setLastPosition(position);
    });
    const [requested, signal] = loadRegion.mock.calls[1].arguments;
    await act(() => locator.setLastPosition({ ...position, levelId: 'unknown', sequence: 2 }));
    assert.equal(signal.aborted, true);
    await act(() => complete({ ...requested, floors: [], points: {} }));
    assert.equal(canvas().region?.level, 'map02_lv011');

    loadRegion.mock.mockImplementationOnce(async () => {
        throw new Error('Layer map data returned HTTP 404 · indie_dg005.json');
    });
    await act(() => locator.setLastPosition({ ...position, levelId: 'indie_dg005', sequence: 3 }));
    assert.match(canvas().error ?? '', /HTTP 404/);
    assert.deepEqual(loadRegion.mock.calls.map(({ arguments: [target] }) => target.level),
        ['map02_lv011', 'map02_lv012', 'indie_dg005']);
});

test('locator returns from overview, loads each exact target once, and hands a planar return off once', async (t) => {
    const { loadRegion, resolveLocatorTarget, legend, chrome, canvas, onSelectView } = await mountSurface(t);
    const position: LocatorPosition = {
        lat: -500, lng: 680, gameX: 1, gameY: 2, gameZ: 3,
        mapId: 'map02', levelId: 'map02_lv011', sequence: 1, receivedAtMs: 100,
    };
    const locator = useLocatorStore.getState();
    await act(async () => {
        locator.setViewMode('tracking');
        locator.setLastPosition(position);
    });
    assert.equal(canvas().trackerSample?.sequence, 1);
    await act(async () => legend().props.onMode('dial'));
    assert.equal(useLocatorStore.getState().viewMode, 'detached');
    assert.equal(chrome().overview, true);
    await act(async () => requestLocatorReturnCurrent());
    assert.equal(chrome().overview, false);
    assert.equal(canvas().trackerView.returnId, 1);
    assert.equal(loadRegion.mock.callCount(), 1);
    // LocatorButton sets tracking after synchronously dispatching the return event.
    const next = { ...position, levelId: 'map02_lv012', sequence: 2 };
    await act(async () => {
        locator.setViewMode('tracking');
        locator.setLastPosition(next);
    });
    assert.deepEqual(loadRegion.mock.calls.map(({ arguments: [target] }) => target.level), ['map02_lv011', 'map02_lv012']);
    assert.equal(canvas().trackerSample?.sequence, 2);
    const resolutions = resolveLocatorTarget.mock.callCount();
    await act(async () => locator.setLastPosition({ ...next, gameX: 42, sequence: 3 }));
    assert.equal(loadRegion.mock.callCount(), 2);
    assert.equal(resolveLocatorTarget.mock.callCount(), resolutions);
    assert.deepEqual(canvas().trackerSample?.position, [42, 2, 3]);
    assert.equal(canvas().floor, null);

    const planar = { ...next, mapId: 'base01', levelId: 'base01_lv001', sequence: 4 };
    await act(async () => locator.setLastPosition(planar));
    await act(async () => locator.setLastPosition({ ...planar, sequence: 5 }));
    const scope = { regionKey: 'Dijiang', subregionKey: null };
    assert.deepEqual(onSelectView.mock.calls.map(({ arguments: args }) => args), [['map', scope, true]]);
    assert.deepEqual(useLocatorStore.getState().pendingPlanarFocus, { ...scope, lat: planar.lat, lng: planar.lng });
});
