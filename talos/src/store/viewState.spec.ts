import { afterEach, beforeEach, expect, it } from 'vitest';
import { useUiPrefsStore } from './uiPrefs';
import useViewState, { type LayerSnapshot, type WorldView } from './viewState';

const storageKey = 'map-view-states';
const camera = { eye: [-800, 700, -600] as [number, number, number],
    target: [-1200, 230, -800] as [number, number, number], height: 180 };
const saved: LayerSnapshot = {
    regionKey: 'Wuling', subregionKey: 'WL_2', level: 'indie_dg005',
    view: { ...camera, floor: null },
};

beforeEach(() => {
    localStorage.removeItem(storageKey);
    useUiPrefsStore.setState({ prefsViewStateEnabled: true });
    useViewState.getState().clearAllViewStates();
});

afterEach(() => {
    useUiPrefsStore.setState({ prefsViewStateEnabled: true });
    useViewState.getState().clearAllViewStates();
    localStorage.removeItem(storageKey);
});

it('restores the latest Layers scene and camera while retaining the planar view', async () => {
    const planar = { lat: -1110, lng: 530, zoom: 2 };
    useViewState.setState({ viewStates: { Wuling: planar } });
    useViewState.getState().saveLayerView(saved);
    const persisted = localStorage.getItem(storageKey)!;
    useViewState.getState().clearAllViewStates();
    localStorage.setItem(storageKey, persisted);
    await useViewState.persist.rehydrate();
    expect(useViewState.getState().getLayerView()).toEqual(saved);
    expect(useViewState.getState().getViewState('Wuling')).toEqual(planar);
    expect(useViewState.getState().getLayerView('WL_1')).toBeUndefined();
});

it('honors the existing map-view preference and discards malformed camera data', async () => {
    useUiPrefsStore.setState({ prefsViewStateEnabled: false });
    useViewState.getState().saveLayerView(saved);
    expect(useViewState.getState().getLayerView()).toBeUndefined();
    useUiPrefsStore.setState({ prefsViewStateEnabled: true });
    expect(useViewState.getState().getLayerView()).toBeUndefined();

    localStorage.setItem(storageKey, JSON.stringify({ state: {
        layerViews: { WL_2: { ...saved, view: { ...saved.view, height: 0 } } }, lastLayerSubregion: 'WL_2',
    }, version: 0 }));
    await useViewState.persist.rehydrate();
    expect(useViewState.getState().getLayerView()).toBeUndefined();
});

it('keeps the regional Layers snapshot scoped to the requested region', () => {
    const valley: LayerSnapshot = { ...saved, regionKey: 'Valley_4', subregionKey: 'VL_5', level: 'map01_lv005' };
    useViewState.getState().saveLayerView(saved);
    useViewState.getState().saveLayerView(valley);
    expect(useViewState.getState().getRegionLayerView('Wuling')).toEqual(saved);
    expect(useViewState.getState().getRegionLayerView('Valley_4')).toEqual(valley);
    expect(useViewState.getState().getRegionLayerView('Weekraid_1')).toBeUndefined();
});

it.each([
    ['WL_2', 'map02_lv002', 'indie_dg005'],
    ['WL_4', 'map02_lv004', 'indie_dg007'],
])('migrates %s and retains both level cameras across visits', async (subregionKey, outdoorLevel, indoorLevel) => {
    const interior = { ...saved, subregionKey, level: indoorLevel, view: { ...saved.view, floor: 1 } };
    const exterior = { ...saved, subregionKey, level: outdoorLevel };
    const other = { ...saved, subregionKey: 'WL_11', level: 'map02_lv011' };
    localStorage.setItem(storageKey, JSON.stringify({ state: {
        layerViews: { [subregionKey]: interior, WL_11: other }, lastLayerSubregion: subregionKey,
    }, version: 0 }));
    await useViewState.persist.rehydrate();
    const { getLayerView, getLayerLevelView, getRegionLayerView, saveLayerView } = useViewState.getState();
    expect(getLayerView()).toEqual(interior);
    expect(getRegionLayerView('Wuling')).toEqual(interior);
    saveLayerView(exterior);
    await useViewState.persist.rehydrate();
    expect(getLayerLevelView(indoorLevel)).toEqual(interior);
    expect(getLayerLevelView(outdoorLevel)).toEqual(exterior);
    expect(getLayerView(subregionKey)).toEqual(exterior);
    saveLayerView(interior);
    expect(getLayerView(subregionKey)).toEqual(interior);
    expect(getLayerView()).toEqual(interior);
    useUiPrefsStore.setState({ prefsViewStateEnabled: false });
    saveLayerView({ ...exterior, view: { ...exterior.view, floor: 3 } });
    expect(getLayerLevelView(outdoorLevel)).toBeUndefined();
    expect(getRegionLayerView('Wuling')).toBeUndefined();
    useUiPrefsStore.setState({ prefsViewStateEnabled: true });
    expect(getLayerLevelView(outdoorLevel)).toEqual(exterior);
});

it.each([undefined, 1])('retains the tower frame version (%s) from level-keyed storage', async (cameraFrameVersion) => {
    const tower = { ...saved, subregionKey: 'WL_4', level: 'indie_dg007',
        view: { ...saved.view, floor: 1, cameraFrameVersion } };
    localStorage.setItem(storageKey, JSON.stringify({ state: {
        layerViews: { [tower.level]: tower, [saved.level]: saved }, lastLayerLevel: tower.level,
    }, version: 0 }));
    await useViewState.persist.rehydrate();
    expect(useViewState.getState().getLayerView()).toEqual(tower);
    expect(useViewState.getState().getLayerLevelView(saved.level)).toEqual(saved);
});

it('rehydrates distinct camera poses by region and overview mode and clears them together', async () => {
    const mesh = { target: camera.target, zoom: 1.2 };
    const dial = { center: [163, -89] as [number, number], size: 600, orbitPitch: -12, orbitYaw: 20 };
    const { saveWorldView, getWorldView, getDialView, clearAllViewStates } = useViewState.getState();
    saveWorldView('Valley_4', mesh);
    saveWorldView('Valley_4', dial);
    saveWorldView('Wuling', { ...mesh, zoom: 2.5 });
    const persisted = localStorage.getItem(storageKey)!;
    clearAllViewStates();
    localStorage.setItem(storageKey, persisted);
    await useViewState.persist.rehydrate();
    expect(getWorldView('Valley_4')).toEqual(mesh);
    expect(getWorldView('Wuling')).toEqual({ ...mesh, zoom: 2.5 });
    expect(getDialView('Valley_4')).toEqual(dial);
    expect(getDialView('Wuling')).toBeUndefined();
    clearAllViewStates();
    expect(useViewState.getState()).toMatchObject({ worldViews: {}, dialViews: {} });
});

it('rejects invalid overview poses and gates reads and writes on the view preference', async () => {
    const mesh = { target: camera.target, zoom: 1.2 };
    localStorage.setItem(storageKey, JSON.stringify({ state: {
        worldViews: { 'Valley_4:mesh': mesh, 'Wuling:mesh': { ...mesh, zoom: 0 } },
        dialViews: { 'Wuling:dial': { center: [1, 2, 3], size: 200, orbitPitch: 5, orbitYaw: 8 } },
    }, version: 0 }));
    await useViewState.persist.rehydrate();
    const { getWorldView, getDialView, saveWorldView } = useViewState.getState();
    expect(getWorldView('Wuling')).toBeUndefined();
    expect(getDialView('Wuling')).toBeUndefined();
    useUiPrefsStore.setState({ prefsViewStateEnabled: false });
    expect(getWorldView('Valley_4')).toBeUndefined();
    saveWorldView('Valley_4', { ...mesh, zoom: 2 });
    useUiPrefsStore.setState({ prefsViewStateEnabled: true });
    expect(getWorldView('Valley_4')).toEqual(mesh);
});

it('rehydrates version 2 Terrain cameras alongside legacy zoom-only views', async () => {
    const legacy: WorldView = { target: [0, 0, 0], zoom: 1.4 };
    const oriented: WorldView = { ...legacy, eye: [100, 180, 220], height: 240, version: 2 };
    localStorage.setItem(storageKey, JSON.stringify({ state: {
        worldViews: { 'Valley_4:mesh': legacy, 'Wuling:mesh': oriented },
    }, version: 0 }));
    await useViewState.persist.rehydrate();
    const { getWorldView, saveWorldView } = useViewState.getState();
    expect(getWorldView('Valley_4')).toEqual(legacy);
    expect(getWorldView('Wuling')).toEqual(oriented);
    saveWorldView('Wuling', { ...oriented, eye: oriented.target });
    saveWorldView('Wuling', { ...oriented, height: -1 });
    expect(getWorldView('Wuling')).toEqual(oriented);
});
