import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayerStore } from '@/store/layer';
import { LayerSwitch } from '@/component/layerSwitch/layerSwitch';
import useRegion from '@/store/region';
import { useUiPrefsStore } from '@/store/uiPrefs';

vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: false }),
}));
vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => key }));
vi.mock('@/assets/images/UI/layer.svg?react', () => ({ default: () => null }));
vi.mock('@/assets/logos/_Satellite.svg?react', () => ({ default: () => null }));
beforeEach(() => {
    useRegion.setState({ currentRegionKey: 'Valley_4', currentSubregionKey: null });
    useLayerStore.setState({ currentLayer: 'M', satellite: false });
});
afterEach(cleanup);

it.each([false, true])('switches imagery independently and handles a theme change with follow mode %s', async (follow) => {
    const root = document.documentElement;
    const original = root.dataset.theme;
    const prefs = useUiPrefsStore.getState();
    try {
        root.dataset.theme = 'light';
        prefs.setPrefsSatelliteTheme(follow);
        render(<LayerSwitch isSidebarOpen={false} />);
        const satellite = screen.getByRole('button', { name: 'mapControls.satellite' });
        fireEvent.click(satellite);
        fireEvent.click(satellite);
        expect(satellite.getAttribute('aria-pressed')).toBe('true');
        const dark = screen.getByRole('button', { name: 'settings.theme.dark' });
        fireEvent.click(dark);
        expect(dark.getAttribute('aria-pressed')).toBe('true');
        expect(root.dataset.theme).toBe('light');
        await act(async () => {
            root.dataset.theme = 'dark';
            await Promise.resolve();
        });
        expect(useUiPrefsStore.getState().satelliteOverride).toBe(follow ? undefined : 'dark');
        fireEvent.click(screen.getByRole('button', { name: 'settings.theme.light' }));
        expect(dark.getAttribute('aria-pressed')).toBe('false');
        expect(root.dataset.theme).toBe('dark');
        fireEvent.keyDown(dark, { key: 'Escape' });
        expect(satellite.getAttribute('aria-expanded')).toBe('false');
    } finally {
        cleanup();
        if (original === undefined) delete root.dataset.theme;
        else root.dataset.theme = original;
        useUiPrefsStore.setState(prefs, true);
    }
});

it('prepares Layers on intent and hands the current scope to the page for a mode switch', () => {
    const onPrepareLayers = vi.fn();
    const onSelectView = vi.fn();
    useRegion.setState({ currentRegionKey: 'Valley_4', currentSubregionKey: 'VL_5' });
    render(<LayerSwitch isSidebarOpen={false} onSelectView={onSelectView} onPrepareLayers={onPrepareLayers} />);
    const layer = screen.getByRole('button', { name: 'mapControls.layerPreview' });
    fireEvent.pointerEnter(layer);
    expect(onPrepareLayers).toHaveBeenCalledOnce();
    expect(onPrepareLayers).toHaveBeenLastCalledWith({ regionKey: 'Valley_4', subregionKey: 'VL_5' });
    fireEvent.pointerLeave(layer);
    expect(onPrepareLayers).toHaveBeenLastCalledWith();
    const press = Object.assign(new MouseEvent('pointerdown', { bubbles: true, button: 0 }), { pointerType: 'touch', isPrimary: true });
    fireEvent(layer, press);
    fireEvent(layer, Object.assign(new MouseEvent('pointerout', { bubbles: true }), { pointerType: 'touch' }));
    expect(onPrepareLayers).toHaveBeenLastCalledWith({ regionKey: 'Valley_4', subregionKey: 'VL_5' }, 'press');
    expect(onSelectView).not.toHaveBeenCalled();
    fireEvent.click(layer);
    expect(onSelectView).toHaveBeenCalledWith('layers', { regionKey: 'Valley_4', subregionKey: 'VL_5' });
});

it('warms only planar bytes on Layers intent and retries a failed hint independently of selection', async () => {
    const meta = document.createElement('meta');
    meta.name = 'atlos-planar-assets';
    meta.content = '/test-planar.js /test-planar.css';
    document.head.append(meta);
    const fetchAsset = vi.fn<(url: string) => Promise<Response>>()
        .mockImplementationOnce(() => Promise.reject(new Error('interrupted')))
        .mockImplementation(() => Promise.resolve(new Response('asset')));
    const onSelectView = vi.fn();
    vi.stubGlobal('fetch', fetchAsset);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    try {
        render(<LayerSwitch layerPreview isSidebarOpen={false} onSelectView={onSelectView} />);
        const main = screen.getByRole('button', { name: 'mapControls.mainMap' });
        const satellite = screen.getByRole('button', { name: 'mapControls.satellite' });
        const enter = (button: HTMLElement, type: string) => {
            const event = new MouseEvent('pointerover', { bubbles: true });
            Object.defineProperty(event, 'pointerType', { value: type });
            fireEvent(button, event);
        };
        enter(main, 'touch');
        expect(fetchAsset).not.toHaveBeenCalled();
        enter(satellite, 'mouse');
        enter(main, 'mouse');
        expect(fetchAsset.mock.calls.flat()).toEqual(['/test-planar.js', '/test-planar.css']);
        await act(() => Promise.resolve());
        enter(main, 'mouse');
        expect(fetchAsset.mock.calls.flat()).toEqual(['/test-planar.js', '/test-planar.css', '/test-planar.js']);
        expect(onSelectView).not.toHaveBeenCalled();
        fireEvent.click(satellite);
        expect(onSelectView).toHaveBeenCalledWith('satellite', expect.objectContaining({ regionKey: 'Valley_4' }));
    } finally {
        meta.remove();
        vi.unstubAllGlobals();
    }
});

it('uses the supplied layer choices and keeps the selected layer when opening the menu', () => {
    useLayerStore.setState({ currentLayer: 'B1', satellite: true });
    const select = vi.fn();
    const onOpen = vi.fn();
    render(<LayerSwitch isSidebarOpen={false} layerPreview
        selection={{ layers: ['L3', 'L2', 'L1', 'M'], layer: 'L3', select, onOpen }} />);
    const preview = screen.getByRole('button', { name: 'mapControls.layerPreview' });
    fireEvent.pointerEnter(preview, { pointerType: 'mouse' });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(preview);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Layer B1' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Layer L2' }));
    expect(select).toHaveBeenCalledWith('L2');
    expect(useLayerStore.getState()).toMatchObject({ currentLayer: 'B1', satellite: true });
});

it('allows keyboard activation of the floor control and keeps floor choices outside the main button', () => {
    useLayerStore.setState({ currentLayer: 'B1', satellite: true });
    render(<LayerSwitch isSidebarOpen={false} />);
    const main = screen.getByRole('button', { name: 'mapControls.mainMap' });
    expect(screen.queryByRole('button', { name: 'Layer B1' })).toBeNull();
    act(() => main.focus());
    userEvent.keyboard('{Enter}');
    expect(useLayerStore.getState()).toMatchObject({ currentLayer: 'M', satellite: false });
    const basement = screen.getByRole('button', { name: 'Layer B1' });
    expect(main.contains(basement)).toBe(false);
    act(() => basement.focus());
    userEvent.keyboard(' ');
    expect(useLayerStore.getState().currentLayer).toBe('B1');
    expect(document.activeElement).toBe(basement);
    act(() => basement.blur());
    expect(screen.queryByRole('button', { name: 'Layer B1' })).toBeNull();
    fireEvent.click(main);
    expect(screen.queryByRole('button', { name: 'Layer B1' })).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('button', { name: 'Layer B1' })).toBeNull();
});

it('returns to standard imagery when the main floor button is clicked in satellite mode', () => {
    useRegion.setState({ currentRegionKey: 'Valley_4' });
    useLayerStore.setState({ currentLayer: 'M', satellite: true });
    render(<LayerSwitch isSidebarOpen={false} />);
    const satellite = screen.getByRole('button', { name: 'mapControls.satellite' });
    const main = screen.getByRole('button', { name: 'mapControls.mainMap' });
    expect(satellite.getAttribute('aria-pressed')).toBe('true');
    expect(main.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(main);
    expect(useLayerStore.getState()).toMatchObject({ currentLayer: 'M', satellite: false });
    expect(satellite.getAttribute('aria-pressed')).toBe('false');
    expect(main.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Layer B1' })).not.toBeNull();
});

it('keeps standard mode active on floors and when satellite imagery is unavailable', () => {
    useRegion.setState({ currentRegionKey: 'Valley_4' });
    useLayerStore.setState({ currentLayer: 'B1', satellite: true });
    render(<LayerSwitch isSidebarOpen={false} />);
    const main = screen.getByRole('button', { name: 'mapControls.mainMap' });
    expect(main.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'mapControls.satellite' }).getAttribute('aria-pressed')).toBe('false');
    act(() => {
        useRegion.getState().setCurrentRegion('unknown-region');
        useLayerStore.setState({ currentLayer: 'M' });
    });
    expect(main.getAttribute('aria-pressed')).toBe('true');
});

it('clears the menu when the selected region no longer has floors', () => {
    render(<LayerSwitch isSidebarOpen={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'mapControls.mainMap' }));
    expect(screen.queryByRole('button', { name: 'Layer B1' })).not.toBeNull();
    act(() => useRegion.getState().setCurrentRegion('Dijiang'));
    expect(screen.getByRole('button', { name: 'mapControls.mainMap' }).hasAttribute('aria-expanded')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Layer B1' })).toBeNull();
    act(() => useRegion.getState().setCurrentRegion('Valley_4'));
    expect(screen.queryByRole('button', { name: 'Layer B1' })).toBeNull();
});

it('offers satellite mode only for covered regions, including regions without floors', () => {
    useRegion.setState({ currentRegionKey: 'Wuling' });
    render(<LayerSwitch isSidebarOpen={false} />);
    expect(screen.getByRole('button', { name: 'mapControls.satellite' }).getAttribute('aria-pressed')).toBe('false');
    act(() => useRegion.getState().setCurrentRegion('Dijiang'));
    const satellite = screen.getByRole('button', { name: 'mapControls.satellite' });
    expect(satellite.hasAttribute('aria-expanded')).toBe(false);
    const main = screen.getByRole('button', { name: 'mapControls.mainMap' });
    expect(main.getAttribute('aria-pressed')).toBe('true');
    act(() => useLayerStore.setState({ currentLayer: 'B1' }));
    fireEvent.click(satellite);
    expect(useLayerStore.getState()).toMatchObject({ satellite: true, currentLayer: 'M' });
    expect(satellite.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(main);
    expect(useLayerStore.getState().satellite).toBe(false);
    expect(main.getAttribute('aria-pressed')).toBe('true');
    act(() => useRegion.getState().setCurrentRegion('Weekraid_1'));
    expect(screen.getByRole('button', { name: 'mapControls.satellite' }).getAttribute('aria-expanded')).toBe('false');
    act(() => useRegion.getState().setCurrentRegion('unknown-region'));
    expect(screen.queryByRole('button', { name: 'mapControls.satellite' })).toBeNull();
});

it('shows each supported mode independent of floor choices', () => {
    useRegion.setState({ currentRegionKey: 'Weekraid_1', currentSubregionKey: 'ES_1' });
    render(<LayerSwitch isSidebarOpen={false} layerPreview
        selection={{ layers: ['M'], layer: 'M', select: vi.fn() }} />);
    const names = () => screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'));
    expect(names()).toEqual(['mapControls.satellite', 'mapControls.layerPreview', 'mapControls.mainMap']);
    const preview = screen.getByRole('button', { name: 'mapControls.layerPreview' });
    expect(preview.getAttribute('aria-pressed')).toBe('true');
    expect(preview.hasAttribute('aria-expanded')).toBe(false);
    expect(screen.getByRole('button', { name: 'mapControls.mainMap' }).getAttribute('aria-pressed')).toBe('false');
    act(() => useRegion.getState().setCurrentRegion('Valley_4'));
    expect(names()).toEqual(['mapControls.satellite', 'mapControls.layerPreview', 'mapControls.mainMap']);
});
