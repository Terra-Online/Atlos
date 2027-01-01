import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Viewer, ViewerApp, type GraphicsInfo, type OpenFallback } from '@endfield/noclip-viewer/host';
import { prepareAdapter } from '@endfield/noclip-viewer/package-source';
import { Failure, RecoveredReport } from './failure';
import { worldIssue } from './issue';
import { world } from './locale/data/ui/en-US.json';
import { open as openWebGL } from './webgl/device';

// The renderer reads these WebGPU constants on import, before opening a device.
vi.hoisted(() => vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }));

const { failure } = world;

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function openViewer(fallback?: OpenFallback) {
    let graphics: GraphicsInfo | undefined;
    render(
        <ViewerApp
            fallback={fallback}
            autoRecover
            overlay={() => null}
            showSidePanels={false}
            graphics={info => { graphics = info; }}
            failureView={(reason, retry) =>
                <Failure reason={reason} retry={retry} graphics={graphics} />}
        />,
    );
    return () => graphics;
}

it('reports unsupported Android WebGPU directly after discovery without another retry', async () => {
    const requestAdapter = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('navigator', {
        gpu: { requestAdapter },
        userAgent: 'Linux; Android 16 Chrome/146.0 Mobile VivoBrowser/32.0',
    });
    openViewer();
    expect(await screen.findByRole('heading', { name: failure.unsupported })).toBeTruthy();
    expect(screen.getByText(/Chrome 121/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('No usable WebGPU adapter');
    expect(screen.queryByText(/hardware acceleration|chrome:\/\/settings/i)).toBeNull();
    expect(screen.getByRole('button').textContent).toBe(failure.send);
    expect(requestAdapter.mock.calls).toEqual([
        [{ powerPreference: 'high-performance' }], [],
        [{ powerPreference: 'low-power' }], [{ featureLevel: 'compatibility' }],
    ]);
});

it('tries WebGL2 once after empty Huawei adapter discovery and keeps both failures visible', async () => {
    const requestAdapter = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('navigator', {
        gpu: { requestAdapter },
        userAgent: 'Linux; Android 12; HarmonyOS Chrome/132.0 HuaweiBrowser/17.10 Mobile',
    });
    const fallback = vi.fn<OpenFallback>().mockRejectedValue(new DOMException('No context', 'NotSupportedError'));
    prepareAdapter();
    const graphics = openViewer(fallback);
    const reason = (await screen.findByRole('alert')).textContent!;
    expect(reason).toBe('No usable WebGPU adapter is available.\nWebGL2: No context');
    expect(screen.getByRole('heading').textContent).toBe(failure.unsupported);
    expect(screen.getByText(/WebGPU or WebGL2/).textContent).not.toContain('chrome://');
    expect(screen.getByRole('button').textContent).toBe(failure.send);
    expect(worldIssue(reason, 'zh-CN', graphics()).issue?.stage)
        .toBe('adapter / default / no-adapter / webgl2 / unsupported');
    expect(fallback).toHaveBeenCalledOnce();
    expect(requestAdapter).toHaveBeenCalledTimes(4);
});

it('leaves a temporary WebGL2 loading error retryable without restarting automatically', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mobile' });
    const fallback = vi.fn<OpenFallback>().mockRejectedValue(new TypeError('Module fetch failed'));
    const graphics = openViewer(fallback);
    const retry = await screen.findByRole('button', { name: failure.retry });
    expect(screen.getByText(failure.help.webgl)).toBeTruthy();
    expect(graphics()).toMatchObject({ backend: 'webgl2', fallbackFrom: 'no-api' });
    expect(fallback).toHaveBeenCalledOnce();
    fireEvent.click(retry);
    expect((await screen.findByRole('alert')).textContent).toContain('Module fetch failed');
    expect(fallback).toHaveBeenCalledTimes(2);
});

it.each([true, false])('uses WebGL2 for startup failures before a renderer owns the canvas (compatibility only %s)', async compatibilityOnly => {
    const requestDevice = vi.fn().mockRejectedValue(new DOMException('Feature unsupported', 'OperationError'));
    const adapter = { features: new Set(), limits: {}, requestDevice };
    const requestAdapter = vi.fn((options?: GPURequestAdapterOptions) =>
        Promise.resolve(!compatibilityOnly || options?.featureLevel === 'compatibility' ? adapter : null));
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    const fallback = vi.fn<OpenFallback>().mockRejectedValue(new DOMException('No context', 'NotSupportedError'));
    const graphics = openViewer(fallback);
    expect((await screen.findByRole('alert')).textContent).toContain('WebGL2: No context');
    expect(graphics()?.fallbackFrom).toBe(compatibilityOnly ? 'compatibility-only' : 'device');
    expect(requestDevice).toHaveBeenCalledTimes(compatibilityOnly ? 0 : 1);
    expect(fallback).toHaveBeenCalledOnce();
});

it('does not open WebGL2 for an aborted adapter lookup or a crashed GPU process', async () => {
    const pending = Promise.withResolvers<null>();
    const requestAdapter = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('GPU process crashed'));
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
    const fallback = vi.fn<OpenFallback>();
    const open = (signal: AbortSignal) => Viewer.create(document.createElement('canvas'), vi.fn(),
        signal, false, false, undefined, undefined, fallback);
    const abort = new AbortController();
    const first = open(abort.signal);
    abort.abort();
    pending.resolve(null);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    prepareAdapter();
    await expect(open(new AbortController().signal)).rejects.toThrow('GPU process crashed');
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
});

it('releases an unusable WebGPU canvas before trying WebGL2 on a new one', async () => {
    const device = {
        limits: { maxColorAttachmentBytesPerSample: 64 }, lost: new Promise(() => {}),
        addEventListener: vi.fn(), destroy: vi.fn(),
    };
    const requestDevice = vi.fn().mockResolvedValue(device);
    const requestAdapter = vi.fn().mockResolvedValue({ limits: {}, features: new Set(), requestDevice });
    vi.stubGlobal('navigator', { gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' } });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const fallback = vi.fn<OpenFallback>().mockRejectedValue(new DOMException('No floating-point targets', 'NotSupportedError'));
    const graphics = openViewer(fallback);
    const message = (await screen.findByRole('alert')).textContent;
    expect(message).toContain("couldn't get a WebGPU canvas context");
    expect(context).toHaveBeenCalledWith('webgpu');
    expect(device.destroy).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback.mock.calls[0][0]).not.toBe(context.mock.instances[0]);
    expect(graphics()).toMatchObject({ backend: 'webgl2', reduced: true, fallbackFrom: 'no-context' });
    expect(requestDevice).toHaveBeenCalledOnce();
});

it('automatically switches to lower-load WebGL2 on a fresh canvas after D3D12 queue removal', async () => {
    const message = 'D3D12 create command queue failed with DXGI_ERROR_DEVICE_REMOVED (0x887A0005)';
    const requestDevice = vi.fn().mockRejectedValue(new Error(message));
    const requestAdapter = vi.fn(() => Promise.resolve({
        info: { vendor: 'intel', architecture: 'gen-12lp' }, limits: {}, features: new Set(), requestDevice,
    }));
    vi.stubGlobal('navigator', { gpu: { requestAdapter }, userAgent: 'Windows NT 10.0 Chrome/159.0' });
    const opening = Promise.withResolvers<Awaited<ReturnType<OpenFallback>>>();
    const fallback = vi.fn<OpenFallback>().mockReturnValue(opening.promise);
    const graphics = openViewer(fallback);
    const oldCanvas = document.querySelector('canvas');
    await waitFor(() => expect(fallback).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(graphics()).toMatchObject({ backend: 'webgl2', reduced: true, fallbackFrom: 'device-removed' });
    opening.reject(new DOMException('No floating-point targets', 'NotSupportedError'));
    expect((await screen.findByRole('alert')).textContent)
        .toBe(message + '\nWebGL2: No floating-point targets');
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback.mock.calls[0][0]).not.toBe(oldCanvas);
    expect(requestAdapter).toHaveBeenCalledOnce();
    expect(requestDevice).toHaveBeenCalledOnce();
    expect(screen.getByRole('button').textContent).toBe(failure.send);
});

it('allows a manual WebGL2 download retry without reopening a removed WebGPU device', async () => {
    const requestDevice = vi.fn().mockRejectedValue(new Error('DXGI_ERROR_DEVICE_REMOVED'));
    const requestAdapter = vi.fn().mockResolvedValue({ limits: {}, features: new Set(), requestDevice });
    vi.stubGlobal('navigator', { gpu: { requestAdapter }, userAgent: 'Trial browser' });
    const fallback = vi.fn<OpenFallback>().mockRejectedValue(new TypeError('Module fetch failed'));
    const graphics = openViewer(fallback);
    expect((await screen.findByRole('alert')).textContent).toContain('Module fetch failed');
    expect(fallback).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: failure.retryReduced }));
    expect((await screen.findByRole('alert')).textContent).toBe('DXGI_ERROR_DEVICE_REMOVED\nWebGL2: Module fetch failed');
    expect(graphics()).toMatchObject({ backend: 'webgl2', reduced: true });
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(requestDevice).toHaveBeenCalledOnce();
    expect(requestAdapter).toHaveBeenCalledOnce();
});

it('automatically tries one fresh WebGL2 context when context creation is declined', async () => {
    const requestAdapter = vi.fn().mockResolvedValue(null);
    vi.stubGlobal('navigator', {
        gpu: { requestAdapter },
        userAgent: 'X11; Linux x86_64 Chrome/135.0 XiaoMi/MiuiBrowser/20.6.1101221',
    });
    const contexts = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        const event = Object.assign(new Event('webglcontextcreationerror'), { statusMessage: 'Too many active contexts' });
        this.dispatchEvent(event);
        return null;
    });
    const graphics = openViewer(openWebGL);
    const oldCanvas = document.querySelector('canvas');
    const reason = (await screen.findByRole('alert')).textContent!;
    expect(reason).toContain('Too many active contexts');
    expect(screen.getByRole('button').textContent).toBe(failure.send);
    expect(screen.queryByRole('button', { name: failure.retryReduced })).toBeNull();
    expect(contexts).toHaveBeenCalledTimes(2);
    expect(contexts.mock.instances[1]).not.toBe(oldCanvas);
    expect(requestAdapter).toHaveBeenCalledTimes(4);
    expect(worldIssue(reason, 'zh-CN', graphics()).issue?.stage).toContain('reduced / no-context');
    expect(screen.getByText(failure.help.api)).toBeTruthy();
});

it('sends notes about a recovered issue only after the user submits the diagnostic form', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ticket: 'OEMIS-B123', threadId: '1' }));
    vi.stubGlobal('fetch', fetch);
    render(<RecoveredReport attempts={[{
        reason: 'WebGL2 context lost.',
        graphics: { backend: 'webgl2', stage: 'renderer', preference: 'default', progress: 0 },
    }]} />);
    fireEvent.click(screen.getByText(failure.recovered));
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(failure.notes), { target: { value: 'Xiaomi tablet, opened the map from the browser.' } });
    fireEvent.click(screen.getByRole('button', { name: failure.send }));
    await screen.findByText(/OEMIS-B123/);
    expect(fetch).toHaveBeenCalledOnce();
    const options = fetch.mock.calls[0][1];
    expect(options?.credentials).toBe('omit');
    expect(options?.body).toEqual(expect.stringContaining('Xiaomi tablet, opened the map from the browser.'));
});
