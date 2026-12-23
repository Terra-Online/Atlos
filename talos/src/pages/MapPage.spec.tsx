import type { ReactNode } from 'react';
import L from 'leaflet';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MapPage from './MapPage';
import * as planar from './map/planar';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { useUserGuideStore } from '@/store/userGuide';
import { useLayerStore } from '@/store/layer';
import { translateUI } from '@/locale';
import useRegion from '@/store/region';
import { readMapHistory, type MapScope, type MapView } from '@/services/routing/mapView';

const scene = vi.hoisted(() => ({ map: null as L.Map | null, fail: false, desktop: true, mobile: false,
    width: 1440, height: 900, touch: false, pip: false, renderSwitches: false }));
vi.mock('@/pages/map/Map', async () => {
    const { useEffect } = await import('react');
    return { default: function MapFixture({ onMapReady }: { onMapReady: (map: L.Map) => void }) {
        useEffect(() => { if (scene.map) onMapReady(scene.map); }, [onMapReady]);
        if (scene.fail) throw new Error('Map render failed');
        return <div data-testid="map" />;
    } };
});
vi.mock('@/pages/uiOverlay/UIOverlay', () => ({ default: ({ visible, onToggleUI, userGuideReady, onSelectView, mapControls }: {
    mapControls?: (open: boolean) => ReactNode;
    visible: boolean; onToggleUI: () => void; userGuideReady: boolean;
    onSelectView: (view: MapView, scope: MapScope) => void;
}) => <div data-testid="overlay" data-visible={visible} data-guide-ready={userGuideReady}>
    {scene.renderSwitches && <div data-testid="switches">{mapControls?.(false)}</div>}
    <button onClick={onToggleUI}>Toggle UI</button>
    <button onClick={() => onSelectView('layers', { regionKey: 'Valley_4', subregionKey: 'VL_5', layerMode: 'region' })}>Preview point</button>
    <button onClick={() => onSelectView('layers', { regionKey: 'Valley_4', subregionKey: 'VL_5' })}>Open Layers</button>
</div> }));
vi.mock('../../apps/layers/src/components/surface/LayerSurface', () => ({ default: ({ entryScope, onSelectView, onSyncRegionScope }: {
    onSyncRegionScope: (scope: MapScope) => void;
    entryScope: MapScope; onSelectView: (view: MapView, scope: MapScope) => void;
}) => <div data-testid="layers" data-mode={entryScope.layerMode}>
    <button onClick={() => onSelectView('map', { regionKey: 'Dijiang', subregionKey: null })}>Open Dijiang</button>
    <button onClick={() => onSyncRegionScope({ regionKey: 'Wuling', subregionKey: 'WL_11', layerMode: 'region' })}>Sync Wuling</button>
</div> }));
vi.mock('@/pages/sideBar/sideBar', () => ({ default: ({ visible }: { visible: boolean }) => <aside data-testid="sidebar" data-visible={visible} /> }));
vi.mock('@/pages/domain/domain', () => ({ default: () => <div>Domain notice</div> }));
vi.mock('@/pages/locator/LocatorBanner', () => ({ default: () => null }));
vi.mock('@/pages/locator/LocationAuth', () => ({ default: () => null }));
vi.mock('@/pages/locator/EndfieldBindingHost', () => ({ default: () => null }));
vi.mock('@/pages/MetaHelper', () => ({ MetaHelper: () => null }));
vi.mock('@/pages/userGuide/UserGuide', async () => {
    const { useEffect } = await import('react');
    return { default: function GuideFixture({ onReady }: { onReady: () => void }) { useEffect(onReady, [onReady]); return <div>Guide ready</div>; } };
});
vi.mock('@/pages/settings/useShortcuts', () => ({ useKeyboardShortcuts: vi.fn() }));
vi.mock('@/services/map/selection/useMapMultiSelect', () => ({ useMapMultiSelect: vi.fn() }));
vi.mock('@/pages/map/useLocator', () => ({ useLocator: vi.fn() }));
vi.mock('@/platform/device', () => ({ DESKTOPER_BREAKPOINT: 1280, DESKTOPEST_BREAKPOINT: 1600,
    useDevice: () => ({ isDesktop: scene.desktop, isMobile: scene.mobile, isPictureInPicture: scene.pip, width: scene.width, height: scene.height }),
    useAppViewport: () => ({ isPipUiTooSmall: false, isPipCompact: false }) }));
vi.mock('@/platform/platform', () => ({ isApplePlatform: () => false, isTouchDevice: () => scene.touch }));
vi.mock('@/platform/pictureInPicture', () => ({ getAppDocument: () => document, getAppViewport: () => ({ isPipCompact: false }), subscribePictureInPictureState: () => () => {} }));

let host: HTMLDivElement;
const guideState = useUserGuideStore.getState();
beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    scene.map = L.map(host, { zoomControl: false }).setView([0, 0], 3);
    scene.fail = false;
    scene.desktop = true;
    scene.mobile = false;
    scene.width = 1440;
    scene.height = 900;
    scene.touch = false;
    scene.pip = false;
    scene.renderSwitches = false;
    useUiPrefsStore.setState({ sidebarOpen: false, sidebarWidth: 500, mobileDrawerSnapIndex: 0, isUserGuideOpen: false });
    useUserGuideStore.setState({ stepCompleted: {} });
    useRegion.setState({ currentRegionKey: 'Valley_4', currentSubregionKey: 'VL_5', subregionSwitchRequest: null });
    useLayerStore.setState({ satellite: false, currentLayer: 'M', regionViews: {}, layerModes: {} });
    window.history.replaceState(null, '', '/');
});
afterEach(() => { cleanup(); useUserGuideStore.setState(guideState, true); scene.map?.remove(); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('keeps the Layers switch selected and allows returning to the map before scene controls arrive', async () => {
    scene.renderSwitches = true;
    render(<MapPage initialLayerScope={{ regionKey: 'Valley_4', subregionKey: 'VL_5', layerMode: 'region' }} />);
    const switches = within(screen.getByTestId('switches'));
    expect(switches.getByRole('button', { name: translateUI('mapControls.layerPreview'), pressed: true })).toBeTruthy();
    await act(async () => {
        fireEvent.click(switches.getByRole('button', { name: translateUI('mapControls.mainMap') }));
        await vi.dynamicImportSettled();
    });
    expect(screen.getByTestId('map')).toBeTruthy();
});

it.each(['map', 'satellite'] as const)('starts only the selected %s subregion tiles on a direct click', async (view) => {
    scene.renderSwitches = true;
    const tiles: HTMLImageElement[] = [];
    const requests = vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement) {
        tiles.push(this);
    });
    render(<MapPage initialLayerScope={{ regionKey: 'Valley_4', subregionKey: 'VL_1', layerMode: 'region' }} />);
    expect(requests).not.toHaveBeenCalled();
    const label = view === 'map' ? 'mapControls.mainMap' : 'mapControls.satellite';
    await act(async () => {
        fireEvent.click(within(screen.getByTestId('switches')).getByRole('button', { name: translateUI(label) }));
        const directory = view === 'map' ? 'clips/Valley_4' : 'satellite/Valley_4/light';
        expect(requests.mock.calls.map(([url]) => new URL(url, location.href).pathname)).toEqual(
            ['4_6', '3_6', '4_5', '3_5'].map(tile => `/${directory}/1/${tile}.webp`));
        expect(tiles.every(image => image.fetchPriority === 'high')).toBe(true);
        await vi.dynamicImportSettled();
    });
    expect(screen.getByTestId('map')).toBeTruthy();
});

it('pans desktop maps only on sidebar toggles without detaching camera constraints', () => {
    const map = scene.map!;
    const pan = vi.spyOn(map, 'panBy').mockReturnValue(map);
    const setBounds = vi.spyOn(map, 'setMaxBounds');
    render(<MapPage initialPlanar={planar} />);
    expect(pan).not.toHaveBeenCalled();
    act(() => useUiPrefsStore.getState().setSidebarOpen(true));
    expect(pan).toHaveBeenLastCalledWith([-250, 0], expect.objectContaining({ animate: true }));
    act(() => { map.fire('talos:regionSwitchStart'); });
    act(() => useUiPrefsStore.getState().setSidebarWidth(450));
    expect(pan).toHaveBeenCalledOnce();
    act(() => useUiPrefsStore.getState().setSidebarOpen(false));
    expect(pan).toHaveBeenLastCalledWith([225, 0], expect.anything());
    act(() => { map.fire('moveend'); });
    expect(setBounds).not.toHaveBeenCalled();
});

it.each([false, true])('does not pan a mobile map or a wide view (desktop=%s)', (desktop) => {
    scene.desktop = desktop;
    scene.mobile = !desktop;
    if (desktop) scene.map!.setZoom(1);
    const pan = vi.spyOn(scene.map!, 'panBy');
    render(<MapPage initialPlanar={planar} />);
    act(() => useUiPrefsStore.getState().setSidebarOpen(true));
    expect(pan).not.toHaveBeenCalled();
});

it('coordinates UI visibility and guide readiness without unmounting the map', async () => {
    vi.useFakeTimers();
    render(<MapPage initialPlanar={planar} />);
    const map = screen.getByTestId('map');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle UI' }));
    expect(screen.getByTestId('overlay').dataset.visible).toBe('false');
    expect(screen.getByTestId('sidebar').dataset.visible).toBe('false');
    expect(screen.queryByText('Domain notice')).toBeNull();
    fireEvent.keyDown(document, { key: 'h', ctrlKey: true });
    fireEvent.keyDown(document, { key: 'h', ctrlKey: true, repeat: true });
    expect(screen.getByTestId('overlay').dataset.visible).toBe('true');
    expect(screen.getByText('Domain notice')).toBeTruthy();
    expect(screen.getByTestId('map')).toBe(map);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); await vi.dynamicImportSettled(); });
    expect(screen.getByTestId('overlay').dataset.guideReady).toBe('true');
});

it('contains map render errors while keeping the sidebar and UI available', () => {
    scene.fail = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<MapPage initialPlanar={planar} />);
    expect(screen.queryByTestId('map')).toBeNull();
    expect(screen.getByTestId('sidebar')).toBeTruthy();
    expect(screen.getByTestId('overlay')).toBeTruthy();
    expect(errors).toHaveBeenCalled();
});

it('owns global Safari gesture prevention and releases it on unmount', () => {
    const view = render(<MapPage initialPlanar={planar} />);
    const gesture = new Event('gesturestart', { bubbles: true, cancelable: true });
    fireEvent(document.body, gesture);
    expect(gesture.defaultPrevented).toBe(true);
    const multi = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [{} as Touch, {} as Touch] });
    fireEvent(document.body, multi);
    expect(multi.defaultPrevented).toBe(true);
    const single = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [{} as Touch] });
    fireEvent(document.body, single);
    expect(single.defaultPrevented).toBe(false);
    view.unmount();
    const after = new Event('gesturechange', { cancelable: true });
    document.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
});

it('leaves a linked diorama visible on a first visit without completing the welcome guide', async () => {
    render(<MapPage initialLayerScope={{ regionKey: 'Valley_4', subregionKey: 'VL_5', pointId: '1234' }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); await vi.dynamicImportSettled(); });
    expect(screen.getByTestId('layers')).toBeTruthy();
    expect(screen.queryByText('Guide ready')).toBeNull();
    expect(useUserGuideStore.getState().stepCompleted).toEqual({});
    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByText('Guide ready')).toBeTruthy();
});

it.each([true, false])('skips mounting UserGuide on startup when welcome is already completed (desktop=%s) until opened', async (desktop) => {
    scene.desktop = desktop;
    scene.mobile = !desktop;
    useUserGuideStore.setState({ stepCompleted: { [desktop ? 'STEP-0_welcome' : 'MSTEP-0_welcome']: true } });
    render(<MapPage initialPlanar={planar} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); await vi.dynamicImportSettled(); });
    expect(screen.queryByText('Guide ready')).toBeNull();
    expect(screen.getByTestId('overlay').dataset.guideReady).toBe('true');

    act(() => { useUiPrefsStore.getState().setIsUserGuideOpen(true); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByText('Guide ready')).toBeTruthy();
});

it('keeps the desktop welcome record on tablets and does not auto-open on a later mobile resize', async () => {
    scene.desktop = false;
    useUserGuideStore.setState({ stepCompleted: { 'STEP-0_welcome': true } });
    const page = render(<MapPage initialPlanar={planar} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); await vi.dynamicImportSettled(); });
    expect(screen.queryByText('Guide ready')).toBeNull();
    scene.mobile = true;
    page.rerender(<MapPage initialPlanar={planar} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); await vi.dynamicImportSettled(); });
    expect(screen.queryByText('Guide ready')).toBeNull();
    expect(screen.getByTestId('overlay').dataset.guideReady).toBe('true');
});

it('suspends the mobile drawer in Layers and restores its previous snap on return', async () => {
    scene.desktop = false;
    scene.mobile = true;
    scene.width = 390;
    scene.height = 844;
    scene.touch = true;
    useUiPrefsStore.setState({ mobileDrawerSnapIndex: 2 });
    const view = render(<MapPage initialPlanar={planar} />);
    expect(screen.getByTestId('sidebar')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByText('Open Layers')); await vi.dynamicImportSettled(); });
    expect(screen.getByTestId('layers')).toBeTruthy();
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(useUiPrefsStore.getState().mobileDrawerSnapIndex).toBe(2);

    scene.mobile = false;
    scene.width = 844;
    scene.height = 390;
    const media = { matches: true };
    vi.stubGlobal('matchMedia', (query: string) => query === '(pointer: coarse) and (hover: none)' ? media : { matches: false });
    view.rerender(<MapPage initialPlanar={planar} />);
    expect(screen.queryByTestId('sidebar')).toBeNull();

    media.matches = false;
    view.rerender(<MapPage initialPlanar={planar} />);
    expect(screen.getByTestId('sidebar')).toBeTruthy();
    media.matches = true;
    scene.pip = true;
    view.rerender(<MapPage initialPlanar={planar} />);
    expect(screen.getByTestId('sidebar')).toBeTruthy();

    scene.pip = false;
    scene.mobile = true;
    scene.width = 390;
    scene.height = 844;
    view.rerender(<MapPage initialPlanar={planar} />);
    expect(screen.queryByTestId('sidebar')).toBeNull();

    fireEvent.click(screen.getByText('Open Dijiang'));
    expect(screen.getByTestId('sidebar')).toBeTruthy();
    expect(useUiPrefsStore.getState().mobileDrawerSnapIndex).toBe(2);
});

it('restores Diorama after leaving Layers and lets history and point preview override the scene', async () => {
    useLayerStore.setState({ regionViews: { Valley_4: 'layers' }, layerModes: { Valley_4: 'dial' } });
    render(<MapPage initialPlanar={planar} />);
    await act(async () => { fireEvent.click(screen.getByText('Open Layers')); await vi.dynamicImportSettled(); });
    expect(screen.getByTestId('layers').dataset.mode).toBe('dial');
    const overview: unknown = window.history.state;
    expect(useRegion.getState()).toMatchObject({ currentRegionKey: 'Valley_4', currentSubregionKey: null });
    fireEvent.click(screen.getByText('Open Dijiang'));
    expect(screen.getByTestId('map')).toBeTruthy();
    expect(useLayerStore.getState()).toMatchObject({ regionViews: { Valley_4: 'layers', Dijiang: 'map' } });
    expect(readMapHistory(window.history.state)?.scope.regionKey).toBe('Dijiang');

    fireEvent.click(screen.getByText('Preview point'));
    expect(screen.getByTestId('layers').dataset.mode).toBe('region');
    expect(useLayerStore.getState().layerModes.Valley_4).toBe('region');
    act(() => {
        window.history.replaceState(overview, '', '/layer/');
        window.dispatchEvent(new PopStateEvent('popstate', { state: overview }));
    });
    expect(screen.getByTestId('layers').dataset.mode).toBe('dial');
    expect(useLayerStore.getState().layerModes.Valley_4).toBe('region');
});

it('keeps a programmatic planar region jump separate from the target’s saved Layers view', () => {
    useLayerStore.setState({ satellite: true, regionViews: { Valley_4: 'satellite', Wuling: 'layers' },
        layerModes: { Wuling: 'mesh' } });
    render(<MapPage initialPlanar={planar} />);
    act(() => useRegion.getState().setCurrentRegion('Wuling'));
    expect(screen.getByTestId('map')).toBeTruthy();
    expect(readMapHistory(window.history.state)).toEqual({
        view: 'satellite', scope: { regionKey: 'Wuling', subregionKey: null },
    });
    expect(useLayerStore.getState()).toMatchObject({
        satellite: true, regionViews: { Valley_4: 'satellite', Wuling: 'layers' }, layerModes: { Wuling: 'mesh' },
    });
});

it('updates the top-level scope on the mounted Layers surface and still handles popstate', async () => {
    useLayerStore.setState({ layerModes: { Valley_4: 'dial' } });
    render(<MapPage initialPlanar={planar} />);
    await act(async () => { fireEvent.click(screen.getByText('Open Layers')); await vi.dynamicImportSettled(); });
    const mounted = screen.getByTestId('layers');
    const prior = window.history.state as Parameters<typeof readMapHistory>[0];
    fireEvent.click(screen.getByText('Sync Wuling'));
    expect(screen.getByTestId('layers')).toBe(mounted);
    expect(useRegion.getState()).toMatchObject({ currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' });
    expect(mounted.dataset.mode).toBe('region');
    act(() => {
        window.history.replaceState(prior, '', '/layer/');
        window.dispatchEvent(new PopStateEvent('popstate', { state: prior }));
    });
    expect(screen.getByTestId('layers').dataset.mode).toBe('dial');
    expect(useRegion.getState().currentRegionKey).toBe('Valley_4');
});
