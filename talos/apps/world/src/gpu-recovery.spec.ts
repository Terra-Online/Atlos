import { afterEach, expect, it, vi } from 'vitest';
import { isWindowsChrome } from '@/platform/platform';
import { createGfxDevice } from '../../../.cache/noclip/apps/noclip/viewer/src/gfx/device';
import { PipelineCache } from '../../../.cache/noclip/apps/noclip/viewer/src/gfx/pipeline-cache';
import { canWarmBlocks, nextPreference, prepareAdapter } from '../../../.cache/noclip/apps/noclip/viewer/src/gfx/preferred-adapter';
import { guardedAdapter, limitOptions, outputSize } from '../../../.cache/noclip/apps/noclip/viewer/src/gfx/workload';
import { DEFAULT_OPTIONS } from '../../../.cache/noclip/apps/noclip/viewer/src/viewer/options';
import { splitInstances } from '../../../.cache/noclip/apps/noclip/viewer/src/render/core/limits';
import { FrameQueue } from '../../../.cache/noclip/apps/noclip/viewer/src/viewer/frame-queue';
import { Timeline } from './webgl/readback';
import type { Programs } from './webgl/program';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('splits the mesh instance layout when a device grants a lower vertex storage limit', () => {
    const limits = { maxStorageBuffersPerShaderStage: 44, maxStorageBuffersInVertexStage: 8 };
    expect(splitInstances(limits)).toBe(true);
    expect(splitInstances({ ...limits, maxStorageBuffersInVertexStage: 44 })).toBe(false);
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
    expect(options).toMatchObject({ budgetMiB: 2048, shadows: true, maxTexels: 0, irradiance: true });
    limitOptions(options, true);
    expect(options).toMatchObject({ budgetMiB: 384, shadows: false, maxTexels: 1024, irradiance: false });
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

it('opens a low-power adapter on the first visit when the preferred and default lookups are empty', async () => {
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const requestDevice = vi.fn().mockResolvedValue(device);
    const requestAdapter = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ features: new Set(), limits: { maxBufferSize: 2 ** 30 }, requestDevice });
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const result = await createGfxDevice(vi.fn());
    expect(result.device).toBe(device);
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'high-performance' }], [], [{ powerPreference: 'low-power' }]]);
    expect(requestDevice).toHaveBeenCalledExactlyOnceWith({ requiredFeatures: [], requiredLimits: {} });
});

it('can still open a default device when a browser rejects the power preference on retry', async () => {
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const requestDevice = vi.fn().mockResolvedValue(device);
    const requestAdapter = vi.fn().mockRejectedValueOnce(new TypeError('unsupported powerPreference'))
        .mockResolvedValueOnce({ features: new Set(), limits: {}, requestDevice });
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const result = await createGfxDevice(vi.fn(), false, 'low-power');
    expect(result.device).toBe(device);
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'low-power' }], []]);
    expect(requestDevice).toHaveBeenCalledOnce();
});

it('continues to the compatibility probe when a browser rejects core discovery', async () => {
    const unsupported = new DOMException('unsupported feature level', 'NotSupportedError');
    const requestDevice = vi.fn();
    const requestAdapter = vi.fn().mockRejectedValueOnce(unsupported).mockRejectedValueOnce(unsupported)
        .mockRejectedValueOnce(unsupported).mockResolvedValueOnce({ features: new Set(), limits: {}, requestDevice });
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    await expect(createGfxDevice(vi.fn())).rejects.toThrow('requires core WebGPU');
    expect(requestAdapter).toHaveBeenLastCalledWith({ featureLevel: 'compatibility' });
    expect(requestDevice).not.toHaveBeenCalled();
});

it('requests only the default adapter on a recovery attempt', async () => {
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const adapter = { features: new Set(), limits: {}, info: {}, requestDevice: vi.fn().mockResolvedValue(device) };
    const requestAdapter = vi.fn().mockResolvedValue(adapter);
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const gfx = await createGfxDevice(vi.fn(), false, true);
    expect(requestAdapter.mock.calls).toEqual([[]]);
    expect(gfx.recovery).toBe(true);
    expect(gfx.guarded).toBe(false);
});

it.each([true, false])('explicit GPU-loss retry requests an alternate adapter (available %s)', async available => {
    const requestDevice = vi.fn().mockResolvedValue({ lost: new Promise(() => {}), addEventListener: vi.fn() });
    const adapter = { requestDevice, features: new Set(), limits: { maxColorAttachmentBytesPerSample: 64 } };
    const requestAdapter = vi.fn().mockResolvedValueOnce(available ? adapter : null).mockResolvedValue(adapter);
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const gfx = await createGfxDevice(vi.fn(), false, 'low-power');
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'low-power' }], ...(available ? [] : [[]])]);
    expect(requestDevice).toHaveBeenCalledTimes(1);
    expect(requestDevice).toHaveBeenCalledWith({ requiredFeatures: [], requiredLimits: {} });
    expect(gfx.recovery).toBe(true);
});

it('changes the power preference after a failed recovery without reusing the lost device', async () => {
    const removed = new Error('DXGI_ERROR_DEVICE_REMOVED (0x887A0005)');
    const broken = { features: new Set(), limits: {}, requestDevice: vi.fn().mockRejectedValue(removed) };
    const healthy = {
        features: new Set(['texture-compression-bc']), limits: { maxBufferSize: 2 ** 30 },
        requestDevice: vi.fn().mockResolvedValue({ lost: new Promise(() => {}), addEventListener: vi.fn() }),
    };
    const requestAdapter = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(healthy);
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const first = nextPreference(false);
    await expect(createGfxDevice(vi.fn(), false, first)).rejects.toBe(removed);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    await createGfxDevice(vi.fn(), false, nextPreference(first));
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'low-power' }], [{ powerPreference: 'high-performance' }]]);
    expect(broken.requestDevice).toHaveBeenCalledTimes(1);
    expect(healthy.requestDevice).toHaveBeenCalledWith({ requiredLimits: {}, requiredFeatures: ['texture-compression-bc'] });
});

it.each([true, false])('checks core support before allocating from a compatibility lookup (core %s)', async core => {
    const requestDevice = vi.fn().mockResolvedValue({ lost: new Promise(() => {}), addEventListener: vi.fn() });
    const features = new Set(core ? ['core-features-and-limits'] : []);
    const requestAdapter = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ requestDevice, features, limits: {} });
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const graphics = vi.fn();
    const opening = createGfxDevice(vi.fn(), false, 'low-power', undefined, undefined, graphics);
    if (core) {
        await opening;
        expect(requestDevice).toHaveBeenCalledWith({ requiredFeatures: ['core-features-and-limits'], requiredLimits: {} });
    } else {
        await expect(opening).rejects.toThrow('requires core WebGPU');
        expect(requestDevice).not.toHaveBeenCalled();
        expect(graphics).toHaveBeenLastCalledWith(expect.objectContaining({ compatibilityOnly: true }));
    }
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'low-power' }], [], [{ featureLevel: 'compatibility' }]]);
});

it('ignores late texture capabilities from an abandoned adapter', async () => {
    const first = Promise.withResolvers<{ features: Set<string> }>();
    const device = { lost: new Promise(() => {}), addEventListener: vi.fn() };
    const adapter = { features: new Set(), limits: {}, requestDevice: () => Promise.resolve(device) };
    const requestAdapter = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(adapter);
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    prepareAdapter();
    prepareAdapter();
    await createGfxDevice(vi.fn(), false, true);
    first.resolve({ features: new Set(['texture-compression-bc']) });
    await first.promise;
    await Promise.resolve();
    expect(requestAdapter.mock.calls).toEqual([[{ powerPreference: 'high-performance' }], []]);
    expect(canWarmBlocks()).toBe(false);
});

it.each([
    ['internal', 'transient compiler error', 2],
    ['validation', 'bad binding', 1],
    ['internal', 'DXGI_ERROR_DEVICE_HUNG (0x887A0006)', 1],
    ['internal', 'GPU driver reset', 1],
    ['internal', 'GPU process crashed', 1],
    ['internal', 'TimeoutError: compilation interrupted', 1],
    ['internal', 'out of memory', 1],
] as const)('bounds pipeline recovery and reports the failed pass for %s / %s', async (reason, message, calls) => {
    class Failure extends Error {
        readonly reason = reason;
    }
    vi.stubGlobal('GPUPipelineError', Failure);
    const error = new Failure(message);
    const compile = vi.fn().mockRejectedValue(error);
    const device = {
        lost: new Promise(() => {}), addEventListener: vi.fn(), createComputePipelineAsync: compile,
        createShaderModule: vi.fn().mockReturnValue({ label: 'test' }),
    };
    const adapter = { features: new Set(), limits: {}, requestDevice: () => Promise.resolve(device) };
    vi.stubGlobal('navigator', { gpu: {
        requestAdapter: () => Promise.resolve(adapter), getPreferredCanvasFormat: () => 'bgra8unorm',
    } });
    const gfx = await createGfxDevice(vi.fn());
    const stop = vi.fn();
    const cache = new PipelineCache(gfx.device, false, stop);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
        const descriptor = { layout: 'auto', compute: { module: cache.module('test', '') } } as const;
        const first = cache.prepareCompute('mip feedback', () => descriptor);
        expect(cache.prepareCompute('mip feedback', () => descriptor)).toBe(first);
        await expect(first).rejects.toBe(error);
        await expect(cache.prepareCompute('another', () => descriptor)).rejects.toHaveProperty('name', 'AbortError');
        expect(compile).toHaveBeenCalledTimes(calls);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stop.mock.calls[0][0]).toContain('mip feedback');
        expect(stop.mock.calls[0][0]).toContain(message);
    } finally {
        log.mockRestore();
        warn.mockRestore();
    }
});

it.each([false, true])('only widens the queue for confirmed 100 ms batches (batched=%s)', async batched => {
    vi.useFakeTimers();
    const frames = new FrameQueue();
    const pending: PromiseWithResolvers<undefined>[] = [];
    const draw = () => {
        const work = Promise.withResolvers<undefined>();
        pending.push(work);
        frames.submitted({ onSubmittedWorkDone: () => work.promise });
    };
    const refresh = (count: number) => {
        for (let i = 0; i < count; i++) {
            vi.advanceTimersByTime(10);
            frames.request(draw);
        }
    };
    const complete = async () => {
        const work = pending.shift()!;
        work.resolve(undefined);
        await work.promise;
    };
    draw();
    vi.advanceTimersByTime(150);
    await complete();
    draw();
    for (let batch = 0; batch < 10; batch++) {
        refresh(10);
        const count = pending.length;
        if (batch < 2) expect(count).toBe(1);
        expect(count).toBeLessThanOrEqual(6);
        await complete();
        if (batched) {
            // A new draw can delay the second callback in a busy scene.
            if (count > 1) vi.advanceTimersByTime(15);
            for (let i = 1; i < count; i++) await complete();
        } else expect(pending.length).toBeLessThanOrEqual(2);
    }
    refresh(20);
    if (!batched) {
        expect(pending.length).toBeLessThanOrEqual(2);
        return;
    }
    expect(pending).toHaveLength(6);
    await complete();
    refresh(10);
    await complete();
    expect(pending).toHaveLength(4);
    while (pending.length > 1) await complete();
    expect(frames.full).toBe(true);
    frames.cancel();
    await complete();
    refresh(3);
    expect(pending).toHaveLength(2);
});

it.each(['signaled', 'pending', 'lost'])('checks the guarded WebGL2 fence at the deadline (%s)', async state => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { hidden: false });
    const gl = {
        SYNC_GPU_COMMANDS_COMPLETE: 0x9117, TIMEOUT_EXPIRED: 0x911b, WAIT_FAILED: 0x911d,
        fenceSync: vi.fn(() => ({})), clientWaitSync: vi.fn(() => 0x911b),
        flush: vi.fn(), deleteSync: vi.fn(), isContextLost: () => state === 'lost',
    };
    const timeline = new Timeline({ gl } as unknown as Programs);
    const render = vi.fn(), stall = vi.fn(), fail = vi.fn();
    const frames = new FrameQueue(stall, true, fail);
    const work = timeline.completed();
    frames.submitted({ onSubmittedWorkDone: () => work, pollSubmittedWork: promise => timeline.poll(promise) });
    frames.request(render);
    await Promise.resolve();
    // The watchdog runs before the polling timer due on the same tick.
    vi.advanceTimersByTime(1249);
    expect(stall).not.toHaveBeenCalled();
    if (state !== 'pending') gl.clientWaitSync.mockReturnValue(state === 'lost' ? gl.WAIT_FAILED : 0x911a);
    await vi.advanceTimersByTimeAsync(1);
    expect(render).toHaveBeenCalledTimes(state === 'signaled' ? 1 : 0);
    expect(stall).toHaveBeenCalledTimes(state === 'pending' ? 1 : 0);
    expect(frames.fenceWaitMs).toBe(state === 'pending' ? 1250 : undefined);
    expect(fail).toHaveBeenCalledTimes(state === 'lost' ? 1 : 0);
    if (state === 'lost') expect(fail).toHaveBeenCalledWith('WebGL2 context lost.');
    timeline.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(gl.deleteSync).toHaveBeenCalledTimes(1);
    expect(timeline.poll(work)).toBeUndefined();
});

it('stops without another animation callback and ignores hidden time and late completions', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { hidden: false });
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
    const lost = vi.fn();
    const frames = new FrameQueue(undefined, false, lost);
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
    expect(lost).toHaveBeenCalledWith('device lost');
    const draw = vi.fn();
    frames.request(draw);
    expect(draw).not.toHaveBeenCalled();
});

it.each([
    ['DXGI_ERROR_DEVICE_REMOVED (0x887A0005)', 'device-removed'],
    ['DXGI_ERROR_DEVICE_HUNG (0x887A0006)', undefined],
] as const)('handles %s reported via validation and device.lost only once', async (code, failure) => {
    const done = Promise.withResolvers<{ reason: string; message: string }>();
    const device = Object.assign(new EventTarget(), { lost: done.promise });
    const adapter = { features: new Set(), limits: {}, requestDevice: () => Promise.resolve(device) };
    vi.stubGlobal('navigator', { gpu: {
        requestAdapter: () => Promise.resolve(adapter),
        getPreferredCanvasFormat: () => 'bgra8unorm',
    } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lost = vi.fn();
    try {
        await createGfxDevice(lost);
        const fail = (message: string) => device.dispatchEvent(
            Object.assign(new Event('uncapturederror'), { error: { message } }),
        );
        fail('Ordinary validation error');
        expect(lost).not.toHaveBeenCalled();
        const message = 'GetDeviceRemovedReason failed with ' + code;
        fail(message);
        if (failure) expect(lost).toHaveBeenCalledWith(message, failure);
        else expect(lost).toHaveBeenCalledWith(message);
        done.resolve({ reason: 'unknown', message });
        await done.promise;
        expect(lost).toHaveBeenCalledTimes(1);
    } finally {
        log.mockRestore();
    }
});
