import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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
    const presets = within(screen.getByRole('group', { name: 'heatmap.timeRange' }));
    expect(presets.getAllByRole('button').map((button) => button.textContent)).toEqual(['heatmap.90d', 'heatmap.all']);
    expect(presets.getByRole('button', { name: 'heatmap.90d', pressed: true })).toBeTruthy();
    fireEvent.click(presets.getByRole('button', { name: 'heatmap.all' }));
    expect(setPeriod).toHaveBeenCalledExactlyOnceWith('all');
});
