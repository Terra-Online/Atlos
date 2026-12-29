import { act, cleanup, fireEvent, render, screen, waitFor, waitForElementToBeRemoved } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { findLayerPointLevel } from '../../../apps/layers/src/model/region';
import { loadCatalog } from '@/services/noclip/client';
import { openPreview } from '@/services/noclip/preview';
import NoclipPreview from './NoclipPreview';
import { deferred } from '../../../test-support/pages';
import LayerPreview from './LayerPreview';

vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => key, useLocale: () => 'en-US' }));
vi.mock('@/services/noclip/preview', () => ({ openPreview: vi.fn(() => true) }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('../../../apps/layers/src/model/region', () => ({ findLayerPointLevel: vi.fn() }));
vi.mock('@/services/noclip/client', async (original) => ({
    ...await original<typeof import('@/services/noclip/client')>(),
    loadCatalog: vi.fn(),
}));

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'connection');
    vi.clearAllMocks();
    vi.restoreAllMocks();
    sessionStorage.removeItem('oem-world-notice');
    localStorage.removeItem('oem-world-notice-until');
});

it.each([
    ['cellular', 'cellular', 'close'],
    ['wifi', 'connected', 'close'],
    [undefined, 'unknown', 'escape'],
    ['none', 'offline', 'backdrop'],
])('requires confirmation for %s (%s) even after %s', async (type, message, dismiss) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { type, effectiveType: '4g' } });
    vi.mocked(loadCatalog).mockResolvedValue({
        format: 'oem-noclip', version: 1, release: 'valley',
        files: { VL_1: 'points/VL_1.json' }, pointIndex: { '2100420192': 'VL_1', '2100420300': 'VL_1' },
    });
    // This legacy value only meant that the prompt had been displayed.
    if (type === 'cellular') sessionStorage.setItem('oem-world-notice', '1');
    const ui = render(<NoclipPreview pointId="2100420192" regionKey="Valley_4" />);
    const click = async () => fireEvent.click(await screen.findByRole('link', { name: 'detail.noclip.open' }));
    await click();
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog.dataset.state).toBe('open'));
    expect(screen.getByText('detail.noclip.notice.' + message)).toBeTruthy();
    expect(!!dialog.querySelector('span.keyword')).toBe(message !== 'connected');
    if (dismiss === 'escape') fireEvent.keyDown(document, { key: 'Escape' });
    else if (dismiss === 'backdrop') fireEvent.click(dialog.parentElement!);
    else fireEvent.click(screen.getByText('common.close'));
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog.dataset.state).toBe('closed');
    await waitForElementToBeRemoved(dialog);
    await click();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(openPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('detail.noclip.notice.continue'));
    expect(openPreview).toHaveBeenCalledExactlyOnceWith('2100420192');
    expect(localStorage.getItem('oem-world-notice-until')).toBeNull();
    ui.unmount();
    render(<NoclipPreview pointId="2100420300" regionKey="Valley_4" />);
    await click();
    expect(openPreview).toHaveBeenLastCalledWith('2100420300');
    expect(screen.queryByRole('dialog')).toBeNull();
});

it('opens immediately with the three-day choice and prompts again when the original 72 hours expire', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.mocked(loadCatalog).mockResolvedValue({
        format: 'oem-noclip', version: 1, release: 'valley',
        files: { VL_1: 'points/VL_1.json' }, pointIndex: { '2100420192': 'VL_1' },
    });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const mount = () => render(<NoclipPreview pointId="2100420192" regionKey="Valley_4" />);
    const ui = mount();
    fireEvent.click(await screen.findByRole('link', { name: 'detail.noclip.open' }));
    fireEvent.click(screen.getByText('detail.noclip.notice.remember'));
    expect(openPreview).toHaveBeenCalledExactlyOnceWith('2100420192');
    ui.unmount();

    const expiry = start + 72 * 60 * 60 * 1000;
    clock.mockReturnValue(expiry - 1);
    mount();
    const link = await screen.findByRole('link', { name: 'detail.noclip.open' });
    fireEvent.click(link);
    expect(openPreview).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(expiry);
    fireEvent.click(link);
    expect(openPreview).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('dialog')).toBeTruthy();
});

it('shows World while the Diorama lookup is pending and keeps it when no layer exists', async () => {
    const layer = deferred<string | undefined>();
    vi.mocked(findLayerPointLevel).mockReturnValue(layer.promise);
    vi.mocked(loadCatalog).mockResolvedValue({
        format: 'oem-noclip', version: 1, release: 'valley',
        files: { VL_1: 'points/VL_1.json' }, pointIndex: { '2100420192': 'VL_1' },
    });
    render(<LayerPreview pointId="2100420192" subregionKey="VL_1" regionKey="Valley_4" onOpen={vi.fn()} />);
    expect(findLayerPointLevel).toHaveBeenCalledOnce();
    expect(loadCatalog).toHaveBeenCalledWith('Valley_4');
    const link = await screen.findByRole('link', { name: 'detail.noclip.open' });
    expect(link.getAttribute('href')).toMatch(/\/01H3dhx$/);
    await act(async () => { layer.resolve(undefined); await layer.promise; });
    expect(screen.getByRole('link', { name: 'detail.noclip.open' })).toBe(link);
    expect(screen.queryByRole('link', { name: 'detail.noclip.layers' })).toBeNull();
    expect(screen.queryByText('|')).toBeNull();
});

it('does not reuse a shared point ID in a different region', async () => {
    vi.mocked(findLayerPointLevel).mockResolvedValue(undefined);
    vi.mocked(loadCatalog).mockResolvedValue({
        format: 'oem-noclip', version: 1, release: 'shared',
        files: { VL_1: 'points/VL_1.json' }, pointIndex: { '2100420192': 'VL_1' },
    });
    await act(async () => {
        render(<LayerPreview pointId="2100420192" subregionKey="ES_1" regionKey="Weekraid_1" onOpen={vi.fn()} />);
        await Promise.resolve();
    });
    expect(screen.queryByRole('link', { name: 'detail.noclip.open' })).toBeNull();
});
