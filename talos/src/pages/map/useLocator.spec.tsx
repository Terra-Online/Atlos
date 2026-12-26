import { act, cleanup, renderHook } from '@testing-library/react';
import L from 'leaflet';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import useRegion from '@/store/region';
import { EFBackendError, LOCATOR_CONFIG_KEY, readEFTrackerConf, saveEFTrackerConf,
    type EFBindingSummary, type EFPositionEnvelope, type PositionResponse } from '@/services/endfield';
import { BACKEND_CACHE_KEY, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { openOemAuthModal } from '@/component/shared/account/authEvents';
import { enableSession } from '@/pages/locator/session';
import { setRegionSwitching } from '@/services/map/regionLifecycle';
import { deferred } from '../../../test-support/pages';
import { bindPlanarLocator } from './planarLocator';
import { useLocator } from './useLocator';

const api = vi.hoisted(() => ({ getPosition: vi.fn<typeof import('@/services/endfield').getEFPosition>(), openSocket: vi.fn(), freshStatus: vi.fn(), status: vi.fn() }));
vi.mock('@/services/endfield', async (original) => ({
    ...await original<typeof import('@/services/endfield')>(),
    getEFPosition: api.getPosition,
    openEFPositionSocket: api.openSocket,
    getEFBindingStatusFresh: api.freshStatus,
    getEFBindingStatus: api.status,
}));
vi.mock('@/component/shared/account/authEvents', () => ({ openOemAuthModal: vi.fn() }));

const locator = useLocatorStore.getState();
const region = useRegion.getState();
const auth = useAuthStore.getState();
const config = { enabled: true, baseUrl: 'skport', roleId: 'a', serverId: 1, bindingVersion: 1, locatorSync: true, centerOnPosition: false };
const active: EFBindingSummary = { bound: true, enabled: true, provider: 'skport', roleId: 'a', serverId: 1, bindingVersion: 1 };
const other: EFBindingSummary = { ...active, provider: 'skland', roleId: 'b', bindingVersion: 2 };
const otherConfig = { ...config, baseUrl: 'skland', roleId: 'b', bindingVersion: 2 };
const packet = { mapId: ' MAP02 ', levelId: ' MAP02_LV010 ', isOnline: true, pos: { x: 12, y: 34, z: 56 } };
const snapshot = (data: PositionResponse['data'] = packet, binding = active, socketTicket = 'ticket-a'): EFPositionEnvelope =>
    ({ data, binding, socketTicket });
const lastPositionRequest = () => {
    const { signal, ...parameters } = api.getPosition.mock.lastCall?.[0] ?? {};
    expect(signal).toBeInstanceOf(AbortSignal);
    return parameters;
};
class Socket extends EventTarget {
    close = vi.fn();

    position(data: PositionResponse['data'], binding?: EFBindingSummary) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'position', data, binding }) }));
    }

    fail(error: { status: number; code: string }) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', error }) }));
    }
}

beforeEach(() => {
    vi.resetAllMocks();
    useLocatorStore.setState(locator, true);
    useAuthStore.setState({ sessionUser: { uid: 'fixture', nickname: 'Fixture' } });
    saveEFTrackerConf(config);
    api.openSocket.mockImplementation(() => new Socket());
});
afterEach(() => {
    cleanup();
    localStorage.clear();
    useLocatorStore.setState(locator, true);
    useRegion.setState(region, true);
    useAuthStore.setState(auth, true);
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it.each(['HTTP', 'WebSocket'])('shows the game login prompt for a 19001 %s error', async (transport) => {
    const error = {
        status: 401,
        code: 'ENDFIELD_POSITION_UNAVAILABLE',
        message: 'Player is not currently logged into the game or position is unavailable.',
        details: { upstreamCode: 19001, upstreamStatus: 200 },
    };
    if (transport === 'HTTP') {
        api.getPosition.mockRejectedValue(new EFBackendError(error.message, error));
    } else {
        api.getPosition.mockResolvedValue(snapshot());
    }

    renderHook(() => useLocator(undefined, true));
    expect(useLocatorStore.getState().bannerKey).toBe('locator.status.connecting');
    await act(() => Promise.resolve());

    if (transport === 'WebSocket') {
        const socket = api.openSocket.mock.results[0].value as Socket;
        act(() => {
            socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', error }) }));
        });
    }

    expect(useLocatorStore.getState()).toMatchObject({ bannerKey: 'locator.errors.19001', viewMode: 'off' });
    expect(readEFTrackerConf()).toMatchObject({ enabled: false, locatorSync: false });
});

it.each([
    ['ENDFIELD_POSITION_UNAVAILABLE', 1006, 'locator.errors.19001'],
    ['ENDFIELD_CREDENTIAL_REJECTED', 10000, 'locator.errors.10000'],
] as const)('stops repeated %s without logging the site user out', async (code, upstreamCode, bannerKey) => {
    vi.useFakeTimers();
    api.getPosition.mockRejectedValue(new EFBackendError('unavailable', { status: 401, code, details: { upstreamCode } }));
    renderHook(() => useLocator(undefined, true));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(api.getPosition).toHaveBeenCalledTimes(4);
    expect(api.openSocket).not.toHaveBeenCalled();
    expect(openOemAuthModal).not.toHaveBeenCalled();
    expect(readEFTrackerConf()?.enabled).toBe(false);
    expect(useLocatorStore.getState()).toMatchObject({ viewMode: 'off', bannerKey });
    expect(useAuthStore.getState().sessionUser?.uid).toBe('fixture');
});

it('resets the unavailable budget on a valid position and cancels retries when stopped', async () => {
    vi.useFakeTimers();
    const failure = new EFBackendError('unknown', { status: 401, code: 'ENDFIELD_POSITION_UNAVAILABLE' });
    api.getPosition.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(snapshot()).mockRejectedValue(failure);
    const view = renderHook(() => useLocator(undefined, true));
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(api.getPosition).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(10_001));
    expect(api.getPosition).toHaveBeenCalledTimes(3);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    const socket = api.openSocket.mock.results[0].value as Socket;
    act(() => { socket.dispatchEvent(new CloseEvent('close', { code: 1008 })); });
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(api.getPosition).toHaveBeenCalledTimes(6);
    expect(readEFTrackerConf()?.enabled).toBe(true);
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.getPosition).toHaveBeenCalledTimes(6);
});

it('counts rejected socket reconnects until a position actually arrives', async () => {
    vi.useFakeTimers();
    api.getPosition.mockResolvedValue(snapshot());
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    for (const [index, delay] of [1000, 2000, 4000, 60_000].entries()) {
        const socket = api.openSocket.mock.results[index].value as Socket;
        act(() => {
            socket.fail({ status: 401, code: 'ENDFIELD_POSITION_UNAVAILABLE' });
            socket.dispatchEvent(new CloseEvent('close', { code: 1000 }));
        });
        await act(() => vi.advanceTimersByTimeAsync(delay));
    }
    expect(api.openSocket).toHaveBeenCalledTimes(4);
    expect(readEFTrackerConf()?.enabled).toBe(false);
});

it('backs off transport failures but reconnects after a long outage', async () => {
    vi.useFakeTimers();
    const failure = new EFBackendError('upstream', { status: 504, code: 'ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE' });
    api.getPosition.mockRejectedValue(failure);
    renderHook(() => useLocator(undefined, true));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(api.getPosition).toHaveBeenCalledTimes(7);
    api.getPosition.mockResolvedValue(snapshot());
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(api.openSocket).toHaveBeenCalledOnce();
    expect(useLocatorStore.getState().lastPosition?.gameX).toBe(12);
});

it('publishes normalized telemetry for repeated valid packets and ignores invalid packets', async () => {
    api.getPosition.mockResolvedValue(snapshot());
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
        socket.position({ ...packet, pos: { ...packet.pos, z: Infinity } });
    });
    expect(useLocatorStore.getState().lastPosition).toBe(first);
    now.mockReturnValue(200);
    act(() => socket.position(packet));
    expect(useLocatorStore.getState().lastPosition).toEqual({ ...first, sequence: first.sequence + 1, receivedAtMs: 200 });
});

it('preserves detachment across renewed HTTP boots and clears telemetry on disable or owner reset', async () => {
    api.getPosition.mockResolvedValue(snapshot());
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
    expect(useLocatorStore.getState().detachAnchor).toBe(first);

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
    const base = { ...packet, mapId: 'base01', levelId: 'base01_lv001', pos: { x: -50, y: 2.41, z: 0 } };
    api.getPosition.mockResolvedValue(snapshot(base));
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 3);
    const panTo = vi.spyOn(map, 'panTo');
    const { unmount } = renderHook(() => useLocator(map, false, bindPlanarLocator));
    try {
        await act(() => Promise.resolve());
        const bridge = useLocatorStore.getState().lastPosition!;
        expect(bridge.lat).toBeCloseTo(-528.2047, 3);
        expect(bridge.lng).toBeCloseTo(340.2204, 3);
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
    api.getPosition.mockResolvedValue(snapshot({ ...packet, mapId: 'base01', levelId: 'base01_lv001' }));
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 3);
    const flyTo = vi.spyOn(map, 'flyTo');
    const { unmount } = renderHook(() => useLocator(map, false, bindPlanarLocator));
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
    api.getPosition.mockResolvedValueOnce(snapshot(base)).mockReturnValue(new Promise(() => {}));
    const host = document.createElement('div');
    const map = L.map(host, { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 0);
    const flyTo = vi.spyOn(map, 'flyTo').mockReturnValue(map);
    const { rerender, unmount } = renderHook(({ positionOnly }: { positionOnly: boolean }) =>
        useLocator(positionOnly ? undefined : map, positionOnly, bindPlanarLocator), { initialProps: { positionOnly: true } });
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

it('publishes movement and Layers resume together from a fixed detach anchor', async () => {
    saveEFTrackerConf({ ...config, centerOnPosition: true });
    api.getPosition.mockResolvedValue(snapshot());
    renderHook(() => useLocator(undefined, true));
    await act(() => Promise.resolve());
    const socket = api.openSocket.mock.results[0].value as Socket;
    act(() => locator.setViewMode('detached'));
    for (const dx of [0, 0.08, 0.15, 0.15]) {
        act(() => socket.position({ ...packet, pos: { ...packet.pos, x: packet.pos.x + dx } }));
        expect(useLocatorStore.getState().viewMode).toBe('detached');
    }
    const seen: string[] = [];
    const unsubscribe = useLocatorStore.subscribe((next, previous) => {
        if (next.lastPosition !== previous.lastPosition) seen.push(next.viewMode);
    });
    act(() => socket.position({ ...packet, pos: { ...packet.pos, x: packet.pos.x + 0.2 } }));
    unsubscribe();
    expect(seen).toEqual(['tracking']);
    act(() => locator.setViewMode('detached'));
    act(() => socket.position({ ...packet, levelId: 'map02_lv011' }));
    expect(useLocatorStore.getState().viewMode).toBe('tracking');
});

it('requests a quiet outdoor confirmation once and discards it when ordinary telemetry wins', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
        const outdoor = { ...packet, levelId: 'map02' };
        api.getPosition.mockResolvedValue(snapshot(outdoor));
        renderHook(() => useLocator(undefined, true));
        await act(() => Promise.resolve());
        const requestConfirmation = () => {
            const { lastPosition, positionBinding } = useLocatorStore.getState();
            useLocatorStore.setState({
                confirmation: { binding: positionBinding!, sequence: lastPosition!.sequence, isLive: () => true },
            });
            return lastPosition!;
        };
        let first!: ReturnType<typeof requestConfirmation>;
        act(() => { first = requestConfirmation(); });
        await act(() => vi.advanceTimersByTimeAsync(2749));
        expect(api.getPosition).toHaveBeenCalledTimes(1);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(api.getPosition).toHaveBeenCalledTimes(2);
        expect(lastPositionRequest()).toEqual({ includeBinding: true, expectedBindingVersion: 1 });
        expect(useLocatorStore.getState().previousPosition).toBe(first);
        expect(useLocatorStore.getState().lastPosition?.sequence).toBe(first.sequence + 1);

        const pending = deferred<{ data: PositionResponse['data'] }>();
        api.getPosition.mockReturnValueOnce(pending.promise);
        act(() => { requestConfirmation(); });
        await act(() => vi.advanceTimersByTimeAsync(2750));
        const socket = api.openSocket.mock.results[0].value as Socket;
        act(() => socket.position({ ...outdoor, pos: { ...outdoor.pos, x: 42 } }));
        const arrival = useLocatorStore.getState().lastPosition;
        await act(async () => { pending.resolve({ data: outdoor }); await pending.promise; });
        expect(useLocatorStore.getState().lastPosition).toBe(arrival);
        await act(() => vi.advanceTimersByTimeAsync(6000));
        expect(api.getPosition).toHaveBeenCalledTimes(3);
    } finally {
        vi.useRealTimers();
    }
});

it('backs off transient confirmation failures and clears the position and anchor on an offline reply', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
        const outdoor = { ...packet, levelId: 'map02' };
        api.getPosition.mockResolvedValueOnce(snapshot(outdoor))
            .mockRejectedValueOnce(new Error('temporary transport failure'))
            .mockResolvedValueOnce(snapshot({ ...outdoor, isOnline: false }));
        renderHook(() => useLocator(undefined, true));
        await act(() => Promise.resolve());
        const { lastPosition, positionBinding } = useLocatorStore.getState();
        act(() => {
            locator.setViewMode('detached');
            useLocatorStore.setState({
                confirmation: { binding: positionBinding!, sequence: lastPosition!.sequence, isLive: () => true },
            });
        });
        await act(() => vi.advanceTimersByTimeAsync(2750));
        expect(api.getPosition).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(999));
        expect(api.getPosition).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(api.getPosition).toHaveBeenCalledTimes(3);
        expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, detachAnchor: null, confirmation: null });
        await act(() => vi.advanceTimersByTimeAsync(6000));
        expect(api.getPosition).toHaveBeenCalledTimes(3);
    } finally {
        vi.useRealTimers();
    }
});

it('disables tracking and shows the upstream 10002 banner from a current quiet confirmation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const outdoor = { ...packet, levelId: 'map02' };
    api.getPosition.mockResolvedValueOnce(snapshot(outdoor)).mockRejectedValueOnce(new EFBackendError('Official credentials expired', {
        status: 401, code: 'ENDFIELD_CREDENTIAL_REJECTED', details: { upstreamCode: 10002 },
    }));
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    const { lastPosition, positionBinding } = useLocatorStore.getState();
    expect(lastPosition).not.toBeNull();
    act(() => useLocatorStore.setState({
        confirmation: { binding: positionBinding!, sequence: lastPosition!.sequence, isLive: () => true },
    }));
    await act(() => vi.advanceTimersByTimeAsync(2750));
    expect(api.getPosition).toHaveBeenCalledTimes(2);
    const socket = api.openSocket.mock.results[0].value as Socket;
    expect(socket.close).toHaveBeenCalledOnce();
    expect(readEFTrackerConf()).toMatchObject({ enabled: false, locatorSync: false });
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, confirmation: null, viewMode: 'off', bannerKey: 'locator.errors.10002' });
});

it('waits for OEM ownership before automatically opening one position request and socket', async () => {
    useAuthStore.setState({ sessionUser: null });
    api.getPosition.mockResolvedValue(snapshot());
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    expect(api.getPosition).not.toHaveBeenCalled();
    expect(api.openSocket).not.toHaveBeenCalled();
    expect(readEFTrackerConf()?.enabled).toBe(true);

    await act(() => {
        useAuthStore.getState().updateSessionUser({ uid: 'fixture', nickname: 'Fixture' });
        return Promise.resolve();
    });
    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(lastPositionRequest()).toEqual({ includeBinding: true, includeSocketTicket: true });
    expect(api.openSocket).toHaveBeenCalledOnce();
    expect(api.freshStatus).not.toHaveBeenCalled();
});

it('starts a returning user with one unpinned position and one binding-aware socket without status', async () => {
    setCachedBinding('fixture', active);
    saveEFTrackerConf({ ...config, enabled: false, locatorSync: false });
    api.getPosition.mockResolvedValueOnce(snapshot());
    renderHook(() => useLocator(undefined, true));
    await act(async () => { expect(await enableSession()).toBe(true); });
    expect(api.status).not.toHaveBeenCalled();
    expect(api.freshStatus).not.toHaveBeenCalled();
    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(lastPositionRequest()).toEqual({ includeBinding: true, includeSocketTicket: true });
    expect(api.openSocket).toHaveBeenCalledExactlyOnceWith({ includeBinding: true, socketTicket: 'ticket-a' });
});

it('hands a newer first position to the verified binding without applying it under the old identity or fetching it twice', async () => {
    setCachedBinding('fixture', active);
    const newPacket = { ...packet, pos: { ...packet.pos, x: 70 } };
    api.getPosition.mockResolvedValueOnce(snapshot(newPacket, other, 'ticket-b'));
    const positions: Array<{ identity: string | null; x: number }> = [];
    const unsubscribe = useLocatorStore.subscribe((state, previous) => {
        if (state.lastPosition && state.lastPosition !== previous.lastPosition) positions.push({ identity: state.positionBinding, x: state.lastPosition.gameX });
    });
    try {
        renderHook(() => useLocator(undefined, true));
        await act(async () => {});
        expect(positions).toEqual([{ identity: JSON.stringify([auth.sessionOwnerVersion, 'skland', 'b', 1, 2]), x: 70 }]);
        expect(readEFTrackerConf()).toMatchObject(otherConfig);
        expect(getCachedBinding('fixture').value).toEqual(other);
        expect(api.getPosition).toHaveBeenCalledOnce();
        expect(api.freshStatus).not.toHaveBeenCalled();
        expect(api.openSocket).toHaveBeenCalledExactlyOnceWith({ includeBinding: true, socketTicket: 'ticket-b' });
    } finally {
        unsubscribe();
    }
});

it.each([[404, 'ENDFIELD_BINDING_NOT_FOUND', { bound: false, enabled: false }], [409, 'ENDFIELD_BINDING_DISABLED', null]] as const)('tears down an unavailable binding once for %s %s without preserving a stale role', async (status, code, cached) => {
    setCachedBinding('fixture', active);
    api.getPosition.mockRejectedValue(new EFBackendError(code, { status, code }));
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    expect(getCachedBinding('fixture').value).toEqual(cached);
    expect(readEFTrackerConf()).toBeNull();
    expect(useLocatorStore.getState()).toMatchObject({ bindReq: 1, viewMode: 'off', lastPosition: null, detachAnchor: null });
    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(api.openSocket).not.toHaveBeenCalled();
});

it.each(['unbound', 'disabled', 'signed out'] as const)('routes first-snapshot policy to the proper flow when fresh status is %s', async (status) => {
    api.getPosition.mockRejectedValueOnce(new EFBackendError('policy required', { status: 403, code: 'ENDFIELD_UPSTREAM_REJECTED', details: { upstreamCode: 19002 } }));
    const next = status === 'unbound' ? { bound: false, enabled: false } : { ...other, enabled: false };
    if (status === 'signed out') api.freshStatus.mockRejectedValueOnce(new EFBackendError('signed out', { status: 401, code: 'SESSION_REQUIRED' }));
    else api.freshStatus.mockResolvedValueOnce({ binding: next });
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(useLocatorStore.getState().authOpen).toBe(false);
    if (status === 'signed out') {
        expect(openOemAuthModal).toHaveBeenCalledExactlyOnceWith('login');
        expect(useLocatorStore.getState().bindReq).toBe(0);
    } else {
        expect(openOemAuthModal).not.toHaveBeenCalled();
        expect(useLocatorStore.getState().bindReq).toBe(1);
        expect(getCachedBinding('fixture').value).toEqual(next);
    }
});

it.each(['SESSION_REQUIRED', 'TOKEN_EXPIRED'])('opens site login for %s and does not request official reauthorization', async (code) => {
    setCachedBinding('fixture', active);
    api.getPosition.mockRejectedValue(new EFBackendError(code, { status: 401, code }));
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    expect(openOemAuthModal).toHaveBeenCalledExactlyOnceWith('login');
    expect(useLocatorStore.getState()).toMatchObject({ bindReq: 0, viewMode: 'off', authOpen: false, bannerKey: null });
    expect(getCachedBinding('fixture').value).toEqual(active);
});

it('recovers a binding mismatch with one fresh status and one pinned retry', async () => {
    const mismatch = new EFBackendError('changed', { status: 409, code: 'ENDFIELD_BINDING_MISMATCH' });
    api.getPosition.mockRejectedValueOnce(mismatch).mockResolvedValueOnce(snapshot(packet, other, 'ticket-b'));
    api.freshStatus.mockResolvedValueOnce({ binding: other });
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    expect(api.freshStatus).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(api.getPosition).toHaveBeenCalledTimes(2);
    expect(lastPositionRequest()).toEqual({ includeBinding: true, includeSocketTicket: true, expectedBindingVersion: 2 });
    expect(readEFTrackerConf()).toMatchObject(otherConfig);
    expect(useLocatorStore.getState().lastPosition).toMatchObject({ gameX: 12 });
});

it('stops after a second mismatch across a switch triggered by fresh status', async () => {
    api.getPosition.mockResolvedValueOnce(snapshot()).mockRejectedValueOnce(new EFBackendError('changed', { status: 409, code: 'ENDFIELD_BINDING_MISMATCH' }));
    api.freshStatus.mockResolvedValueOnce({ binding: other });
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    const socket = api.openSocket.mock.results[0].value as Socket;
    await act(() => { socket.fail({ status: 409, code: 'ENDFIELD_BINDING_MISMATCH' }); return Promise.resolve(); });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(api.getPosition).toHaveBeenCalledTimes(2);
    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, positionBinding: null, viewMode: 'off' });
    expect(readEFTrackerConf()?.enabled).toBe(false);
});

it.each([false, true])('bounds WebSocket admission mismatch recovery across successful HTTP snapshots (healthy frame %s)', async (healthy) => {
    vi.useFakeTimers();
    api.getPosition.mockResolvedValue(snapshot());
    api.freshStatus.mockResolvedValue({ binding: active });
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    const sockets = () => api.openSocket.mock.results.map((result) => result.value as Socket);
    const fail = (socket: Socket) => act(() => {
        socket.fail({ status: 409, code: 'ENDFIELD_BINDING_MISMATCH' });
        return Promise.resolve();
    });

    await fail(sockets()[0]);
    expect(api.getPosition).toHaveBeenCalledTimes(2);
    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(api.openSocket).toHaveBeenCalledTimes(2);
    if (healthy) {
        act(() => sockets()[1].position(packet, active));
        await fail(sockets()[1]);
        expect(api.freshStatus).toHaveBeenCalledTimes(2);
        expect(api.openSocket).toHaveBeenCalledTimes(3);
    }
    await fail(sockets().at(-1)!);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.freshStatus).toHaveBeenCalledTimes(healthy ? 2 : 1);
    expect(api.getPosition).toHaveBeenCalledTimes(healthy ? 3 : 2);
    expect(api.openSocket).toHaveBeenCalledTimes(healthy ? 3 : 2);
    expect(sockets().every((socket) => socket.close.mock.calls.length === 1)).toBe(true);
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, viewMode: 'off' });
});

it('handles an unbound status during mismatch recovery and lets only the verified owner request binding', async () => {
    const next = { bound: false, enabled: false };
    api.getPosition.mockRejectedValueOnce(new EFBackendError('changed', { status: 409, code: 'ENDFIELD_BINDING_MISMATCH' }));
    api.freshStatus.mockResolvedValueOnce({ binding: next });
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(getCachedBinding('fixture').value).toEqual(next);
    expect(useLocatorStore.getState()).toMatchObject({ bindReq: 1, viewMode: 'off' });
});

it('rejects a mismatched socket frame before publishing its coordinates and ignores later frames from that socket', async () => {
    api.getPosition.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(snapshot(packet, other, 'ticket-b'));
    const fresh = deferred<{ binding: EFBindingSummary }>();
    api.freshStatus.mockReturnValueOnce(fresh.promise);
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    const socket = api.openSocket.mock.results[0].value as Socket;
    const stalePacket = { ...packet, pos: { ...packet.pos, x: 99 } };
    act(() => socket.position(stalePacket, other));
    expect(useLocatorStore.getState().lastPosition).toBeNull();
    expect(socket.close).toHaveBeenCalledOnce();
    act(() => socket.position(stalePacket, active));
    expect(useLocatorStore.getState().lastPosition).toBeNull();
    await act(() => { fresh.resolve({ binding: other }); return fresh.promise; });
    expect(useLocatorStore.getState().lastPosition).toMatchObject({ gameX: 12 });
});

it('keeps A → B → A telemetry within the correct generation and honors a cross-tab switch', async () => {
    const waiting = deferred<EFPositionEnvelope>();
    const returned = { ...active, bindingVersion: 3 };
    api.getPosition.mockResolvedValueOnce(snapshot()).mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(snapshot(packet, returned, 'ticket-a3'));
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    const oldSocket = api.openSocket.mock.results[0].value as Socket;
    act(() => {
        locator.setViewMode('detached');
        locator.setPendingPlanarFocus({ lat: 1, lng: 2, regionKey: 'Wuling', subregionKey: null });
        localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify(otherConfig));
        window.dispatchEvent(new StorageEvent('storage', { key: LOCATOR_CONFIG_KEY }));
        expect(oldSocket.close).toHaveBeenCalledOnce();
        expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, previousPosition: null, detachAnchor: null, pendingPlanarFocus: null });
    });
    const waitingSignal = api.getPosition.mock.calls[1][0]?.signal;
    await act(() => { saveEFTrackerConf({ ...config, bindingVersion: 3 }); return Promise.resolve(); });
    expect(waitingSignal?.aborted).toBe(true);
    const lastPosition = useLocatorStore.getState().lastPosition;
    await act(() => {
        oldSocket.position({ ...packet, pos: { ...packet.pos, x: 99 } }, active);
        oldSocket.fail({ status: 401, code: 'TOKEN_EXPIRED' });
        waiting.resolve(snapshot({ ...packet, pos: { ...packet.pos, x: 77 } }, other, 'ticket-b'));
        return waiting.promise;
    });
    expect(openOemAuthModal).not.toHaveBeenCalled();
    expect(api.openSocket).toHaveBeenCalledTimes(2);
    expect(useLocatorStore.getState().lastPosition).toBe(lastPosition);
    expect(getCachedBinding('fixture').value).toEqual(returned);
});

it('renews a rejected ticket using a versioned position request and clears an offline poll', async () => {
    vi.useFakeTimers();
    api.getPosition.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(snapshot({ ...packet, isOnline: false }));
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});
    const socket = api.openSocket.mock.results[0].value as Socket;
    act(() => {
        locator.setViewMode('detached');
        socket.fail({ status: 401, code: 'LOCATOR_SOCKET_TICKET_INVALID' });
        socket.dispatchEvent(new CloseEvent('close', { code: 1000 }));
    });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(lastPositionRequest()).toEqual({ includeBinding: true, includeSocketTicket: true, expectedBindingVersion: 1 });
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, detachAnchor: null });
    expect(api.openSocket).toHaveBeenCalledOnce();
});

it('removes the planar marker and detach anchor when the socket reports the role is offline', async () => {
    const base = { ...packet, mapId: 'base01', levelId: 'base01_lv001' };
    useRegion.setState({ currentRegionKey: 'Dijiang', currentSubregionKey: null });
    api.getPosition.mockResolvedValueOnce(snapshot(base));
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple, maxZoom: 3 }).setView([0, 0], 3);
    const markers = () => {
        const result: L.Marker[] = [];
        map.eachLayer((layer) => { if (layer instanceof L.Marker) result.push(layer); });
        return result;
    };
    const view = renderHook(() => useLocator(map, false, bindPlanarLocator));
    try {
        await act(async () => {});
        expect(markers()).toHaveLength(1);
        const socket = api.openSocket.mock.results[0].value as Socket;
        act(() => {
            locator.setViewMode('detached');
            socket.position({ ...base, isOnline: false }, active);
        });
        expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, detachAnchor: null });
        expect(markers()).toHaveLength(0);
    } finally {
        view.unmount();
        map.remove();
    }
});

it('does not restore a delayed position response over a newer cross-tab unlink before the storage event', async () => {
    const waiting = deferred<EFPositionEnvelope>();
    api.getPosition.mockReturnValueOnce(waiting.promise);
    api.freshStatus.mockResolvedValueOnce({ binding: { bound: false, enabled: false } });
    setCachedBinding('fixture', active);
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});

    const cacheBeforeEvent = JSON.stringify({ ver: 1, binding: { ts: Date.now(), uid: 'fixture', value: { bound: false, enabled: false } } });
    const configBeforeEvent = JSON.stringify({ scope: ['balanced'], trackPoints: true, centerOnPosition: false });
    localStorage.setItem(BACKEND_CACHE_KEY, cacheBeforeEvent);
    localStorage.setItem(LOCATOR_CONFIG_KEY, configBeforeEvent);

    await act(async () => {
        waiting.resolve(snapshot());
        await waiting.promise;
    });

    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(getCachedBinding('fixture').value).toEqual({ bound: false, enabled: false });
    expect(readEFTrackerConf()).toBeNull();
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, viewMode: 'off' });

    act(() => {
        window.dispatchEvent(new StorageEvent('storage', { key: BACKEND_CACHE_KEY, newValue: cacheBeforeEvent }));
    });
    expect(getCachedBinding('fixture').value).toEqual({ bound: false, enabled: false });
    expect(useLocatorStore.getState().viewMode).toBe('off');
});

it('reconciles a delayed ENDFIELD_BINDING_NOT_FOUND against a newer cross-tab switch before the storage event', async () => {
    const waiting = deferred<EFPositionEnvelope>();
    const switched: EFBindingSummary = { ...other, bindingVersion: 4 };
    const switchedConfig = { ...otherConfig, bindingVersion: 4 };
    api.getPosition.mockReturnValueOnce(waiting.promise).mockResolvedValueOnce(snapshot(packet, switched, 'ticket-b4'));
    api.freshStatus.mockResolvedValueOnce({ binding: switched });
    setCachedBinding('fixture', active);
    renderHook(() => useLocator(undefined, true));
    await act(async () => {});

    localStorage.setItem(BACKEND_CACHE_KEY, JSON.stringify({ ver: 1, binding: { ts: Date.now(), uid: 'fixture', value: switched } }));
    localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify(switchedConfig));

    await act(async () => {
        waiting.reject(new EFBackendError('not found', { status: 404, code: 'ENDFIELD_BINDING_NOT_FOUND' }));
        await Promise.allSettled([waiting.promise]);
    });

    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(useLocatorStore.getState().bindReq).toBe(0);
    expect(getCachedBinding('fixture').value).toEqual(switched);
    expect(readEFTrackerConf()).toMatchObject({ baseUrl: 'skland', roleId: 'b', bindingVersion: 4 });
});

it('ignores a strictly older disabled cache entry when enabled tracking holds a newer version', async () => {
    const olderDisabled: EFBindingSummary = { ...other, enabled: false, bindingVersion: 2 };
    const newerActive: EFBindingSummary = { ...active, bindingVersion: 3 };
    const pendingStatus = deferred<{ binding: EFBindingSummary }>();
    setCachedBinding('fixture', olderDisabled);
    saveEFTrackerConf({ ...config, bindingVersion: 3, bindingUid: 'fixture' });
    api.getPosition.mockResolvedValueOnce(snapshot(packet, newerActive, 'ticket-a3'));
    api.freshStatus.mockReturnValueOnce(pendingStatus.promise);

    renderHook(() => useLocator(undefined, true));
    await act(async () => {});

    expect(api.freshStatus).not.toHaveBeenCalled();
    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(useLocatorStore.getState().lastPosition).toMatchObject({ gameX: 12 });
    expect(getCachedBinding('fixture').value).toEqual(newerActive);
});

it('stops without looping when superseded fresh status fails and tracker config is unchanged', async () => {
    const sameVersionDisabled: EFBindingSummary = { ...active, enabled: false };
    setCachedBinding('fixture', sameVersionDisabled);
    saveEFTrackerConf({ ...config, bindingUid: 'fixture' });
    api.getPosition.mockResolvedValueOnce(snapshot());
    api.freshStatus.mockRejectedValueOnce(new EFBackendError('unavailable', { status: 503, code: 'ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE' }));

    renderHook(() => useLocator(undefined, true));
    await act(async () => {});

    expect(api.getPosition).toHaveBeenCalledOnce();
    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(useLocatorStore.getState()).toMatchObject({ lastPosition: null, viewMode: 'off', bannerKey: null });
    expect(getCachedBinding('fixture').value).toEqual(sameVersionDisabled);
});
