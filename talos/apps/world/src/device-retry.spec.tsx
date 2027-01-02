import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../../../.cache/noclip/apps/noclip/viewer/src/app';
import type { Viewer } from '../../../.cache/noclip/apps/noclip/viewer/src/viewer/viewer';
import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
import { Failure } from './failure';
import { world } from './locale/data/ui/en-US.json';

const create = vi.hoisted(() => vi.fn<typeof Viewer.create>());
vi.mock('../../../.cache/noclip/apps/noclip/viewer/src/viewer/viewer', () => ({
    Viewer: { create },
}));

afterEach(() => {
    cleanup();
    create.mockReset();
});

it.each([
    ['ID3D12Device::GetDeviceRemovedReason failed with DXGI_ERROR_DEVICE_HUNG (0x887A0006)', true],
    ['GPU pipeline validation failed', false],
] as const)('waits for a deliberate retry after %s', async (message, reduced) => {
    const loads: (boolean | void)[] = [];
    create.mockImplementation((_canvas, lost, _signal, _profile, _preference, beforeDevice) => {
        loads.push(beforeDevice?.(false));
        if (loads.length === 1) queueMicrotask(() => lost(message));
        return new Promise(() => {});
    });
    render(
        <App
            autoRecover
            overlay={() => null}
            failureView={(reason, retry) => (
                <button type="button" onClick={retry?.run}>{retry?.mode === 'reduced' ? 'Light' : 'Normal'} {reason}</button>
            )}
        />,
    );
    const button = await screen.findByRole('button');
    expect(button.textContent).toBe((reduced ? 'Light ' : 'Normal ') + message);
    expect(loads).toEqual([false]);
    expect(create.mock.calls[0][2].aborted).toBe(true);
    fireEvent.click(button);
    expect(loads).toEqual([false, reduced]);
    if (reduced) expect(create.mock.calls[1][4]).toBe('low-power');
});

it.each([
    ['Out of Memory', undefined, false],
    ['GPU pipeline compilation failed (render: mesh/prepass-lit/back/unorm16x4/unorm16x2, validation). Pipeline layout is not valid or created from different device',
        undefined, true],
    ['WebGL2 context lost.', 'webgl2', true],
] as const)('recovers automatically before showing %s', async (reason, backend, switchesToWebGL) => {
    let graphics: GraphicsInfo | undefined;
    let failRecovery: () => void = () => {};
    create.mockImplementation((_canvas, stopped, _signal, _profile, _preference, beforeDevice, report) => {
        const reduced = beforeDevice?.(false) === true;
        report?.({
            backend, stage: 'renderer', preference: 'default', reduced,
            progress: backend === 'webgl2' ? 0 : 4,
        });
        if (create.mock.calls.length === 1) queueMicrotask(() => stopped(reason));
        else failRecovery = () => stopped('GPU process crashed');
        return new Promise(() => {});
    });
    const fallback = vi.fn();
    render(
        <App
            autoRecover
            fallback={fallback}
            graphics={info => { graphics = info; }}
            overlay={() => null}
            failureView={(message, retry) =>
                <Failure reason={message} retry={retry} graphics={graphics} />}
        />,
    );
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(create.mock.calls[0][2].aborted).toBe(true);
    expect(create.mock.calls[1][0]).not.toBe(create.mock.calls[0][0]);
    if (reason === 'Out of Memory') expect(graphics?.reduced).toBe(true);
    if (switchesToWebGL) expect(create.mock.calls[1][8]).toMatchObject({ webgl: { reduced: true } });
    act(failRecovery);
    expect((await screen.findByRole('alert')).textContent).toBe('GPU process crashed');
    expect(create).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button').textContent).toBe(world.failure.send);
});

it.each(['AbortError', 'TimeoutError'])('stops an interrupted pipeline without opening another backend (%s)', async name => {
    const reason = `GPU pipeline compilation failed (render: mesh, ${name}). Operation interrupted`;
    create.mockImplementation((_canvas, stopped, _signal, _profile, _preference, _beforeDevice, report) => {
        report?.({ stage: 'renderer', preference: 'default' });
        queueMicrotask(() => stopped(reason));
        return new Promise(() => {});
    });
    render(<App autoRecover fallback={vi.fn()} overlay={() => null}
        failureView={message => <p role="alert">{message}</p>} />);
    expect((await screen.findByRole('alert')).textContent).toBe(reason);
    expect(create).toHaveBeenCalledOnce();
});

it.each(['hung', 'memory'] as const)('only switches a stalled WebGPU renderer to WebGL2 on request (%s)', async cause => {
    const hung = 'ID3D12Device::GetDeviceRemovedReason failed with DXGI_ERROR_DEVICE_HUNG (0x887A0006)';
    const timeout = 'GPU work timed out. Rendering has stopped.';
    create.mockImplementation((_canvas, stopped, _signal, _profile, _preference, beforeDevice, report, _fallback, recovery) => {
        const reduced = beforeDevice?.(false) === true;
        if (recovery?.webgl) {
            report?.({ backend: 'webgl2', stage: 'renderer', preference: 'default', reduced, failure: 'queue-timeout' });
            queueMicrotask(() => stopped(timeout));
        } else {
            report?.({ stage: 'renderer', preference: 'high-performance', reduced, progress: reduced ? 3 : 393,
                failure: cause === 'hung' ? 'device-lost' : reduced ? 'queue-timeout' : 'out-of-memory' });
            queueMicrotask(() => stopped(cause === 'hung' ? hung : reduced ? timeout : 'Out of Memory'));
        }
        return new Promise(() => {});
    });
    render(<App autoRecover fallback={vi.fn()} overlay={() => null}
        failureView={(reason, retry) => <Failure reason={reason} retry={retry} />} />);
    expect((await screen.findByRole('alert')).textContent).toBe(cause === 'hung' ? hung : timeout);
    const count = cause === 'hung' ? 1 : 2;
    expect(create).toHaveBeenCalledTimes(count);
    fireEvent.click(screen.getByRole('button', { name: world.failure.retryWebGL2 }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(timeout));
    expect(create).toHaveBeenCalledTimes(count + 1);
    expect(create.mock.calls[count][0]).not.toBe(create.mock.calls[count - 1][0]);
    expect(create.mock.calls[count][8]?.webgl).toMatchObject({ reduced: true });
    expect(screen.getByRole('button').textContent).toBe(world.failure.send);
});

it('gives a declined WebGL2 context one fresh canvas after a Vulkan pipeline failure', async () => {
    const reason = 'GPU pipeline compilation failed (render: mesh/opaque, internal). VK_ERROR_INITIALIZATION_FAILED';
    create.mockImplementation((_canvas, stopped, _signal, _profile, _preference, _beforeDevice, report, _fallback, recovery) => {
        if (!recovery?.webgl) {
            report?.({ stage: 'renderer', preference: 'high-performance', failure: 'pipeline-error' });
            queueMicrotask(() => stopped(reason));
        } else {
            report?.({ backend: 'webgl2', stage: 'adapter', preference: 'default', reduced: true, failure: 'no-context' });
            queueMicrotask(() => stopped(reason + '\nWebGL2: No context'));
        }
        return new Promise(() => {});
    });
    render(<App autoRecover fallback={vi.fn()} overlay={() => null}
        failureView={(message, retry) => <Failure reason={message} retry={retry} />} />);
    expect((await screen.findByRole('alert')).textContent).toContain('VK_ERROR_INITIALIZATION_FAILED');
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2][0]).not.toBe(create.mock.calls[1][0]);
    expect(create.mock.calls[2][8]?.webgl).toEqual({ reason, reduced: true, from: 'pipeline-error' });
    expect(screen.getByRole('button').textContent).toBe(world.failure.send);
});

it('stops after memory failures on both lower-load backends', async () => {
    const aborted: AbortSignal[] = [];
    create.mockImplementation((_canvas, stopped, signal, _profile, _preference, beforeDevice, report, _fallback, recovery) => {
        const backend = recovery?.webgl ? 'webgl2' : undefined;
        aborted.push(signal);
        report?.({ backend, stage: 'renderer', preference: 'default', reduced: beforeDevice?.(false) === true });
        queueMicrotask(() => stopped('Out of Memory'));
        return new Promise(() => {});
    });
    render(<App autoRecover fallback={vi.fn()} overlay={() => null}
        failureView={(reason, retry, attempts) =>
            <Failure reason={reason} retry={retry} attempts={attempts} />} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Out of Memory');
    expect(aborted).toHaveLength(3);
    expect(aborted.every(signal => signal.aborted)).toBe(true);
    expect(create.mock.calls.map(call => call[8])).toEqual([
        undefined, { reduced: true, webgl: undefined },
        { reduced: true, webgl: { reason: 'Out of Memory', from: 'out-of-memory', reduced: true } },
    ]);
    expect(screen.getByRole('button').textContent).toBe(world.failure.send);
});
