import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../../../integrations/noclip/source/apps/noclip/viewer/src/app';
import type { Viewer } from '../../../integrations/noclip/source/apps/noclip/viewer/src/viewer/viewer';

const create = vi.hoisted(() => vi.fn<typeof Viewer.create>());
vi.mock('../../../integrations/noclip/source/apps/noclip/viewer/src/viewer/viewer', () => ({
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
            failureView={(reason, retry, lighter) => (
                <button type="button" onClick={retry}>{lighter ? 'Light' : 'Normal'} {reason}</button>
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
