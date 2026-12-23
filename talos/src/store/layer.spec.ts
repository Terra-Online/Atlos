import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveLayerMode, resolveRegionView, useLayerStore } from './layer';
import useRegion from './region';

const storageKey = 'atlos-layer-storage';
beforeEach(() => {
    useRegion.getState().setCurrentRegion('Valley_4');
    useLayerStore.setState({ regionViews: {}, layerModes: {}, currentLayer: 'M', satellite: false });
});
afterEach(() => localStorage.removeItem(storageKey));

it('remembers each region independently across fallback and reload', async () => {
    const { setRegionView, setLayerMode } = useLayerStore.getState();
    setRegionView('Valley_4', 'layers');
    setLayerMode('Valley_4', 'dial');
    expect(resolveRegionView('Wuling', 'layers')).toBe('layers');
    setRegionView('Wuling', 'layers');
    setLayerMode('Wuling', 'mesh');
    expect(resolveRegionView('Dijiang', 'layers')).toBe('layers');
    expect(resolveRegionView('unknown-region', 'layers')).toBe('map');
    setRegionView('Dijiang', 'satellite');
    expect(useLayerStore.getState().satellite).toBe(true);
    expect(resolveRegionView('Weekraid_1', 'satellite')).toBe('satellite');
    setRegionView('Weekraid_1', 'satellite');
    expect(useLayerStore.getState().satellite).toBe(true);
    expect(resolveRegionView('unknown-region', 'satellite')).toBe('map');
    setRegionView('unknown-region', 'satellite');
    expect(useLayerStore.getState().satellite).toBe(false);

    const stored = localStorage.getItem(storageKey)!;
    useLayerStore.setState({ regionViews: {}, layerModes: {} });
    localStorage.setItem(storageKey, stored);
    await useLayerStore.persist.rehydrate();
    expect(resolveRegionView('Valley_4', 'map')).toBe('layers');
    expect(resolveLayerMode('Valley_4')).toBe('dial');
    expect(resolveRegionView('Wuling', 'map')).toBe('layers');
    expect(resolveLayerMode('Wuling')).toBe('mesh');
    expect(resolveRegionView('Dijiang', 'layers')).toBe('satellite');
    expect(resolveRegionView('Weekraid_1', 'layers')).toBe('satellite');
    expect(resolveRegionView('unknown-region', 'layers')).toBe('map');

    setRegionView('Valley_4', 'map', false);
    expect(resolveRegionView('Valley_4', 'map')).toBe('layers');
    expect(resolveLayerMode('Valley_4', 'region')).toBe('region');
    expect(resolveLayerMode('Valley_4')).toBe('dial');
});

it('migrates the legacy satellite flag and ignores invalid stored values', async () => {
    localStorage.setItem(storageKey, JSON.stringify({
        state: { satellite: true, currentLayer: 'M', layerModes: { Valley_4: 'broken' } }, version: 0,
    }));
    await useLayerStore.persist.rehydrate();
    expect(resolveRegionView('Valley_4', 'map')).toBe('satellite');
    expect(resolveRegionView('Dijiang', 'map')).toBe('map');
    expect(resolveLayerMode('Valley_4')).toBe('region');
});
