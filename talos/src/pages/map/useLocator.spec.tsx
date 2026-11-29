import { act, cleanup, renderHook } from '@testing-library/react';
import L from 'leaflet';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import useRegion from '@/store/region';
import { saveEFTrackerConf, type PositionResponse } from '@/services/endfield';
import { setRegionSwitching } from '@/services/map/regionLifecycle';
import { deferred } from '../../../test-support/pages';
import { useLocator } from './useLocator';

const api = vi.hoisted(() => ({ getPosition: vi.fn(), openSocket: vi.fn() }));
vi.mock('@/services/endfield', async (original) => ({
    ...await original<typeof import('@/services/endfield')>(),
    getEFPosition: api.getPosition,
    openEFPositionSocket: api.openSocket,
}));

const locator = useLocatorStore.getState();
const region = useRegion.getState();
const auth = useAuthStore.getState();
const config = { enabled: true, baseUrl: 'skport', roleId: 'a', serverId: 1, locatorSync: true, centerOnPosition: false };
const packet = { mapId: ' MAP02 ', levelId: ' MAP02_LV010 ', isOnline: true, pos: { x: 12, y: 34, z: 56 } };
class Socket extends EventTarget {
    close = vi.fn();

    position(data: PositionResponse['data']) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'position', data }) }));
    }
}

beforeEach(() => {
    vi.resetAllMocks();
    useLocatorStore.setState(locator, true);
    saveEFTrackerConf(config);
    api.openSocket.mockImplementation(() => new Socket());
});
afterEach(() => {
    cleanup();
    localStorage.clear();
    useLocatorStore.setState(locator, true);
    useRegion.setState(region, true);
    useAuthStore.setState(auth, true);
    vi.restoreAllMocks();
});

it('publishes normalized telemetry for repeated valid packets and ignores invalid packets', async () => {
    api.getPosition.mockResolvedValue({ data: packet });
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    renderHook(() => useLocator(undefined, true));
    await act(() => Promise.resolve());
    const first = useLocatorStore.getState().lastPosition!;
    expect(first).toMatchObject({
        mapId: 'map02', levelId: 'map02_lv010', receivedAtMs: 100,
        gameX: 12, gameY: 34, gameZ: 56, regionKey: 'Wuling', subregionKey: 'WL_10',
    });
    const socket = api.openSocket.mock.results[0].value as Socket;
    act(() => {
        socket.position({ ...packet, isOnline: false });
        socket.position({ ...packet, pos: { ...packet.pos, z: Infinity } });
    });
    expect(useLocatorStore.getState().lastPosition).toBe(first);
    now.mockReturnValue(200);
    act(() => socket.position(packet));
    expect(useLocatorStore.getState().lastPosition).toEqual({ ...first, sequence: first.sequence + 1, receivedAtMs: 200 });
});

it('preserves detachment across renewed HTTP boots and clears telemetry on disable or owner reset', async () => {
    api.getPosition.mockResolvedValue({ data: packet });
    renderHook(() => useLocator(undefined, true));
    await act(() => Promise.resolve());
    const first = useLocatorStore.getState().lastPosition!;
    await act(() => {
        locator.setViewMode('detached');
        saveEFTrackerConf({ ...config, centerOnPosition: true });
        return Promise.resolve();
    });
    expect(api.getPosition).toHaveBeenCalledTimes(2);
    expect(useLocatorStore.getState()).toMatchObject({ viewMode: 'detached', lastPosition: { sequence: first.sequence + 1 } });

    const stale = deferred<{ data: PositionResponse['data'] }>();
    api.getPosition.mockReturnValue(stale.promise);
    const focus = { lat: -250, lng: 490, regionKey: 'Dijiang', subregionKey: null };
    act(() => {
        locator.setPendingPlanarFocus(focus);
        useAuthStore.setState({ sessionOwnerVersion: auth.sessionOwnerVersion + 1 });
    });
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, pendingPlanarFocus: null });
    act(() => {
        locator.setPendingPlanarFocus(focus);
        saveEFTrackerConf({ ...config, enabled: false });
    });
    await act(() => {
        stale.resolve({ data: packet });
        return stale.promise;
    });
    expect(useLocatorStore.getState()).toMatchObject({ viewMode: 'off', lastPosition: null, pendingPlanarFocus: null });
});

it('resumes 2D tracking when centering is enabled and follows walking updates after a drag', async () => {
    useRegion.setState({ currentRegionKey: 'Dijiang', currentSubregionKey: null });
    const base = { ...packet, mapId: 'base01', levelId: 'base01_lv001' };
    api.getPosition.mockResolvedValue({ data: base });
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 3);
    const panTo = vi.spyOn(map, 'panTo');
    const { unmount } = renderHook(() => useLocator(map));
    try {
        await act(() => Promise.resolve());
        act(() => {
            map.fire('moveend');
            map.fire('dragstart');
        });
        expect(useLocatorStore.getState().viewMode).toBe('detached');
        await act(() => {
            saveEFTrackerConf({ ...config, centerOnPosition: true });
            return Promise.resolve();
        });
        expect(useLocatorStore.getState().viewMode).toBe('tracking');
        panTo.mockClear();
        act(() => {
            map.fire('moveend');
            map.fire('dragstart');
            const socket = api.openSocket.mock.results.at(-1)!.value as Socket;
            socket.position({ ...base, pos: { ...base.pos, x: 120 } });
        });
        const { lat, lng } = useLocatorStore.getState().lastPosition!;
        expect(panTo).toHaveBeenCalledExactlyOnceWith(L.latLng(lat, lng), { animate: true, duration: 0.9 });
        expect(useLocatorStore.getState().viewMode).toBe('tracking');
    } finally {
        unmount();
        map.remove();
    }
});

it.each([true, false])('follows a 2D teleport through region and subregion camera resets (centering %s)', async (centerOnPosition) => {
    saveEFTrackerConf({ ...config, centerOnPosition });
    useRegion.setState({ currentRegionKey: 'Dijiang', currentSubregionKey: null });
    api.getPosition.mockResolvedValue({ data: { ...packet, mapId: 'base01', levelId: 'base01_lv001' } });
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 3);
    const flyTo = vi.spyOn(map, 'flyTo');
    const { unmount } = renderHook(() => useLocator(map));
    try {
        await act(() => Promise.resolve());
        act(() => { map.fire('moveend'); });
        flyTo.mockClear();
        act(() => {
            const socket = api.openSocket.mock.results[0].value as Socket;
            socket.position(packet);
        });
        expect(useRegion.getState()).toMatchObject({ currentRegionKey: 'Wuling', subregionSwitchRequest: 'WL_10' });
        act(() => {
            setRegionSwitching(map, true);
            map.setView([0, 0], 2, { animate: false });
            setRegionSwitching(map, false);
            map.fire('talos:regionSwitched', { regionId: 'Wuling' });
        });
        expect(flyTo).not.toHaveBeenCalled();
        act(() => {
            region.setCurrentSubregion('WL_10');
            map.setView([0, 0], 1, { animate: false });
            map.fire('talos:subregionSwitched', { subregionId: 'WL_10' });
            region.clearSubregionSwitchRequest();
        });
        const { lat, lng } = useLocatorStore.getState().lastPosition!;
        expect(flyTo).toHaveBeenCalledTimes(1);
        expect(map.getZoom()).toBe(3);
        expect(map.getCenter()).toEqual(L.latLng(lat, lng));
        expect(useLocatorStore.getState().viewMode).toBe('tracking');
    } finally {
        unmount();
        map.remove();
    }
});

it('consumes a pending Layers return after the planar region is ready while the next packet is delayed', async () => {
    const base = { ...packet, mapId: 'base01', levelId: 'base01_lv001' };
    api.getPosition.mockResolvedValueOnce({ data: base }).mockReturnValue(new Promise(() => {}));
    const host = document.createElement('div');
    const map = L.map(host, { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 0);
    const flyTo = vi.spyOn(map, 'flyTo').mockReturnValue(map);
    const { rerender, unmount } = renderHook(({ positionOnly }: { positionOnly: boolean }) =>
        useLocator(positionOnly ? undefined : map, positionOnly), { initialProps: { positionOnly: true } });
    try {
        await act(() => Promise.resolve());
        const { lat, lng } = useLocatorStore.getState().lastPosition!;
        setRegionSwitching(map, true);
        useRegion.setState({ currentRegionKey: 'Dijiang', currentSubregionKey: null, subregionSwitchRequest: null });
        locator.setPendingPlanarFocus({ lat, lng, regionKey: 'Dijiang', subregionKey: null });
        rerender({ positionOnly: false });
        expect(flyTo).not.toHaveBeenCalled();
        act(() => {
            setRegionSwitching(map, false);
            map.fire('talos:regionSwitched');
            map.fire('talos:regionSwitched');
        });
        expect(flyTo).toHaveBeenCalledExactlyOnceWith(L.latLng(lat, lng), 3, { animate: true, duration: 0.9 });
        expect(useLocatorStore.getState().pendingPlanarFocus).toBeNull();
    } finally {
        unmount();
        map.remove();
    }
});
