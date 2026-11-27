import { afterEach, beforeEach, expect, it } from 'vitest';
import { useUiPrefsStore } from './uiPrefs';
import useViewState, { type LayerSnapshot } from './viewState';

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
