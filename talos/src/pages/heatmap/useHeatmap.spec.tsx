import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HeatmapHttpError, readManifest, readRaster, type Manifest, type Raster } from '@/services/heatmap/client';
import { getHeatmapScene, type Scene } from '@/services/heatmap/scenes';
import { deferred } from '../../../test-support/pages';
import { useHeatmap } from './useHeatmap';

vi.mock('@/services/heatmap/client', async (original) => ({
    ...await original<typeof import('@/services/heatmap/client')>(), readManifest: vi.fn(), readRaster: vi.fn(),
}));

const first = getHeatmapScene('map02_lv010', 0)!;
const second = getHeatmapScene('base01_lv001', 0)!;
const from = '2026-12-01T00:00:00.000Z';
const to = '2026-12-03T00:00:00.000Z';
const manifest = (scene: Scene): Manifest => ({
    v: 1, gridVersion: 1, policyEpoch: 'v1', scene: scene.id, mapId: scene.mapId, levelId: scene.levelId, floor: scene.floor,
    cellSize: 16, tileSize: 32, lods: [0], from, to, publishedThrough: to, detailFrom: from, blocks: [],
});
const raster = (scene: Scene): Raster => ({ scene, bounds: [0, 0, 16, 16], width: 1, height: 1, pixels: Uint8Array.of(255, 128, 32, 195) });

beforeEach(() => {
    vi.mocked(readManifest).mockReset().mockImplementation((scene) => Promise.resolve(manifest(scene)));
    vi.mocked(readRaster).mockReset().mockResolvedValue(null);
});
afterEach(cleanup);

it('defaults to 90 days and discards a late raster after switching scenes', async () => {
    const old = deferred<Raster | null>();
    vi.mocked(readRaster).mockImplementation((scene) => scene === first ? old.promise : Promise.resolve(raster(scene)));
    const view = renderHook(({ scene }) => useHeatmap(scene), { initialProps: { scene: first } });
    await waitFor(() => expect(readRaster).toHaveBeenCalledOnce());
    expect(vi.mocked(readManifest).mock.calls[0][1]).toBe('90d');
    const oldSignal = vi.mocked(readRaster).mock.calls[0][2];

    view.rerender({ scene: second });
    expect(view.result.current.raster).toBeUndefined();
    await waitFor(() => expect(view.result.current.raster?.scene).toBe(second));
    expect(oldSignal.aborted).toBe(true);
    await act(async () => { old.resolve(raster(first)); await old.promise; });
    expect(view.result.current.raster?.scene).toBe(second);
});

it('discards a late 90-day raster after selecting all time', async () => {
    const old = deferred<Raster | null>();
    const allTime = raster(first);
    vi.mocked(readRaster).mockReturnValueOnce(old.promise).mockResolvedValueOnce(allTime);
    const view = renderHook(() => useHeatmap(first));
    await waitFor(() => expect(readRaster).toHaveBeenCalledOnce());
    const oldSignal = vi.mocked(readRaster).mock.calls[0][2];

    act(() => view.result.current.setPeriod('all'));
    await waitFor(() => expect(view.result.current.raster).toBe(allTime));
    expect(oldSignal.aborted).toBe(true);
    expect(vi.mocked(readManifest).mock.calls[1][1]).toBe('all');
    await act(async () => { old.resolve(raster(first)); await old.promise; });
    expect(view.result.current.raster).toBe(allTime);
});

it('refreshes an expired snapshot once and exposes an error when recovery fails', async () => {
    vi.mocked(readRaster).mockRejectedValue(new HeatmapHttpError(404));
    const view = renderHook(() => useHeatmap(first));
    await waitFor(() => expect(view.result.current.status).toBe('error'));
    expect(readRaster).toHaveBeenCalledTimes(2);
    expect(vi.mocked(readManifest).mock.calls[1][3]).toBe('reload');
    vi.mocked(readRaster).mockResolvedValue(raster(first));
    act(() => view.result.current.retry());
    await waitFor(() => expect(view.result.current.status).toBe('ready'));
});
