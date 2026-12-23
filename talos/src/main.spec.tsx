import { act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MapScope } from '@/services/routing/mapView';
import { encodePointIdToken } from '@/services/routing/pointToken';

declare const jsdom: { reconfigure(options: { url: string }): void };

const startup = vi.hoisted(() => {
    const resolved = () => Promise.resolve();
    return {
        render: vi.fn<(view: ReactElement<{ initialLayerScope?: MapScope }>) => void>(), createRoot: vi.fn(), devtools: vi.fn(),
        region: vi.fn(() => Promise.resolve('Wuling')),
        apply: vi.fn(resolved), prepare: vi.fn(resolved), font: vi.fn(resolved), mapFonts: vi.fn((_region: string) => Promise.resolve()),
        markers: vi.fn((_region: string) => Promise.resolve([])), tiles: vi.fn(),
        point: vi.fn<(id: string) => Promise<{ id: string; subregId: string } | undefined>>(),
        state: {} as { pointId?: string; pointToken?: string; typeKey?: string; regionKey?: string; coordinate?: [number, number]; zoom?: number },
        initial: undefined as { kind: string; regionId: string; view: { lat: number; lng: number; zoom: number } } | undefined,
    };
});
vi.mock('react-dom/client', () => ({ createRoot: startup.createRoot }));
vi.mock('./pages/MapPage', () => ({ default: () => null }));
vi.mock('./locale/fontLoader.ts', () => ({ fontLoader: startup.font }));
vi.mock('@/locale', () => ({ i18nInitPromise: Promise.resolve(), preloadMapFonts: startup.mapFonts }));
vi.mock('@/devtools/loadDevTool', () => ({ loadDevTools: startup.devtools }));
vi.mock('@/services/routing', () => ({
    applyUrlParams: startup.apply, resolveInitialRegion: startup.region,
    parseUrlState: () => {
        const params = new URLSearchParams(window.location.search);
        return { pointToken: params.get('x') ?? params.get('pt'), ...startup.state };
    },
}));
vi.mock('@/data/marker', () => ({ findMarkerById: startup.point, loadRegionMarkers: startup.markers, MARKER_TYPE_DICT: { tp_point: {} } }));
vi.mock('@/services/map/preload', () => ({ preloadMapTiles: startup.tiles }));
vi.mock('@/data/map', () => ({ SUBREGION_DICT: { VL_5: { name: 'OP' }, WL_11: { name: 'OD', bounds: [[0, 0], [64, 128]] } }, REGION_DICT: {
    Valley_4: { initialZoom: 2, subregions: ['VL_5'] },
    Wuling: { coordZoom: 2, initialZoom: 2, subregions: ['WL_11'] },
} }));
vi.mock('@/services/map/navigation', () => ({ prepareInitialNavigation: startup.prepare, getInitialNavigationView: () => startup.initial }));

let root: HTMLElement;
beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    localStorage.clear();
    startup.createRoot.mockReturnValue({ render: startup.render });
    startup.font.mockImplementation(() => Promise.resolve());
    startup.mapFonts.mockImplementation(() => Promise.resolve());
    startup.prepare.mockImplementation(() => Promise.resolve());
    startup.point.mockResolvedValue(undefined);
    startup.state = {};
    startup.initial = undefined;
    root = document.createElement('div');
    root.id = 'root';
    document.body.append(root);
});
afterEach(() => { root.remove(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });
const bootstrap = async () => { await act(async () => { await import('./main'); await vi.dynamicImportSettled(); }); };

it('starts region resources early and waits for navigation and both font gates before mounting', async () => {
    let finishFont!: () => void;
    let finishMapFonts!: () => void;
    startup.font.mockImplementation(() => new Promise<void>((resolve) => { finishFont = resolve; }));
    startup.mapFonts.mockImplementation(() => new Promise<void>((resolve) => { finishMapFonts = resolve; }));
    await bootstrap();
    expect(startup.region).toHaveBeenCalledBefore(startup.apply);
    expect(startup.markers).toHaveBeenCalledWith('Wuling');
    expect(startup.tiles).toHaveBeenCalledWith('Wuling', undefined);
    expect(startup.apply).toHaveBeenCalledBefore(startup.prepare);
    expect(startup.prepare).toHaveBeenCalledBefore(startup.font);
    expect(startup.mapFonts).not.toHaveBeenCalled();
    expect(startup.render).not.toHaveBeenCalled();
    await act(async () => { finishFont(); await Promise.resolve(); });
    expect(startup.mapFonts).toHaveBeenCalledWith('Wuling');
    expect(startup.render).not.toHaveBeenCalled();
    await act(async () => { finishMapFonts(); await Promise.resolve(); });
    expect(startup.createRoot).toHaveBeenCalledExactlyOnceWith(root);
    expect(startup.render).toHaveBeenCalledOnce();
    expect(startup.devtools).toHaveBeenCalledOnce();
});

it('preloads only a resolved shared point view, rather than the default region view', async () => {
    startup.state = { pointToken: 'token' };
    startup.initial = { kind: 'point', regionId: 'Wuling', view: { lat: 10, lng: 20, zoom: 4 } };
    await bootstrap();
    expect(startup.tiles).toHaveBeenCalledExactlyOnceWith('Wuling', startup.initial.view);
    expect(startup.render).toHaveBeenCalledOnce();
});

it('restores a point preview from history on a clean Layers URL', async () => {
    const scope = { regionKey: 'Wuling', subregionKey: 'WL_11', pointId: '123' };
    window.history.replaceState({ atlosMap: { view: 'layers', scope } }, '', '/layer/');
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual(scope);
    expect(startup.tiles).not.toHaveBeenCalled();
});

it('opens the planar home and keeps the saved Diorama preference and camera', async () => {
    const camera = { center: [1, 2], size: 3, orbitPitch: 0.5, orbitYaw: 1 };
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' }, version: 2,
    }));
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    localStorage.setItem('map-view-states', JSON.stringify({
        state: { dialViews: { 'Wuling:dial': camera } }, version: 0,
    }));
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    expect(window.location.pathname).toBe('/');
    expect(startup.tiles).toHaveBeenCalledExactlyOnceWith('Wuling', undefined);
    const { useLayerStore } = await import('@/store/layer');
    const { default: useViewState } = await import('@/store/viewState');
    expect(useLayerStore.getState()).toMatchObject({
        satellite: false, regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' },
    });
    expect(useViewState.getState().getDialView('Wuling')).toEqual(camera);
});

it.each(['layers', 'satellite'])('discards stale %s history and its scope on the planar home', async (view) => {
    const scope = { regionKey: 'Wuling', subregionKey: 'WL_11' };
    window.history.replaceState({ atlosMap: { view, scope } }, '', '/');
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    expect(window.location.pathname).toBe('/');
    expect(window.history.state).toMatchObject({
        atlosMap: { view: 'map', scope: { regionKey: 'Valley_4', subregionKey: null } },
    });
    expect(startup.tiles).toHaveBeenCalledOnce();
});

it('restores planar location context from history on the home URL', async () => {
    const scope = { regionKey: 'Wuling', subregionKey: 'WL_11' };
    window.history.replaceState({ atlosMap: { view: 'map', scope } }, '', '/');
    await bootstrap();
    const { default: useRegion } = await import('@/store/region');
    expect(useRegion.getState()).toMatchObject({ currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' });
    expect(window.history.state).toMatchObject({ atlosMap: { view: 'map', scope } });
    expect(window.location.pathname).toBe('/');
});

it.each([false, true])('warms planar tiles with a persisted satellite flag (saved regional view: %s)', async (saved) => {
    const regionViews = saved ? { Valley_4: 'satellite' } : {};
    localStorage.setItem('atlos-layer-storage', JSON.stringify({ state: { satellite: true, regionViews }, version: 0 }));
    const { useLayerStore } = await import('@/store/layer');
    let satelliteAtWarmup: boolean | undefined;
    startup.region.mockResolvedValueOnce('Valley_4');
    startup.tiles.mockImplementationOnce(() => { satelliteAtWarmup = useLayerStore.getState().satellite; });
    await bootstrap();
    expect(startup.tiles).toHaveBeenCalledExactlyOnceWith('Valley_4', undefined);
    expect(satelliteAtWarmup).toBe(false);
    expect(window.location.pathname).toBe('/');
    expect(useLayerStore.getState().satellite).toBe(false);
    expect(useLayerStore.getState().regionViews).toEqual(regionViews);
});

it('opens /r/WL/ as the planar map when that region remembers Layers', async () => {
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    window.history.replaceState(null, '', '/r/WL/');
    await bootstrap();
    expect(window.location.pathname).toBe('/r/WL/');
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    expect(window.history.state).toMatchObject({
        atlosMap: { view: 'map', scope: { regionKey: 'Wuling' } },
    });
});

it('keeps /r/WL/ in the address bar after startup', async () => {
    window.history.replaceState(null, '', '/r/WL/');
    await bootstrap();
    expect(window.location.pathname).toBe('/r/WL/');
    expect(window.history.state).toMatchObject({
        atlosMap: { view: 'map', scope: { regionKey: 'Wuling', subregionKey: null } },
    });
});

it('opens a region-only home link in the planar map even when the target remembers Layers', async () => {
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    window.history.replaceState(null, '', '/?r=WL&s=OD');
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    expect(window.location.pathname + window.location.search).toBe('/');
    expect(window.history.state).toMatchObject({
        atlosMap: { view: 'map', scope: { regionKey: 'Wuling', subregionKey: 'WL_11' } },
    });
    const { useLayerStore } = await import('@/store/layer');
    expect(useLayerStore.getState().regionViews).toEqual({ Wuling: 'layers' });
});

it.each(['/layer', '/layer/', '/?view=layers', '/?mv=layers'])('restores Diorama from explicit Layers entry %s', async (url) => {
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' }, version: 2,
    }));
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'map' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    window.history.replaceState(null, '', url);
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual({
        regionKey: 'Wuling', subregionKey: 'WL_11', layerMode: 'dial',
    });
    expect(window.location.pathname + window.location.search).toBe('/layer/');
    expect(startup.tiles).not.toHaveBeenCalled();
});

it('restores a point preview from history at the dedicated Layers host root', async () => {
    const previousUrl = window.location.href;
    jsdom.reconfigure({ url: 'https://layer.opendfieldmap.org/' });
    try {
        const scope = { regionKey: 'Wuling', subregionKey: 'WL_11', pointId: '123' };
        window.history.replaceState({ atlosMap: { view: 'layers', scope } }, '', '/');
        await bootstrap();
        expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual(scope);
        expect(window.location.pathname).toBe('/layer/');
        expect(startup.tiles).not.toHaveBeenCalled();
    } finally {
        jsdom.reconfigure({ url: previousUrl });
    }
});

it('uses Layers at the standalone app root', async () => {
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' }, version: 2,
    }));
    await act(async () => { await import('../apps/layers/src/main'); await vi.dynamicImportSettled(); });
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual({ regionKey: 'Wuling', subregionKey: 'WL_11' });
    expect(window.location.pathname).toBe('/layer/');
    expect(startup.tiles).not.toHaveBeenCalled();
});

it.each(['/satellite/', '/?view=satellite'])('preserves explicit satellite entry %s', async (url) => {
    startup.region.mockResolvedValueOnce('Valley_4');
    window.history.replaceState(null, '', url);
    await bootstrap();
    const { useLayerStore } = await import('@/store/layer');
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    expect(window.location.pathname + window.location.search).toBe('/satellite/');
    expect(useLayerStore.getState()).toMatchObject({ satellite: true, regionViews: { Valley_4: 'satellite' } });
});

it('restores a remembered satellite scope without queuing subregion navigation', async () => {
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' }, version: 2,
    }));
    const scope = { regionKey: 'Wuling', subregionKey: 'WL_11' };
    window.history.replaceState({ atlosMap: { view: 'satellite', scope } }, '', '/satellite/');
    await bootstrap();
    const { default: useRegion } = await import('@/store/region');
    expect(useRegion.getState()).toMatchObject({
        currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11', subregionSwitchRequest: null,
    });
    expect(startup.tiles).toHaveBeenCalledExactlyOnceWith('Wuling', undefined);
    expect(window.history.state).toEqual(expect.objectContaining({ atlosMap: { view: 'satellite', scope } }));
});

it('queues subregion navigation for an explicit satellite destination', async () => {
    window.history.replaceState(null, '', '/satellite/?s=OD');
    await bootstrap();
    const { default: useRegion } = await import('@/store/region');
    expect(useRegion.getState()).toMatchObject({
        currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11', subregionSwitchRequest: 'WL_11',
    });
    expect(startup.tiles).toHaveBeenCalledExactlyOnceWith('Wuling', { lng: 8, lat: -16, zoom: 1 });
});

it('lets an explicit planar view override the saved Layers surface', async () => {
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'mesh' } }, version: 0,
    }));
    window.history.replaceState(null, '', '/layer/?mv=map&r=WL');
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('');
    const { useLayerStore } = await import('@/store/layer');
    expect(useLayerStore.getState()).toMatchObject({
        satellite: false, regionViews: { Wuling: 'map' }, layerModes: { Wuling: 'mesh' },
    });
});

it('keeps the saved planar floor on a plain entry for a region with a saved map mode', async () => {
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: null }, version: 2,
    }));
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { currentLayer: 'L1', regionViews: { Wuling: 'map' } }, version: 0,
    }));
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    const { useLayerStore } = await import('@/store/layer');
    expect(useLayerStore.getState()).toMatchObject({ currentLayer: 'L1', satellite: false });
});

it('keeps a standalone Layers point shareable after resolving its subregion', async () => {
    const previousUrl = window.location.href;
    const id = '1234';
    const token = encodePointIdToken(id);
    if (!token) throw new Error('Invalid test point');
    jsdom.reconfigure({ url: `https://layer.opendfieldmap.org/${token}/` });
    try {
        startup.state = { pointToken: token };
        startup.point.mockResolvedValueOnce({ id, subregId: 'VL_5' });
        await bootstrap();
        const scope = { regionKey: 'Valley_4', subregionKey: 'VL_5', pointId: id };
        expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual(scope);
        expect(window.history.state).toMatchObject({ atlosMap: { view: 'layers', scope } });
        expect(window.location.href).toBe(`https://layer.opendfieldmap.org/${token}`);
        expect(startup.tiles).not.toHaveBeenCalled();
    } finally {
        jsdom.reconfigure({ url: previousUrl });
    }
});

it('uses a token link to open its exact Layers region even with a saved overview', async () => {
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    const id = '1234';
    startup.point.mockResolvedValueOnce({ id, subregId: 'WL_11' });
    window.history.replaceState(null, '', '/layer/?pt=' + encodePointIdToken(id));
    await bootstrap();
    expect(startup.point).toHaveBeenCalledExactlyOnceWith(id);
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual({
        regionKey: 'Wuling', subregionKey: 'WL_11', pointId: id,
    });
    expect(window.location.search).toBe('');
    const { useLayerStore } = await import('@/store/layer');
    expect(useLayerStore.getState()).toMatchObject({
        regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' },
    });
});

it('preserves saved Layers overview mode when opening a planar shared point link', async () => {
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' }, version: 2,
    }));
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    startup.state = { pointToken: 'token' };
    startup.initial = { kind: 'point', regionId: 'Wuling', view: { lat: 10, lng: 20, zoom: 4 } };
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toBeUndefined();
    const { useLayerStore } = await import('@/store/layer');
    expect(useLayerStore.getState()).toMatchObject({
        regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' },
    });
});

it('honors coordinate URLs and continues after recoverable navigation or map-font failures', async () => {
    startup.state = { regionKey: 'Wuling', coordinate: [10, 20], zoom: 4 };
    startup.prepare.mockRejectedValueOnce(new Error('Missing shared point'));
    startup.mapFonts.mockRejectedValueOnce(new Error('Font offline'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await bootstrap();
    expect(startup.tiles).toHaveBeenCalledExactlyOnceWith('Wuling', { lat: 10, lng: 20, zoom: 4 });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(startup.render).toHaveBeenCalledOnce();
});
