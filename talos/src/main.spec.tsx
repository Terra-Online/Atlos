import { act } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodePointIdToken } from '@/services/routing/pointToken';

const startup = vi.hoisted(() => {
    const resolved = () => Promise.resolve();
    return {
        render: vi.fn(), createRoot: vi.fn(), devtools: vi.fn(),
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
    parseUrlState: () => ({ pointToken: new URLSearchParams(window.location.search).get('x'), ...startup.state }),
}));
vi.mock('@/data/marker', () => ({ findMarkerById: startup.point, loadRegionMarkers: startup.markers, MARKER_TYPE_DICT: { tp_point: {} } }));
vi.mock('@/services/map/preload', () => ({ preloadMapTiles: startup.tiles }));
vi.mock('@/data/map', () => ({ REGION_DICT: { Wuling: { initialZoom: 2, subregions: ['WL_11'] } } }));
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
    const entry = vi.spyOn(await import('@/services/routing/entry'), 'applyMapEntry');
    let finishFont!: () => void;
    let finishMapFonts!: () => void;
    startup.font.mockImplementation(() => new Promise<void>((resolve) => { finishFont = resolve; }));
    startup.mapFonts.mockImplementation(() => new Promise<void>((resolve) => { finishMapFonts = resolve; }));
    await bootstrap();
    expect(entry).toHaveBeenCalledExactlyOnceWith(window.location);
    expect(entry).toHaveBeenCalledBefore(startup.region);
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

it('restores the saved region and Diorama from a plain map entry', async () => {
    localStorage.setItem('region-storage', JSON.stringify({
        state: { currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' }, version: 2,
    }));
    localStorage.setItem('atlos-layer-storage', JSON.stringify({
        state: { regionViews: { Wuling: 'layers' }, layerModes: { Wuling: 'dial' } }, version: 0,
    }));
    await bootstrap();
    expect(startup.render.mock.calls[0]?.[0].props.initialLayerScope).toEqual({
        regionKey: 'Wuling', subregionKey: 'WL_11', layerMode: 'dial',
    });
    expect(window.location.pathname).toBe('/layer/');
    expect(startup.tiles).not.toHaveBeenCalled();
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
