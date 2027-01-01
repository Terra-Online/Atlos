import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
    ['Out of Memory', undefined, world.failure.retryReduced],
    ['GPU pipeline compilation failed (render: mesh/prepass-lit/back/unorm16x4/unorm16x2, validation). Pipeline layout is not valid or created from different device',
        undefined, world.failure.retryWebGL2],
    ['WebGL2 context lost.', 'webgl2', world.failure.retryReduced],
] as const)('offers one deliberate recovery for %s', async (reason, backend, label) => {
    let graphics: GraphicsInfo | undefined;
    create.mockImplementation((_canvas, stopped, _signal, _profile, _preference, beforeDevice, report) => {
        const reduced = beforeDevice?.(false) === true;
        report?.({
            backend, stage: 'renderer', preference: 'default', reduced,
            progress: backend === 'webgl2' ? 0 : 4,
        });
        queueMicrotask(() => stopped(reason));
        return new Promise(() => {});
    });
    const fallback = vi.fn();
    render(
        <App
            fallback={fallback}
            graphics={info => { graphics = info; }}
            overlay={() => null}
            failureView={(message, retry) =>
                <Failure reason={message} retry={retry} graphics={graphics} />}
        />,
    );
    const retry = await screen.findByRole('button', { name: label });
    expect(screen.getByRole('alert').textContent).toBe(reason);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][2].aborted).toBe(true);
    fireEvent.click(retry);
    expect((await screen.findByRole('alert')).textContent).toBe(reason);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).not.toBe(create.mock.calls[0][0]);
    if (reason === 'Out of Memory') expect(graphics?.reduced).toBe(true);
    if (backend === 'webgl2') expect(create.mock.calls[1][8]).toMatchObject({ reduced: true });
    expect(screen.queryByRole('button', { name: label })).toBeNull();
});
