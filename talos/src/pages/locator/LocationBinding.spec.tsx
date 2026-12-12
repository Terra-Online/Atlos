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
const preference = { uid: 'first', enabled: true, revision: 0, noticeVersion: 'heatmap-v1' };
const optedOut = { ...preference, enabled: false, revision: 1 };
const role = { roleId: 'one', serverId: 2, nickname: 'One', level: 1, serverName: 'Europe', serverType: 'official', isDefault: true };
const binding = { ...role, bound: true, enabled: true, provider: 'skport', bindingVersion: 1 } as const;
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const contribute = () => button('heatmap.contribute');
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
    useAuthStore.getState().setSessionUser({ uid: preference.uid, nickname: 'First' });
});

afterEach(() => {
    cleanup();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useLocatorStore.setState(useLocatorStore.getInitialState(), true);
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('waits for the account preference and confirmed opt-out before single-role activation', async () => {
    const read = deferred<Response>(), write = deferred<Response>(), exchange = deferred<Response>(), submit = deferred<Response>();
    network.mockReturnValueOnce(read.promise).mockReturnValueOnce(write.promise)
        .mockReturnValueOnce(exchange.promise).mockReturnValueOnce(submit.promise);
    const close = vi.fn();
    render(<LocationBinding open modalSize="full" onClose={close} />);
    await enterToken();
    expect(bind().disabled).toBe(true);
    fireEvent.click(bind());
    expect(network).toHaveBeenCalledOnce();
    await reply(read, preference);
    expect(contribute().getAttribute('aria-pressed')).toBe('true');
    expect(bind().disabled).toBe(false);

    act(() => {
        fireEvent.click(contribute());
        fireEvent.click(bind());
    });
    expect(bind().disabled).toBe(true);
    expect(network).toHaveBeenCalledTimes(2);
    expect(network.mock.calls[1][1]?.method).toBe('PUT');
    const body = network.mock.calls[1][1]?.body;
    expect(typeof body === 'string' && JSON.parse(body)).toMatchObject({ enabled: false, revision: 0 });
    expect(readEFTrackerConf()).toBeNull();
    await reply(write, optedOut);
    expect(contribute().getAttribute('aria-pressed')).toBe('false');
    expect(bind().disabled).toBe(false);

    fireEvent.click(bind());
    expect(contribute().disabled).toBe(true);
    fireEvent.click(contribute());
    await reply(exchange, { flowId: 'single', roles: [role] });
    expect(contribute().disabled).toBe(true);
    expect(network.mock.calls[3][0]).toContain('/bind-role');
    expect(bindingPayload('exchange-token')).toMatchObject({ expectedUid: preference.uid });
    expect(bindingPayload('bind-role')).toMatchObject({ expectedUid: preference.uid });
    expect(useLocatorStore.getState().viewMode).toBe('off');
    await reply(submit, { binding });
    expect(readEFTrackerConf()).toMatchObject({ bindingUid: preference.uid, roleId: role.roleId, enabled: true });
    expect(useLocatorStore.getState().viewMode).toBe('tracking');
    expect(close).toHaveBeenCalledOnce();
});

it('blocks import-only role confirmation after a lost opt-out reply until a read confirms it', async () => {
    const roles = [role, { ...role, roleId: 'two', nickname: 'Two', isDefault: false }];
    network.mockResolvedValueOnce(Response.json(preference)).mockResolvedValueOnce(Response.json({ flowId: 'many', roles }))
        .mockRejectedValueOnce(new Error('lost reply')).mockResolvedValueOnce(Response.json(optedOut))
        .mockResolvedValueOnce(Response.json({ binding }));
    const bound = vi.fn();
    render(<LocationBinding open enableLocatorOnBound={false} onBound={bound} onClose={vi.fn()} />);
    await enterToken();
    const confirm = () => button('locator.binding.bindOnly');
    await clickAndFlush(confirm());
    expect(screen.getByRole('button', { name: /Two/ })).toBeTruthy();
    await clickAndFlush(contribute());
    expect(screen.getByText(/heatmap.saveError/)).toBeTruthy();
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    expect(network).toHaveBeenCalledTimes(3);
    await clickAndFlush(button('common.reload'));
    await clickAndFlush(confirm());
    expect(bindingPayload('bind-role')).toMatchObject({ expectedUid: preference.uid, flowId: 'many' });
    expect(bound).toHaveBeenCalledExactlyOnceWith(binding);
    expect(useLocatorStore.getState().viewMode).toBe('off');
});

it.each(['exchange-token', 'bind-role'])('stops when another tab changes the cookie before %s', async (path) => {
    const close = vi.fn(), bound = vi.fn();
    const importOnly = path === 'bind-role';
    network.mockResolvedValueOnce(Response.json(preference));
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
    expect(bindingPayload(path)).toMatchObject({ expectedUid: preference.uid });
    expect(screen.getByText('The signed-in account changed.')).toBeTruthy();
    expect(network).toHaveBeenCalledTimes(importOnly ? 3 : 2);
    expect(getCachedBinding(preference.uid).hit).toBe(false);
    expect(readEFTrackerConf()).toBeNull();
    expect(useLocatorStore.getState().viewMode).toBe('off');
    expect(bound).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
});

it.each(['position', 'status'])('guards the first %s read if the cookie changes after binding', async (path) => {
    const submit = deferred<Response>();
    const revalidate = vi.fn(), bound = vi.fn();
    const newer = { ...binding, roleId: 'elsewhere', bindingVersion: 2 };
    network.mockResolvedValueOnce(Response.json(preference))
        .mockResolvedValueOnce(Response.json({ flowId: 'single', roles: [role] }))
        .mockReturnValueOnce(submit.promise)
        .mockResolvedValueOnce(Response.json({ code: 'ENDFIELD_BINDING_ACCOUNT_MISMATCH' }, { status: 409 }));
    window.addEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    try {
        renderHook(() => useLocator(undefined, true));
        render(<LocationBinding open onClose={vi.fn()} onBound={bound} />);
        await enterToken();
        await clickAndFlush(bind());
        // A superseding selection forces a fresh status reconciliation instead of activation.
        if (path === 'status') setCachedBinding(preference.uid, newer);
        await reply(submit, { binding });
        await act(() => vi.advanceTimersByTimeAsync(5000));
        expect(network).toHaveBeenCalledTimes(4);
        const [url, options] = network.mock.calls[3];
        const target = new URL(url instanceof Request ? url.url : url);
        expect(target.pathname).toBe(path === 'status' ? '/binding/v1/endfield/status' : '/locator/position');
        expect(target.href).not.toContain(preference.uid);
        expect(new Headers(options?.headers).get('x-oem-expected-uid')).toBe(preference.uid);
        expect(revalidate).toHaveBeenCalledOnce();
        expect(getCachedBinding(preference.uid).value).toEqual(path === 'status' ? newer : binding);
        expect(useLocatorStore.getState()).toMatchObject({ viewMode: 'off', lastPosition: null, bindReq: 0, bannerKey: null });
        if (path === 'status') {
            expect(readEFTrackerConf()).toBeNull();
            expect(bound).not.toHaveBeenCalled();
        }
    } finally {
        window.removeEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    }
});

it('requires a new confirmation on reopen and ignores a late read from another account', async () => {
    const reopened = deferred<Response>(), other = deferred<Response>();
    network.mockResolvedValueOnce(Response.json(preference)).mockReturnValueOnce(reopened.promise).mockReturnValueOnce(other.promise);
    const close = vi.fn();
    const view = render(<LocationBinding open onClose={close} />);
    await enterToken();
    expect(bind().disabled).toBe(false);
    view.rerender(<LocationBinding open={false} onClose={close} />);
    expect(screen.queryByRole('button', { name: 'heatmap.contribute' })).toBeNull();
    view.rerender(<LocationBinding open onClose={close} />);
    await enterToken();
    expect(bind().disabled).toBe(true);
    act(() => useAuthStore.getState().setSessionUser({ uid: 'other', nickname: 'Other' }));
    await enterToken();
    await reply(reopened, preference);
    expect(bind().disabled).toBe(true);
    await reply(other, { ...optedOut, uid: 'other' });
    expect(bind().disabled).toBe(false);
    expect(contribute().getAttribute('aria-pressed')).toBe('false');
});

it('does not submit a single role if the binding changed during token exchange', async () => {
    const exchange = deferred<Response>();
    network.mockResolvedValueOnce(Response.json(preference)).mockReturnValueOnce(exchange.promise);
    render(<LocationBinding open onClose={vi.fn()} />);
    await enterToken();
    fireEvent.click(bind());
    setCachedBinding(preference.uid, { ...binding, roleId: 'elsewhere' });
    await reply(exchange, { flowId: 'obsolete', roles: [role] });
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
    expect(network).toHaveBeenCalledTimes(2);
    expect(readEFTrackerConf()).toBeNull();
});
