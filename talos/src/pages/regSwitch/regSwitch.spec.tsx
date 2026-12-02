import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import useRegion from '@/store/region';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { REGION_DICT, SUBREGION_DICT } from '@/data/map';
import { RegionContainer } from './regSwitch';
import { RegionMenu } from '@/component/regionSwitch/regionSwitch';
import { loadRegionMarkers } from '@/data/marker';
import { preloadMapTiles } from '@/services/map/preload';
import { preloadMapFonts } from '@/locale';
import { useLayerStore } from '@/store/layer';

vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: false }),
}));
vi.mock('@/locale', () => ({ useTranslateGame: () => (key: string) => key, preloadMapFonts: vi.fn(() => Promise.resolve()) }));
vi.mock('@/data/marker', () => ({ loadRegionMarkers: vi.fn(() => Promise.resolve([])) }));
vi.mock('@/services/map/preload', () => ({ preloadMapTiles: vi.fn(() => vi.fn()) }));
vi.mock('@/assets/logos/_Valley_4.svg?react', () => ({ default: () => null }));
vi.mock('@/assets/logos/_Wuling.svg?react', () => ({ default: () => null }));
vi.mock('@/assets/logos/_Dijiang.svg?react', () => ({ default: () => null }));
vi.mock('@/assets/logos/_Weekraid_1.svg?react', () => ({ default: () => null }));

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadRegionMarkers).mockResolvedValue([]);
    vi.mocked(preloadMapFonts).mockResolvedValue();
    useRegion.setState({ currentRegionKey: 'Valley_4', currentSubregionKey: null, subregionSwitchRequest: null });
    useUiPrefsStore.setState({ forceRegionSubOpen: false });
    useLayerStore.setState({ regionViews: {}, layerModes: {}, satellite: false, currentLayer: 'M' });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

function pointer(element: HTMLElement, type: string, pointerType = 'mouse', relatedTarget: EventTarget | null = null) {
    const event = new MouseEvent(type, { bubbles: true, relatedTarget });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    fireEvent(element, event);
}

const subButton = (region: 'Valley_4' | 'Wuling') => {
    const code = region === 'Wuling' ? 'WL' : 'VL';
    return screen.queryByRole('button', { name: `region.${code}.sub.${SUBREGION_DICT[REGION_DICT[region].subregions[0]].name}.name` });
};

it('returns to a region’s saved Layers surface and opens submenu choices in its regional scene', () => {
    useRegion.getState().setCurrentRegion('Dijiang');
    useLayerStore.setState({ regionViews: { Valley_4: 'layers', Wuling: 'layers', Dijiang: 'map' },
        layerModes: { Valley_4: 'dial', Wuling: 'mesh' } });
    const onSelectView = vi.fn();
    render(<RegionContainer isSidebarOpen={false} onSelectView={onSelectView} />);
    fireEvent.click(screen.getByRole('button', { name: 'region.VL.main' }));
    expect(onSelectView).toHaveBeenLastCalledWith('layers', { regionKey: 'Valley_4', subregionKey: null });
    pointer(screen.getByRole('button', { name: 'region.WL.main' }), 'pointerover');
    fireEvent.click(subButton('Wuling')!);
    expect(onSelectView).toHaveBeenLastCalledWith('layers', {
        regionKey: 'Wuling', subregionKey: REGION_DICT.Wuling.subregions[0], layerMode: 'region',
    });
});

it('warms only the intended region and reuses pointer, focus and click preparation', () => {
    render(<RegionContainer isSidebarOpen={false} />);
    expect(loadRegionMarkers).not.toHaveBeenCalled();
    const target = screen.getByRole('button', { name: 'region.WL.main' });
    pointer(target, 'pointerover');
    act(() => target.focus());
    fireEvent.click(target);
    expect(loadRegionMarkers).toHaveBeenCalledWith('Wuling');
    expect(preloadMapFonts).toHaveBeenCalledWith('Wuling');
    expect(vi.mocked(loadRegionMarkers).mock.calls.every(([region]) => region === 'Wuling')).toBe(true);
    expect(vi.mocked(preloadMapFonts).mock.calls.every(([region]) => region === 'Wuling')).toBe(true);
    expect(preloadMapTiles).toHaveBeenCalledExactlyOnceWith('Wuling');
});

it('deactivates the old region immediately but retains it through its exit fade', () => {
    vi.useFakeTimers();
    render(<RegionContainer isSidebarOpen={false} />);
    const wuling = screen.getByRole('button', { name: 'region.WL.main' });
    const valley = screen.getByRole('button', { name: 'region.VL.main' });
    expect(subButton('Wuling')).toBeNull();
    expect(subButton('Valley_4')).toBeNull();
    pointer(wuling, 'pointerover');
    fireEvent.click(wuling);
    act(() => wuling.focus());
    const oldSubregion = subButton('Wuling')!;
    expect(oldSubregion).not.toBeNull();
    pointer(wuling, 'pointerout', 'mouse', valley);
    pointer(valley, 'pointerover', 'mouse', wuling);
    expect(document.activeElement).toBe(wuling);
    expect(oldSubregion.isConnected).toBe(true);
    expect(oldSubregion.closest('[data-state]')?.getAttribute('data-state')).toBe('exiting');
    expect(oldSubregion.closest('[inert]')).not.toBeNull();
    expect(subButton('Wuling')).toBeNull();
    expect(subButton('Valley_4')).not.toBeNull();
    pointer(valley, 'pointerout');
    expect(subButton('Valley_4')).toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(oldSubregion.isConnected).toBe(false);
});

it('keeps the submenu available across its padding and keyboard focus, then removes it on blur', () => {
    render(<RegionContainer isSidebarOpen={false} />);
    const valley = screen.getByRole('button', { name: 'region.VL.main' });
    act(() => valley.focus());
    const subregion = subButton('Valley_4')!;
    pointer(valley, 'pointerout', 'mouse', subregion);
    pointer(subregion, 'pointerover', 'mouse', valley);
    expect(subButton('Valley_4')).toBe(subregion);
    act(() => subregion.focus());
    fireEvent.click(subregion);
    expect(useRegion.getState().subregionSwitchRequest).toBe(REGION_DICT.Valley_4.subregions[0]);
    act(() => subregion.blur());
    expect(subButton('Valley_4')).toBeNull();
});

it('opens on touch activation, closes outside and preserves the guide override', async () => {
    const view = render(<RegionContainer isSidebarOpen={false} />);
    const wuling = screen.getByRole('button', { name: 'region.WL.main' });
    pointer(wuling, 'pointerover', 'touch');
    expect(subButton('Wuling')).toBeNull();
    fireEvent.click(wuling);
    await act(async () => { await Promise.resolve(); });
    pointer(wuling, 'pointerout', 'touch');
    expect(subButton('Wuling')).not.toBeNull();
    pointer(document.body, 'pointerdown', 'touch');
    expect(subButton('Wuling')).toBeNull();
    act(() => useUiPrefsStore.setState({ forceRegionSubOpen: true }));
    expect(subButton('Wuling')).not.toBeNull();
    pointer(screen.getByRole('button', { name: 'region.VL.main' }), 'pointerover');
    expect(subButton('Wuling')).toBeNull();
    expect(subButton('Valley_4')).not.toBeNull();
    view.unmount();
});

it('selects the new region immediately and ignores late preloads after another choice', async () => {
    let deliver!: () => void;
    const fonts = new Promise<void>((resolve) => { deliver = resolve; });
    vi.mocked(preloadMapFonts).mockReturnValue(fonts);
    render(<RegionContainer isSidebarOpen={false} />);
    const wuling = screen.getByRole('button', { name: 'region.WL.main' });
    const valley = screen.getByRole('button', { name: 'region.VL.main' });
    fireEvent.click(wuling);
    expect(wuling.getAttribute('aria-pressed')).toBe('true');
    expect(wuling.getAttribute('aria-busy')).toBe('false');
    expect(useRegion.getState().currentRegionKey).toBe('Wuling');
    fireEvent.click(valley);
    expect(valley.getAttribute('aria-pressed')).toBe('true');
    await act(async () => { deliver(); await fonts; });
    expect(useRegion.getState().currentRegionKey).toBe('Valley_4');
});

it('keeps the selected destination if a background marker preload fails', async () => {
    vi.mocked(loadRegionMarkers).mockRejectedValueOnce(new Error('offline'));
    render(<RegionContainer isSidebarOpen={false} />);
    const wuling = screen.getByRole('button', { name: 'region.WL.main' });
    await act(() => Promise.resolve(fireEvent.click(wuling)));
    expect(loadRegionMarkers).toHaveBeenCalledWith('Wuling');
    expect(useRegion.getState().currentRegionKey).toBe('Wuling');
    expect(wuling.getAttribute('aria-pressed')).toBe('true');
});

it('selects a cross-region submenu destination before loading and clears its camera request on return', () => {
    vi.mocked(preloadMapFonts).mockReturnValue(new Promise(() => {}));
    render(<RegionContainer isSidebarOpen={false} />);
    const wuling = screen.getByRole('button', { name: 'region.WL.main' });
    pointer(wuling, 'pointerover');
    fireEvent.click(subButton('Wuling')!);
    expect(wuling.getAttribute('aria-pressed')).toBe('true');
    expect(useRegion.getState().subregionSwitchRequest).toBe(REGION_DICT.Wuling.subregions[0]);
    fireEvent.click(screen.getByRole('button', { name: 'region.VL.main' }));
    expect(useRegion.getState().currentRegionKey).toBe('Valley_4');
    expect(useRegion.getState().subregionSwitchRequest).toBeNull();
});

it('lets the embedded host own region selection without main-site loading or persisted state writes', () => {
    const select = vi.fn();
    render(<RegionMenu currentRegionKey="Dijiang" currentSubregionKey="DJ_1" isSidebarOpen={false} preparing={null} onSelect={select} />);
    fireEvent.click(screen.getByRole('button', { name: 'region.WL.main' }));
    expect(select).toHaveBeenCalledWith('Wuling', undefined);
    expect(useRegion.getState().currentRegionKey).toBe('Valley_4');
    expect(loadRegionMarkers).not.toHaveBeenCalled();
    expect(preloadMapTiles).not.toHaveBeenCalled();
});

it('keeps all main regions available while selecting a single-subregion map directly', () => {
    const select = vi.fn();
    render(<RegionMenu currentRegionKey="Weekraid_1" currentSubregionKey="ES_1" isSidebarOpen={false}
        preparing={null} onSelect={select} />);
    const weekraid = screen.getByRole('button', { name: 'region.ES.main' });
    pointer(weekraid, 'pointerover');
    fireEvent.click(weekraid);
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label')))
        .toEqual(['region.VL.main', 'region.WL.main', 'region.DJ.main', 'region.ES.main']);
    expect(select).toHaveBeenCalledWith('Weekraid_1', undefined);
});
