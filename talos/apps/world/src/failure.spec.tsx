import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Viewer, ViewerApp, type GraphicsInfo, type OpenFallback } from '@endfield/noclip-viewer/host';
import { prepareAdapter } from '@endfield/noclip-viewer/package-source';
import { Failure } from './failure';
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

it('switches to WebGL2 on a fresh canvas after a repeated D3D12 queue removal', async () => {
    const message = 'D3D12 create command queue failed with DXGI_ERROR_DEVICE_REMOVED (0x887A0005)';
    const requestDevice = vi.fn().mockRejectedValue(new Error(message));
    const requestAdapter = vi.fn(() => Promise.resolve({
        info: { vendor: 'intel', architecture: 'gen-12lp' }, limits: {}, features: new Set(), requestDevice,
    }));
    vi.stubGlobal('navigator', { gpu: { requestAdapter }, userAgent: 'Windows NT 10.0 Chrome/159.0' });
    const fallback = vi.fn<OpenFallback>().mockRejectedValue(new DOMException('No floating-point targets', 'NotSupportedError'));
    openViewer(fallback);
    const retry = await screen.findByRole('button', { name: failure.retryReduced });
    expect(requestDevice).toHaveBeenCalledOnce();
    fireEvent.click(retry);
    const useWebGL = await screen.findByRole('button', { name: failure.retryWebGL2 });
    expect(screen.queryByRole('button', { name: failure.retryReduced })).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(screen.getByRole('heading').textContent).toBe(failure.title);
    expect(screen.getByText(failure.help.removed)).toBeTruthy();
    expect(requestDevice).toHaveBeenCalledTimes(2);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
    const oldCanvas = document.querySelector('canvas');
    fireEvent.click(useWebGL);
    expect((await screen.findByRole('alert')).textContent)
        .toBe(message + '\nWebGL2: No floating-point targets');
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback.mock.calls[0][0]).not.toBe(oldCanvas);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    expect(requestDevice).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button').textContent).toBe(failure.send);
});

it('offers one fresh WebGL2 context attempt when context creation is declined', async () => {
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
    const retry = await screen.findByRole('button', { name: failure.retryReduced });
    expect(screen.getByRole('alert').textContent).toContain('Too many active contexts');
    expect(contexts).toHaveBeenCalledOnce();
    const oldCanvas = document.querySelector('canvas');
    fireEvent.click(retry);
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
