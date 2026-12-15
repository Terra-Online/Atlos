import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { readEFTrackerConf } from '@/services/endfield';
import { useAuthStore } from '@/store/auth';
import { requestEndfieldBinding, useLocatorStore } from '@/store/locator';
import { installResizeObserver } from '../../../test-support/browser';
import EndfieldBindingHost from './EndfieldBindingHost';

vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => key, useLocale: () => 'en-US' }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('@/component/effects/AdaptiveLinearBlur', () => ({ default: () => null }));

afterEach(() => {
    cleanup();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useLocatorStore.setState(useLocatorStore.getInitialState(), true);
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('discards a pending import on account change and preserves a new request across session refresh', async () => {
    vi.useFakeTimers();
    installResizeObserver();
    const preference = { enabled: false, revision: 1, noticeVersion: 'heatmap-v1' };
    const role = { serverId: 2, roleId: 'second-role', nickname: 'Second', level: 1, serverName: 'Europe', serverType: 'official', isDefault: true };
    const network = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ ...preference, uid: 'first' }))
        .mockResolvedValueOnce(Response.json({ ...preference, uid: 'second' }))
        .mockResolvedValueOnce(Response.json({ flowId: 'flow', roles: [role] }))
        .mockResolvedValueOnce(Response.json({ binding: { ...role, provider: 'skport', bound: true, enabled: true, bindingVersion: 1 } }));
    vi.stubGlobal('fetch', network);
    const first = vi.fn(), second = vi.fn();
    useAuthStore.getState().setSessionUser({ uid: 'first', nickname: 'First' });
    render(<EndfieldBindingHost />);
    act(() => requestEndfieldBinding({ enableLocator: false, onBound: first }));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByRole('dialog')).toBeTruthy();

    act(() => useAuthStore.getState().setSessionUser({ uid: 'second', nickname: 'Second' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(network).toHaveBeenCalledOnce();

    act(() => requestEndfieldBinding({ enableLocator: false, onBound: second }));
    act(() => useAuthStore.getState().updateSessionUser({ uid: 'second', nickname: 'Updated' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'account-token' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bindOnly' }));
        return Promise.resolve();
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(readEFTrackerConf()).toMatchObject({ bindingUid: 'second', roleId: role.roleId, enabled: false });
    expect(useLocatorStore.getState().viewMode).toBe('off');
});
