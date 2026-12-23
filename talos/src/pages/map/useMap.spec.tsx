import { renderHook } from '@testing-library/react';
import L from 'leaflet';
import { expect, it, vi } from 'vitest';
import { useMap } from './useMap';
import * as visual from './visual';
import useRegion from '@/store/region';
import useViewState from '@/store/viewState';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { MarkerLayer } from '@/services/map/core/marker/markerLayer';
import { SmoothTileLayer } from '@/services/map/core/smoothTileLayer';

it('admits only destination tiles on the first region switch and still highlights the subregion', () => {
    const host = document.createElement('div');
    Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    document.body.append(host);
    const element = { current: host };
    const region = useRegion.getState(), views = useViewState.getState(), prefs = useUiPrefsStore.getState();
    const tile = vi.spyOn(SmoothTileLayer.prototype, 'createTile');
    const highlight = vi.spyOn(visual, 'createHighlight').mockReturnValue(null);
    vi.spyOn(MarkerLayer.prototype, 'changeRegion').mockResolvedValue();
    useRegion.setState({ currentRegionKey: 'Valley_4', currentSubregionKey: 'VL_1', subregionSwitchRequest: 'VL_1' });
    useViewState.setState({ viewStates: { Valley_4: { lat: -600, lng: 300, zoom: 3 } } });
    useUiPrefsStore.setState({ triggerBoundary: false });
    const hook = renderHook(() => useMap(element));
    try {
        expect(new Set(tile.mock.calls.map(([coords]) => coords.z))).toEqual(new Set([1]));
        expect(hook.result.current.map?.getCenter()).toEqual(L.latLng(-612.5, 400));
        expect(highlight).toHaveBeenCalledOnce();
        expect(useRegion.getState().subregionSwitchRequest).toBeNull();
    } finally {
        hook.unmount();
        host.remove();
        vi.restoreAllMocks();
        useRegion.setState(region, true);
        useViewState.setState(views, true);
        useUiPrefsStore.setState(prefs, true);
    }
});
