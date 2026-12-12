import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getPlanarHeatmapScenes } from '@/services/heatmap/scenes';
import HeatmapControls from './HeatmapControls';

vi.mock('@/locale', () => ({
    useTranslateUI: () => (key: string) => key,
    useTranslateGame: () => (key: string) => key,
}));

afterEach(cleanup);

it('offers only the rolling 90-day and all-time windows', () => {
    const setPeriod = vi.fn();
    render(<HeatmapControls enabled visible scenes={[]} onSelectScene={vi.fn()} onToggle={vi.fn()} heatmap={{
        period: '90d', setPeriod, status: 'ready', raster: undefined, retry: vi.fn(),
    }} />);

    fireEvent.click(screen.getByRole('button', { name: 'heatmap.title' }));
    const presets = within(screen.getByRole('radiogroup', { name: 'heatmap.timeRange' }));
    expect(presets.getAllByRole('radio')).toHaveLength(2);
    expect(presets.getByRole('radio', { name: 'heatmap.90d', checked: true })).toBeTruthy();
    fireEvent.click(presets.getByRole('radio', { name: 'heatmap.all' }));
    expect(setPeriod).toHaveBeenCalledExactlyOnceWith('all');
});

it('selects overlapping scenes, retries errors and keeps viewing active until explicitly hidden', () => {
    const scenes = getPlanarHeatmapScenes('WL_2', 0);
    const onSelectScene = vi.fn(), onToggle = vi.fn(), retry = vi.fn();
    const props = { visible: true, scenes, onSelectScene, onToggle };
    const heatmap = { period: '90d', setPeriod: vi.fn(), raster: undefined, retry } as const;
    const view = render(<HeatmapControls {...props} enabled={false} heatmap={{ ...heatmap, status: 'unavailable' }} />);
    const trigger = screen.getByRole('button', { name: 'heatmap.title', pressed: false });
    fireEvent.click(trigger);
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(true);
    view.rerender(<HeatmapControls {...props} enabled scene={scenes[0]} heatmap={{ ...heatmap, status: 'empty' }} />);
    expect(screen.getByRole('status').textContent).toContain('heatmap.empty');
    const selection = screen.getByRole('combobox', { name: 'heatmap.area' });
    const office = within(selection).getByRole<HTMLOptionElement>('option', { name: 'heatmap.mainPillarOffice' });
    fireEvent.change(selection, { target: { value: office.value } });
    expect(onSelectScene).toHaveBeenCalledExactlyOnceWith('indie_dg005');
    view.rerender(<HeatmapControls {...props} enabled scene={scenes[1]} heatmap={{ ...heatmap, status: 'error' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.reload' }));
    expect(retry).toHaveBeenCalledOnce();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
    fireEvent.click(trigger);
    expect(onToggle).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'heatmap.hide' }));
    expect(onToggle).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('region')).toBeNull();
});
