import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { findLayerPointLevel } from '../../../apps/layers/src/model/region';
import { loadCatalog } from '@/services/noclip/client';
import { deferred } from '../../../test-support/pages';
import LayerPreview from './LayerPreview';

vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => key }));
vi.mock('../../../apps/layers/src/model/region', () => ({ findLayerPointLevel: vi.fn() }));
vi.mock('@/services/noclip/client', async (original) => ({
    ...await original<typeof import('@/services/noclip/client')>(),
    loadCatalog: vi.fn(),
}));

afterEach(cleanup);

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
