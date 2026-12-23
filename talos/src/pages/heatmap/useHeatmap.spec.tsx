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
const single = [first];
const second = getHeatmapScene('base01_lv001', 0)!;
const from = '2026-12-01T00:00:00.000Z';
const to = '2026-12-03T00:00:00.000Z';
const manifest = (scene: Scene): Manifest => ({
    v: 1, gridVersion: 2, policyEpoch: 'v2', scene: scene.id, mapId: scene.mapId, levelId: scene.levelId, floor: scene.floor,
    cellSize: 2, tileSize: 256, lods: [0], from, to, publishedThrough: to, detailFrom: from, blocks: [],
});
const raster = (scene: Scene): Raster => ({ scene, bounds: [0, 0, 2, 2], width: 1, height: 1, pixels: Uint8Array.of(255, 128, 32, 195) });

beforeEach(() => {
    vi.mocked(readManifest).mockReset().mockImplementation((scene) => Promise.resolve(manifest(scene)));
    vi.mocked(readRaster).mockReset().mockResolvedValue(null);
});
afterEach(cleanup);

it('defaults to the current version and discards a late raster after switching scenes', async () => {
    const old = deferred<Raster | null>();
    vi.mocked(readRaster).mockImplementation((scene) => scene === first ? old.promise : Promise.resolve(raster(scene)));
    const view = renderHook(({ scene }) => useHeatmap(scene), { initialProps: { scene: single } });
    await waitFor(() => expect(readRaster).toHaveBeenCalledOnce());
    expect(vi.mocked(readManifest).mock.calls[0][1]).toBe('current');
    const oldSignal = vi.mocked(readRaster).mock.calls[0][2];

    view.rerender({ scene: [second] });
    expect(view.result.current.rasters[0]).toBeUndefined();
    await waitFor(() => expect(view.result.current.rasters[0]?.scene).toBe(second));
    expect(oldSignal.aborted).toBe(true);
    await act(async () => { old.resolve(raster(first)); await old.promise; });
    expect(view.result.current.rasters[0]?.scene).toBe(second);
});

it('discards a late current-version raster after selecting all time', async () => {
    const old = deferred<Raster | null>();
    const allTime = raster(first);
    vi.mocked(readRaster).mockReturnValueOnce(old.promise).mockResolvedValueOnce(allTime);
    const view = renderHook(() => useHeatmap(single));
    await waitFor(() => expect(readRaster).toHaveBeenCalledOnce());
    const oldSignal = vi.mocked(readRaster).mock.calls[0][2];

    act(() => view.result.current.setPeriod('all'));
    await waitFor(() => expect(view.result.current.rasters[0]).toBe(allTime));
    expect(oldSignal.aborted).toBe(true);
    expect(vi.mocked(readManifest).mock.calls[1][1]).toBe('all');
    await act(async () => { old.resolve(raster(first)); await old.promise; });
    expect(view.result.current.rasters[0]).toBe(allTime);
});

it('loads scenes concurrently and keeps successful rasters when another fails', async () => {
    const slow = deferred<Raster | null>();
    const scenes = [first, second, getHeatmapScene('map02_lv001', 0)!];
    vi.mocked(readRaster).mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(raster(scenes[2]));
    const view = renderHook(() => useHeatmap(scenes));
    await waitFor(() => expect(view.result.current.rasters.map((r) => r.scene)).toEqual([scenes[2]]));
    await act(async () => { slow.resolve(raster(first)); await slow.promise; });
    expect(view.result.current.rasters.map((r) => r.scene)).toEqual([scenes[2], first]);
});

it('refreshes an expired snapshot only once even when recovery fails', async () => {
    vi.mocked(readRaster).mockRejectedValue(new HeatmapHttpError(404));
    const view = renderHook(() => useHeatmap(single));
    await waitFor(() => expect(readRaster).toHaveBeenCalledTimes(2));
    expect(vi.mocked(readManifest).mock.calls[1][3]).toBe('reload');
    expect(vi.mocked(readRaster).mock.calls[1][3]).toBe('reload');
    expect(view.result.current.rasters).toEqual([]);
});
