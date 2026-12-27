import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ViewerApp, type GraphicsInfo } from '@endfield/noclip-viewer/host';
import { Failure } from './failure';
import { world } from './locale/data/ui/en-US.json';

// The renderer reads these WebGPU constants on import, before opening a device.
vi.hoisted(() => vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }));

const { failure } = world;

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

function openViewer() {
    let graphics: GraphicsInfo | undefined;
    render(
        <ViewerApp
            overlay={() => null}
            showSidePanels={false}
            graphics={info => { graphics = info; }}
            failureView={(reason, retry, reduced) =>
                <Failure reason={reason} retry={retry} reduced={reduced} graphics={graphics} />}
        />,
    );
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

it('stops repeating a removed D3D12 queue when explicit recovery fails with the same message', async () => {
    const message = 'D3D12 create command queue failed with DXGI_ERROR_DEVICE_REMOVED (0x887A0005)';
    const requestDevice = vi.fn().mockRejectedValue(new Error(message));
    const requestAdapter = vi.fn(() => Promise.resolve({
        info: { vendor: 'intel', architecture: 'gen-12lp' }, limits: {}, features: new Set(), requestDevice,
    }));
    vi.stubGlobal('navigator', { gpu: { requestAdapter }, userAgent: 'Windows NT 10.0 Chrome/158.0' });
    openViewer();
    const retry = await screen.findByRole('button', { name: failure.retryReduced });
    expect(requestDevice).toHaveBeenCalledOnce();
    fireEvent.click(retry);
    expect((await screen.findByRole('button')).textContent).toBe(failure.send);
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(screen.getByRole('heading').textContent).toBe(failure.title);
    expect(screen.getByText(failure.help.removed)).toBeTruthy();
    expect(requestDevice).toHaveBeenCalledTimes(2);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
});
