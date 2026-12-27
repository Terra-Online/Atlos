import { afterEach, expect, it, vi } from 'vitest';
import { preloadLayerRegion } from '@/services/map/layerEntry';
import { layerWarmup } from './loadLayers';

vi.mock('./layers', () => ({ LayerSurface: () => null }));
vi.mock('@/services/map/layerEntry', () => ({ preloadLayerRegion: vi.fn(() => Promise.resolve(undefined)) }));

const scope = { regionKey: 'Wuling', subregionKey: 'WL_11', layerMode: 'region' } as const;
const signalAt = (index: number) => vi.mocked(preloadLayerRegion).mock.calls[index][1];
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
});

it('skips a passing pointer, lets a press acquire a dwell request, and cancels it only after leaving Layers', async () => {
    vi.useFakeTimers();
    const warm = layerWarmup();
    warm.hint(scope);
    warm.hint();
    await vi.runAllTimersAsync();
    expect(preloadLayerRegion).not.toHaveBeenCalled();
    warm.hint(scope);
    await vi.runAllTimersAsync();
    expect(preloadLayerRegion).toHaveBeenCalledOnce();
    const signal = signalAt(0);
    warm.hint(scope, 'press');
    warm.select(scope);
    warm.hint();
    expect(signal.aborted).toBe(false);
    expect(preloadLayerRegion).toHaveBeenCalledOnce();
    warm.leave();
    expect(signal.aborted).toBe(true);
});

it('cancels a stale subregion and does not speculate on a metered connection', () => {
    const warm = layerWarmup();
    warm.hint(scope, 'press');
    const signal = signalAt(0);
    warm.hint({ ...scope, subregionKey: 'WL_2' }, 'press');
    expect(signal.aborted).toBe(true);
    const moved = signalAt(1);
    warm.hint();
    expect(moved.aborted).toBe(true);
    vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } });
    warm.hint(scope, 'press');
    expect(preloadLayerRegion).toHaveBeenCalledTimes(2);
    warm.select(scope);
    expect(preloadLayerRegion).toHaveBeenCalledTimes(3);
    warm.clear();
    expect(signalAt(2).aborted).toBe(true);
});
