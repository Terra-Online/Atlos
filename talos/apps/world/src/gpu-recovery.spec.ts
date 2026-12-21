import { afterEach, expect, it, vi } from 'vitest';
import { isWindowsChrome } from '@/platform/platform';
import { createGfxDevice } from '../../../.cache/noclip/apps/noclip/viewer/src/gfx/device';
import { guardedAdapter, limitOptions, outputSize } from '../../../.cache/noclip/apps/noclip/viewer/src/gfx/workload';
import { DEFAULT_OPTIONS } from '../../../.cache/noclip/apps/noclip/viewer/src/viewer/options';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('recognizes reduced Windows Chrome versions without mistaking Edge or a different OS for Chrome 158', () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36';
    vi.stubGlobal('navigator', { userAgent: ua });
    expect(isWindowsChrome(158)).toBe(true);
    vi.stubGlobal('navigator', { userAgent: ua + ' Edg/158.0.0.0' });
    expect(isWindowsChrome(158)).toBe(false);
    const identify = (platform: string, brand: string, version: string) => {
        vi.stubGlobal('navigator', {
            userAgent: ua,
            userAgentData: { platform, brands: [{ brand, version }] },
        });
        return isWindowsChrome(158);
    };
    expect(identify('Windows', 'Google Chrome', '158.0.8127.109')).toBe(true);
    expect(identify('Windows', 'Microsoft Edge', '158')).toBe(false);
    expect(identify('Windows', 'Google Chrome', '159')).toBe(false);
    expect(identify('macOS', 'Google Chrome', '158')).toBe(false);
});

it('pauses a guarded adapter before requesting any device', async () => {
    const abort = new AbortController();
    const requestDevice = vi.fn();
    const adapter = { info: { vendor: 'amd' }, requestDevice };
    vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn().mockResolvedValue(adapter) } });
    await expect(createGfxDevice(vi.fn(), false, false, abort.signal, guarded => {
        if (guarded) abort.abort();
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestDevice).not.toHaveBeenCalled();
    expect(guardedAdapter({ vendor: '0x1002' })).toBe(true);
    expect(guardedAdapter({ vendor: 'unknown', description: 'Radeon RX' })).toBe(true);
    expect(guardedAdapter({ vendor: 'Advanced Micro Devices, Inc.' })).toBe(true);
    expect(guardedAdapter({ vendor: '' })).toBe(true);
    expect(guardedAdapter({ vendor: 'apple' })).toBe(false);
});

it.each([{ vendor: '' }, { vendor: 'amd' }, { isFallbackAdapter: true }])(
    'uses normal mode unless the host opts in for %j',
    async info => {
        const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
        const adapter = {
            info,
            features: new Set(),
            limits: {},
            requestDevice: vi.fn().mockResolvedValue(device),
        };
        vi.stubGlobal('navigator', {
            gpu: { requestAdapter: vi.fn().mockResolvedValue(adapter), getPreferredCanvasFormat: () => 'bgra8unorm' },
        });
        const result = await createGfxDevice(vi.fn());
        expect(result.guarded).toBe(false);
        expect(adapter.requestDevice).toHaveBeenCalledTimes(1);
        const optIn = await createGfxDevice(vi.fn(), false, false, undefined, () => true);
        expect(optIn.guarded).toBe(true);
    },
);

it('uses the native output and device limits unless low workload was explicitly requested', () => {
    for (const [w, h] of [[7680, 4320], [4320, 7680], [17000, 200], [100, 17000]]) {
        for (const guarded of [true, false]) {
            const [x, y] = outputSize(w, h, 8192, guarded);
            if (guarded) expect(x * y).toBeLessThanOrEqual(921600);
            if (guarded) expect(Math.max(x, y)).toBeLessThanOrEqual(1600);
            else expect(Math.max(x, y)).toBe(Math.min(8192, Math.max(w, h)));
            expect(Math.abs(x / w - y / h)).toBeLessThanOrEqual(1 / Math.min(w, h));
        }
    }
    expect(outputSize(3024, 1964, 8192, false)).toEqual([3024, 1964]);
    const options = { ...DEFAULT_OPTIONS, budgetMiB: 2048, shadows: true, maxTexels: 0 };
    limitOptions(options, false);
    expect(options).toMatchObject({ budgetMiB: 2048, shadows: true, maxTexels: 0 });
    limitOptions(options, true);
    expect(options).toMatchObject({ budgetMiB: 384, shadows: false, maxTexels: 1024 });
});

it.each([false, true])('only requests GPU timestamps for diagnostics (%s)', async (profile) => {
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const requestDevice = vi
        .fn<(descriptor: GPUDeviceDescriptor) => Promise<typeof device>>()
        .mockResolvedValue(device);
    const adapter = {
        features: new Set(['timestamp-query', 'texture-compression-bc']),
        limits: {},
        info: {},
        requestDevice,
    };
    vi.stubGlobal('navigator', {
        gpu: {
            requestAdapter: vi.fn().mockResolvedValue(adapter),
            getPreferredCanvasFormat: () => 'bgra8unorm',
        },
    });
    const gfx = await createGfxDevice(vi.fn(), profile);
    expect(gfx.features.timestampQuery).toBe(profile);
    const requested = new Set(requestDevice.mock.calls[0][0].requiredFeatures);
    expect(requested.has('timestamp-query')).toBe(profile);
    expect(requested.has('texture-compression-bc')).toBe(true);
});

it('falls back to the default adapter when the performance preference is unavailable', async () => {
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const adapter = { features: new Set(), limits: {}, info: {}, requestDevice: vi.fn().mockResolvedValue(device) };
    const requestAdapter = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(adapter);
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const result = await createGfxDevice(vi.fn());
    expect(result.device).toBe(device);
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'high-performance' }], []]);
    expect(adapter.requestDevice).toHaveBeenCalledTimes(1);
});

it('fails with recovery guidance after two unavailable adapters without looping', async () => {
    const requestAdapter = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    await expect(createGfxDevice(vi.fn())).rejects.toThrow('restart the browser');
    expect(requestAdapter).toHaveBeenCalledTimes(2);
});

it('requests only the default adapter on a recovery attempt', async () => {
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const adapter = { features: new Set(), limits: {}, info: {}, requestDevice: vi.fn().mockResolvedValue(device) };
    const requestAdapter = vi.fn().mockResolvedValue(adapter);
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    await createGfxDevice(vi.fn(), false, true);
    expect(requestAdapter.mock.calls).toEqual([[]]);
});

it('stops without another animation callback and ignores hidden time and late completions', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { hidden: false });
    const { FrameQueue } = await import('../../../.cache/noclip/apps/noclip/viewer/src/viewer/frame-queue');
    const stalled = vi.fn();
    const frames = new FrameQueue(stalled, true);
    const render = vi.fn();
    let done!: () => void;
    const pending = new Promise<undefined>(resolve => { done = () => resolve(undefined); });
    frames.submitted({ onSubmittedWorkDone: () => pending });
    expect(frames.full).toBe(true);
    frames.request(render);
    vi.advanceTimersByTime(1000);
    frames.cancel();
    vi.advanceTimersByTime(100000);
    frames.request(render);
    vi.advanceTimersByTime(1200);
    expect(stalled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60);
    done();
    await pending;
    frames.request(render);
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(render).not.toHaveBeenCalled();
});

it('does not retry or hide a device allocation failure', async () => {
    const requestDevice = vi.fn().mockRejectedValue(new Error('allocation failed'));
    const requestAdapter = vi.fn().mockResolvedValue({ features: new Set(), limits: {}, requestDevice });
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    await expect(createGfxDevice(vi.fn())).rejects.toThrow('allocation failed');
    expect(requestAdapter).toHaveBeenCalledTimes(1);
});

it('limits outstanding GPU frames and releases capacity after completion or loss', async () => {
    const { FrameQueue } = await import('../../../.cache/noclip/apps/noclip/viewer/src/viewer/frame-queue');
    const frames = new FrameQueue();
    let complete!: () => void, fail!: (reason: Error) => void;
    const first = new Promise<void>(resolve => { complete = resolve; });
    const second = new Promise<void>((_, reject) => { fail = reject; });
    const queue = { onSubmittedWorkDone: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second) };
    expect(frames.full).toBe(false);
    frames.submitted(queue);
    expect(frames.full).toBe(false);
    frames.submitted(queue);
    expect(frames.full).toBe(true);
    complete();
    await Promise.resolve();
    expect(frames.full).toBe(false);
    fail(new Error('device lost'));
    await Promise.resolve();
    expect(frames.full).toBe(false);
});
