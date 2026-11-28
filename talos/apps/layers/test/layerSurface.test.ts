import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { importModule, setGlobal } from './importModule.ts';
import { indexedLayerDestination, isLayerLevel, type Destination } from '../src/region.ts';

test('switching regions with landmarks hidden skips the destination prefetch', async (t) => {
    const { window } = new JSDOM('<div id="root"></div>');
    setGlobal(t, 'window', window);
    setGlobal(t, 'document', window.document);
    setGlobal(t, 'IS_REACT_ACT_ENVIRONMENT', true);
    const loadRegionLandmark = t.mock.fn(async (_target: Destination, _signal: AbortSignal) => undefined);
    const LayerSurface: typeof import('../src/LayerSurface') = await importModule(t,
        new URL('../src/LayerSurface.tsx', import.meta.url), {
            '@/locale': { preloadMapFonts: async () => {} },
            '@/data/marker': { loadSubregionMarkers: async () => [] },
            '@/data/map': { REGION_DICT: { Wuling: { subregions: ['WL_11', 'WL_12'] } } },
            '@/store/region': { default: { setState() {} } },
            '@/store/marker': { useMarkerStore: { setState() {} } },
            '@/store/viewState': { default: { getState: () => ({ getLayerView: () => undefined }) } },
            '@/services/routing/mapView': { hasLayerPreview: () => true, writeMapHistory() {} },
            './region': {
                indexedLayerDestination, isLayerLevel, loadRegionLandmark, findLayerPointLevel: async () => undefined,
                loadRegionIndex: async () => ({ WL_11: 'map02_lv011', WL_12: 'map02_lv012' }),
                loadRegion: async (target: Destination) => ({ ...target, floors: [], points: {} }),
            },
            './LayersCanvas': { LayersCanvas: () => null },
            './MapControls': { MapControls: () => null },
            './LayerLegend': { LayerLegend: () => null },
            './WorldCanvas': { WorldCanvas: () => null },
            './layers.module.scss': { default: {} },
        });
    const root = createRoot(window.document.getElementById('root')!);
    t.after(() => {
        root.unmount();
        window.close();
    });
    let chrome: typeof import('../src/LayerSurface').LayerChrome | undefined;
    const legend = () => chrome!.legend as ReactElement<{ onShowLandmarks(visible: boolean): void; region: Destination }>;
    await act(async () => root.render(createElement(LayerSurface.default, {
        entryScope: { regionKey: 'Wuling', subregionKey: 'WL_11' }, onSelectView() {},
        onChromeChange(next) { chrome = next; },
    })));
    const initial = loadRegionLandmark.mock.calls[0].arguments;
    assert.equal(initial[0].subregion, 'WL_11');
    assert.equal(initial[1].aborted, false);
    await act(async () => legend().props.onShowLandmarks(false));
    assert.equal(initial[1].aborted, true);

    const controls = chrome!.controls(false) as ReactElement<{ onSelectRegion(region: string, subregion: string): void }>;
    await act(async () => controls.props.onSelectRegion('Wuling', 'WL_12'));
    assert.equal(legend().props.region.subregion, 'WL_12');
    assert.equal(loadRegionLandmark.mock.callCount(), 1);

    await act(async () => legend().props.onShowLandmarks(true));
    assert.equal(loadRegionLandmark.mock.callCount(), 2);
    assert.equal(loadRegionLandmark.mock.calls[1].arguments[0].subregion, 'WL_12');
});
