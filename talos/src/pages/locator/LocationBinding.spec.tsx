import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLocator } from '@/pages/map/useLocator';
import { SESSION_REVALIDATE_EVENT } from '@/services/auth/sessionEvents';
import { getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { readEFTrackerConf } from '@/services/endfield';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import { installResizeObserver } from '../../../test-support/browser';
import { deferred } from '../../../test-support/pages';
import LocationBinding from './LocationBinding';

vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => key, useLocale: () => 'en-US' }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document, getOpenerDocument: () => document }));
vi.mock('@/component/effects/AdaptiveLinearBlur', () => ({ default: () => null }));

const network = vi.fn<typeof fetch>();
const uid = 'first';
const role = { roleId: 'one', serverId: 2, nickname: 'One', level: 1, serverName: 'Europe', serverType: 'official', isDefault: true };
const binding = { ...role, bound: true, enabled: true, provider: 'skport', bindingVersion: 1 } as const;
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const bind = () => button('locator.binding.bind');
const bindingPayload = (path: string): unknown => {
    const body = network.mock.calls.find(([url]) => typeof url === 'string' && url.endsWith(`/${path}`))?.[1]?.body;
    return typeof body === 'string' ? JSON.parse(body) : undefined;
};
const reply = (pending: ReturnType<typeof deferred<Response>>, data: unknown) => act(() => {
    pending.resolve(Response.json(data));
    return pending.promise;
});
const clickAndFlush = (target: HTMLButtonElement) => act(() => {
    fireEvent.click(target);
    return Promise.resolve();
});
const enterToken = async () => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'token' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
};

beforeEach(() => {
    vi.useFakeTimers();
    installResizeObserver();
    vi.stubGlobal('fetch', network.mockReset());
    useAuthStore.getState().setSessionUser({ uid: uid, nickname: 'First' });
});

afterEach(() => {
    cleanup();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useLocatorStore.setState(useLocatorStore.getInitialState(), true);
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('binds a single role without showing or fetching heatmap settings', async () => {
    const exchange = deferred<Response>(), submit = deferred<Response>();
    network.mockReturnValueOnce(exchange.promise).mockReturnValueOnce(submit.promise);
    const close = vi.fn();
    render(<LocationBinding open modalSize="full" onClose={close} />);
    await enterToken();
    expect(screen.queryByText(/heatmap\./)).toBeNull();
    expect(network).not.toHaveBeenCalled();
    expect(bind().disabled).toBe(false);

    fireEvent.click(bind());
    expect(button('common.loading').disabled).toBe(true);
    await reply(exchange, { flowId: 'single', roles: [role] });
    expect(network.mock.calls[1][0]).toContain('/bind-role');
    expect(bindingPayload('exchange-token')).toMatchObject({ expectedUid: uid });
    expect(bindingPayload('bind-role')).toMatchObject({ expectedUid: uid });
    expect(useLocatorStore.getState().viewMode).toBe('off');
    await reply(submit, { binding });
    expect(readEFTrackerConf()).toMatchObject({ bindingUid: uid, roleId: role.roleId, enabled: true });
    expect(useLocatorStore.getState().viewMode).toBe('tracking');
    expect(close).toHaveBeenCalledOnce();
});

it('confirms an import-only role without heatmap controls', async () => {
    const roles = [role, { ...role, roleId: 'two', nickname: 'Two', isDefault: false }];
    network.mockResolvedValueOnce(Response.json({ flowId: 'many', roles }))
        .mockResolvedValueOnce(Response.json({ binding }));
    const bound = vi.fn();
    render(<LocationBinding open enableLocatorOnBound={false} onBound={bound} onClose={vi.fn()} />);
    await enterToken();
    const confirm = () => button('locator.binding.bindOnly');
    await clickAndFlush(confirm());
    expect(screen.getByRole('button', { name: /Two/ })).toBeTruthy();
    expect(screen.queryByText(/heatmap\./)).toBeNull();
    await clickAndFlush(confirm());
    expect(bindingPayload('bind-role')).toMatchObject({ expectedUid: uid, flowId: 'many' });
    expect(bound).toHaveBeenCalledExactlyOnceWith(binding);
    expect(useLocatorStore.getState().viewMode).toBe('off');
});

it.each(['exchange-token', 'bind-role'])('stops when another tab changes the cookie before %s', async (path) => {
    const close = vi.fn(), bound = vi.fn();
    const importOnly = path === 'bind-role';
    if (importOnly) {
        network.mockResolvedValueOnce(Response.json({
            flowId: 'many', roles: [role, { ...role, roleId: 'two', nickname: 'Two', isDefault: false }],
        }));
    }
    network.mockResolvedValueOnce(Response.json({
        code: 'ENDFIELD_BINDING_ACCOUNT_MISMATCH', message: 'The signed-in account changed.',
    }, { status: 409 }));

    render(<LocationBinding open enableLocatorOnBound={!importOnly} onClose={close} onBound={bound} />);
    await enterToken();
    if (importOnly) await clickAndFlush(button('locator.binding.bindOnly'));
    await clickAndFlush(importOnly ? button('locator.binding.bindOnly') : bind());
    expect(bindingPayload(path)).toMatchObject({ expectedUid: uid });
    expect(screen.getByText('The signed-in account changed.')).toBeTruthy();
    expect(network).toHaveBeenCalledTimes(importOnly ? 2 : 1);
    expect(getCachedBinding(uid).hit).toBe(false);
    expect(readEFTrackerConf()).toBeNull();
    expect(useLocatorStore.getState().viewMode).toBe('off');
    expect(bound).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
});

it.each(['position', 'status'])('guards the first %s read if the cookie changes after binding', async (path) => {
    const submit = deferred<Response>();
    const revalidate = vi.fn(), bound = vi.fn();
    const newer = { ...binding, roleId: 'elsewhere', bindingVersion: 2 };
    network.mockResolvedValueOnce(Response.json({ flowId: 'single', roles: [role] }))
        .mockReturnValueOnce(submit.promise)
        .mockResolvedValueOnce(Response.json({ code: 'ENDFIELD_BINDING_ACCOUNT_MISMATCH' }, { status: 409 }));
    window.addEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    try {
        renderHook(() => useLocator(undefined, true));
        render(<LocationBinding open onClose={vi.fn()} onBound={bound} />);
        await enterToken();
        await clickAndFlush(bind());
        // A superseding selection forces a fresh status reconciliation instead of activation.
        if (path === 'status') setCachedBinding(uid, newer);
        await reply(submit, { binding });
        await act(() => vi.advanceTimersByTimeAsync(5000));
        expect(network).toHaveBeenCalledTimes(3);
        const [url, options] = network.mock.calls[2];
        const target = new URL(url instanceof Request ? url.url : url);
        expect(target.pathname).toBe(path === 'status' ? '/binding/v1/endfield/status' : '/locator/position');
        expect(target.href).not.toContain(uid);
        expect(new Headers(options?.headers).get('x-oem-expected-uid')).toBe(uid);
        expect(revalidate).toHaveBeenCalledOnce();
        expect(getCachedBinding(uid).value).toEqual(path === 'status' ? newer : binding);
        expect(useLocatorStore.getState()).toMatchObject({ viewMode: 'off', lastPosition: null, bindReq: 0, bannerKey: null });
        if (path === 'status') {
            expect(readEFTrackerConf()).toBeNull();
            expect(bound).not.toHaveBeenCalled();
        }
    } finally {
        window.removeEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    }
});

it('clears the token on reopen and discards a late exchange from another account', async () => {
    const exchange = deferred<Response>();
    network.mockReturnValueOnce(exchange.promise);
    const close = vi.fn();
    const view = render(<LocationBinding open onClose={close} />);
    await enterToken();
    expect(bind().disabled).toBe(false);
    view.rerender(<LocationBinding open={false} onClose={close} />);
    view.rerender(<LocationBinding open onClose={close} />);
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
    await enterToken();
    fireEvent.click(bind());
    act(() => useAuthStore.getState().setSessionUser({ uid: 'other', nickname: 'Other' }));
    await reply(exchange, { flowId: 'old', roles: [role] });
    expect(network).toHaveBeenCalledOnce();
    expect(readEFTrackerConf()).toBeNull();
});

it('does not submit a single role if the binding changed during token exchange', async () => {
    const exchange = deferred<Response>();
    network.mockReturnValueOnce(exchange.promise);
    render(<LocationBinding open onClose={vi.fn()} />);
    await enterToken();
    fireEvent.click(bind());
    setCachedBinding(uid, { ...binding, roleId: 'elsewhere' });
    await reply(exchange, { flowId: 'obsolete', roles: [role] });
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
    expect(network).toHaveBeenCalledOnce();
    expect(readEFTrackerConf()).toBeNull();
});
