import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LocationBinding from './LocationBinding';
import LocationAuth from './LocationAuth';
import LocationConfig from './LocationConfig';
import LocatorButton from './LocatorButton';
import LocatorBanner from './LocatorBanner';
import EndfieldBindingHost from './EndfieldBindingHost';
import { requestEndfieldBinding, useLocatorStore } from '@/store/locator';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { EFBackendError, type EFBindingRoleSummary, type EFBindingSummary, type EFRoleOption, type EFRolesResponse, type EFTrackerConf } from '@/services/endfield';
import { installPointerCapture, installPopover, installResizeObserver } from '../../../test-support/browser';
import { deferred } from '../../../test-support/pages';
import { useAuthStore } from '@/store/auth';
import { openOemAuthModal } from '@/component/shared/account/authEvents';

const api = vi.hoisted(() => ({ exchange: vi.fn(), bind: vi.fn(), status: vi.fn(), agree: vi.fn(), unlink: vi.fn(), cache: vi.fn(), apply: vi.fn(), disable: vi.fn(),
    roles: vi.fn(), refresh: vi.fn(), switchRole: vi.fn(), mobile: false,
    cacheHit: false, cachedBinding: null as EFBindingSummary | null, t: (key: string) => key, config: null as EFTrackerConf | null }));
vi.mock('@/locale', () => ({ useTranslateUI: () => api.t, useLocale: () => 'en-US' }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: api.mobile }),
}));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document, getOpenerDocument: () => document }));
vi.mock('@/component/effects/AdaptiveLinearBlur', () => ({ default: () => null }));
vi.mock('@/store/auth', async () => {
    const { create } = await import('zustand');
    return { useAuthStore: create<{ sessionUser: { uid: string; nickname: string } | null; sessionVersion: number }>(() => ({ sessionUser: { uid: 'fixture-user', nickname: 'Fixture' }, sessionVersion: 0 })) };
});
vi.mock('@/component/shared/account/authEvents', async (original) => ({
    ...await original<typeof import('@/component/shared/account/authEvents')>(), openOemAuthModal: vi.fn(),
}));
vi.mock('@/services/cache/backend', () => ({ getCachedBinding: () => ({ hit: api.cacheHit, value: api.cachedBinding }), setCachedBinding: api.cache }));
vi.mock('@/services/endfield', async (original) => ({ ...await original<typeof import('@/services/endfield')>(),
    exchangeEFToken: api.exchange, bindEFRole: api.bind, getEFBindingStatus: api.status, agreePolicy: api.agree, unlinkEFBinding: api.unlink,
    getEFRoles: api.roles, refreshEFRoles: api.refresh, switchEFRole: api.switchRole,
    readEFTrackerConf: () => api.config, saveEFTrackerConf: (config: EFTrackerConf) => { api.config = config; } }));
vi.mock('./session', async (original) => ({ ...await original<typeof import('./session')>(), applyRole: api.apply, disableSession: api.disable, currentMode: () => 'skport' }));
const role = (id: string, isDefault = false): EFRoleOption => ({ roleId: id, serverId: 2, nickname: `Role ${id}`, serverName: 'Europe', serverType: 'official', level: 20, isDefault });
const binding: EFBindingSummary = { bound: true, enabled: true, provider: 'skport', roleId: 'role-b', serverId: 2, nickname: 'Bound role', serverName: 'Europe', bindingVersion: 3 };
const globalRole: EFBindingRoleSummary = { ...role('role-b'), nickname: 'Global character', provider: 'skport', accountId: 'global', needsReauth: false, updatedAt: '' };
const chinaRole: EFBindingRoleSummary = { ...globalRole, nickname: 'China character', serverName: 'China', provider: 'skland', accountId: 'china' };
const roleList: EFRolesResponse = { binding, roles: [globalRole, chinaRole], catalogSynced: true, needsReauth: false };
const initialLocator = useLocatorStore.getState(), initialPrefs = useUiPrefsStore.getState();
beforeEach(() => {
    vi.clearAllMocks(); vi.useFakeTimers(); installResizeObserver(); api.mobile = false; api.cacheHit = false; api.cachedBinding = null;
    useAuthStore.setState({ sessionUser: { uid: 'fixture-user', nickname: 'Fixture' }, sessionVersion: 0 });
    api.config = { enabled: false, locatorSync: false, baseUrl: 'skport', roleId: 'old', serverId: 2, scope: ['balanced'], trackPoints: true, centerOnPosition: false };
    api.status.mockResolvedValue({ binding }); api.agree.mockResolvedValue({ ok: true }); api.unlink.mockResolvedValue({ binding: { bound: false, enabled: false } });
    api.roles.mockReset().mockResolvedValue(roleList); api.refresh.mockReset(); api.switchRole.mockReset();
    api.bind.mockResolvedValue({ binding }); api.exchange.mockResolvedValue({ flowId: 'flow', roles: [role('role-a'), role('role-b', true)] });
    useLocatorStore.setState({ authOpen: false, bannerKey: null, lastPosition: null });
});
afterEach(() => { cleanup(); useLocatorStore.setState(initialLocator, true); useUiPrefsStore.setState(initialPrefs, true); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const advanceCountdown = () => act(() => { vi.advanceTimersByTime(5000); });
const inputToken = () => fireEvent.change(screen.getByRole('textbox'), { target: { value: '{"code":0,"data":{"content":"account-token"}}' } });

it('enforces the countdown, extracts a token, selects the default role, and binds only after role confirmation', async () => {
    const close = vi.fn(), bound = vi.fn();
    render(<LocationBinding open onClose={close} onBound={bound} />);
    inputToken();
    fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bindWithCountdown' }));
    expect(api.exchange).not.toHaveBeenCalled();
    advanceCountdown();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(api.exchange).toHaveBeenCalledExactlyOnceWith('skport', 'account-token');
    expect(api.bind).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Role role-b/ })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(api.bind).toHaveBeenCalledExactlyOnceWith('flow', role('role-b', true));
    expect(api.apply).toHaveBeenCalledExactlyOnceWith('skport', role('role-b', true));
    expect(api.cache).toHaveBeenCalledWith('fixture-user', binding);
    expect(bound).toHaveBeenCalledExactlyOnceWith(binding);
    expect(close).toHaveBeenCalledOnce();
});

it('binds a single role without enabling tracking for the import-only flow', async () => {
    api.exchange.mockResolvedValue({ flowId: 'single', roles: [role('only')] });
    const close = vi.fn();
    render(<LocationBinding open enableLocatorOnBound={false} onClose={close} />);
    advanceCountdown(); inputToken();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bindOnly' })); await Promise.resolve(); });
    expect(api.bind).toHaveBeenCalledExactlyOnceWith('single', role('only'));
    expect(api.apply).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
});

it('rejects an empty token and an empty role list without binding, then permits retry', async () => {
    render(<LocationBinding open onClose={vi.fn()} />); advanceCountdown();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(screen.getByText('locator.errors.tokenRequired')).toBeTruthy();
    expect(api.exchange).not.toHaveBeenCalled();
    api.exchange.mockResolvedValueOnce({ flowId: 'empty', roles: [] }); inputToken();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(screen.getByText('locator.errors.noRole')).toBeTruthy();
    expect(api.bind).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'locator.binding.bind' }).disabled).toBe(false);
});

it('blocks dismissal and provider changes until the in-flight request settles, restoring them after failure', async () => {
    const pending = deferred<never>(); api.exchange.mockReturnValue(pending.promise);
    const close = vi.fn(); render(<LocationBinding open onClose={close} />); advanceCountdown(); inputToken();
    fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' }));
    expect(screen.queryByRole('button', { name: 'common.close' })).toBeNull();
    const china = screen.getByRole('tab', { name: 'locator.binding.chinaTab' });
    expect((china as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(china);
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); });
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'locator.binding.globalTab' }).getAttribute('aria-selected')).toBe('true');
    await act(async () => { pending.reject(new Error('exchange unavailable')); await pending.promise.catch(() => {}); });
    expect(screen.getByText('exchange unavailable')).toBeTruthy();
    expect((china as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(china);
    expect(screen.getByRole('tab', { name: 'locator.binding.chinaTab' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'common.close' }));
    expect(close).toHaveBeenCalledOnce();
});

it('lets a touch user toggle device verification help and dismiss it without closing the binding form', async () => {
    const popover = installPopover();
    const restorePointer = installPointerCapture();
    try {
        api.mobile = true;
        api.config = null;
        api.exchange.mockRejectedValueOnce(new Error('需要进行设备验证'));
        const close = vi.fn();
        render(<LocationBinding open onClose={close} />);
        fireEvent.click(screen.getByRole('tab', { name: 'locator.binding.chinaTab' }));
        advanceCountdown(); inputToken();
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
        const help = screen.getByRole('button', { name: '如何解决？' });
        expect(screen.queryByRole('tooltip')).toBeNull();
        const tap = () => {
            fireEvent.pointerEnter(help, { pointerType: 'touch' });
            fireEvent.pointerDown(help, { pointerType: 'touch' });
            fireEvent.pointerUp(help, { pointerType: 'touch' });
            fireEvent.pointerLeave(help, { pointerType: 'touch' });
            fireEvent.click(help);
        };
        tap();
        const tooltip = screen.getByRole('tooltip');
        expect(popover.isOpen(tooltip)).toBe(true);
        tap();
        expect(screen.queryByRole('tooltip')).toBeNull();
        tap();
        expect(popover.isOpen(screen.getByRole('tooltip'))).toBe(true);
        fireEvent.pointerDown(screen.getByRole('textbox'), { pointerType: 'touch' });
        expect(screen.queryByRole('tooltip')).toBeNull();
        tap();
        expect(popover.isOpen(screen.getByRole('tooltip'))).toBe(true);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(close).not.toHaveBeenCalled();
    } finally {
        cleanup();
        popover.restore();
        restorePointer();
    }
});

it('keeps failed policy authorization open and enables tracking only after agreement succeeds', async () => {
    useLocatorStore.setState({ authOpen: true, bannerKey: 'locator.policy.required' });
    api.agree.mockRejectedValueOnce(new Error('policy unavailable'));
    render(<LocationAuth />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.authAndSync' })); await Promise.resolve(); });
    expect(screen.getByText('policy unavailable')).toBeTruthy();
    expect(useLocatorStore.getState().authOpen).toBe(true);
    expect(api.config?.enabled).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.authAndSync' })); await Promise.resolve(); });
    expect(api.agree).toHaveBeenLastCalledWith({ roleId: 'old', serverId: 2, provider: 'skport', bindingVersion: undefined });
    expect(api.config).toMatchObject({ enabled: true, locatorSync: true });
    expect(useLocatorStore.getState()).toMatchObject({ authOpen: false, bannerKey: null, viewMode: 'tracking' });
});

it('persists tracking options without losing the binding and keeps scope actions disabled when reminders are off', async () => {
    const close = vi.fn(); render(<LocationConfig open onClose={close} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Bound role')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'locator.config.trackPoints' }));
    expect(api.config).toMatchObject({ roleId: 'old', trackPoints: false, enabled: false });
    const scope = screen.getByRole('button', { name: /locator.config.scope.balanced.title/ });
    expect((scope as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'locator.config.centerOnPosition' }));
    expect(api.config?.centerOnPosition).toBe(true);
    api.unlink.mockRejectedValueOnce(new Error('unlink unavailable'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.roles.unlinkAll' })); await Promise.resolve(); });
    expect(screen.getByText('unlink unavailable')).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.roles.unlinkAll' })); await Promise.resolve(); });
    expect(api.disable).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
});

it.each(['detached', 'off'] as const)('enabling centering handles the %s view mode', async (mode) => {
    api.config = { ...api.config!, enabled: true, centerOnPosition: false };
    const store = useLocatorStore.getState();
    if (mode === 'detached') {
        store.setLastPosition({ lat: 0, lng: 0, gameX: 1, gameY: 2, gameZ: 3,
            mapId: 'map02', levelId: 'map02_lv010', sequence: 1, receivedAtMs: 100 });
    }
    store.setViewMode(mode);
    if (mode === 'detached') expect(useLocatorStore.getState().detachAnchor?.sequence).toBe(1);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: 'locator.config.centerOnPosition' }));
    expect(api.config?.centerOnPosition).toBe(true);
    expect(useLocatorStore.getState()).toMatchObject({ viewMode: mode === 'detached' ? 'tracking' : 'off', detachAnchor: null });
});

it('dismisses the locator banner outside without clearing it on an inside pointer and removes its listener', () => {
    useLocatorStore.setState({ bannerKey: 'locator.connectionLost' });
    const view = render(<LocatorBanner />);
    fireEvent.pointerDown(screen.getByText('locator.connectionLost'));
    expect(useLocatorStore.getState().bannerKey).toBe('locator.connectionLost');
    fireEvent.pointerDown(document.body);
    expect(useLocatorStore.getState().bannerKey).toBeNull();
    view.unmount(); useLocatorStore.setState({ bannerKey: 'new' });
    fireEvent.pointerDown(document.body);
    expect(useLocatorStore.getState().bannerKey).toBe('new');
});

it('loads binding only on a request and propagates the host request options to the real binding flow', async () => {
    const bound = vi.fn(); const view = render(<EndfieldBindingHost />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { requestEndfieldBinding({ enableLocator: false, onBound: bound }); await Promise.resolve(); });
    advanceCountdown(); inputToken();
    api.exchange.mockResolvedValue({ flowId: 'host', roles: [role('host')] });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bindOnly' })); await Promise.resolve(); });
    expect(bound).toHaveBeenCalledOnce(); expect(api.apply).not.toHaveBeenCalled();
    view.unmount();
    act(() => { requestEndfieldBinding({ enableLocator: true }); });
    expect(screen.queryByRole('dialog')).toBeNull();
});

it('does not continue an exchanged token into a role-binding mutation after the binding host unmounts', async () => {
    const pending = deferred<{ flowId: string; roles: EFRoleOption[] }>(); api.exchange.mockReturnValue(pending.promise);
    const bound = vi.fn(); const view = render(<EndfieldBindingHost />);
    await act(async () => { requestEndfieldBinding({ enableLocator: true, onBound: bound }); await Promise.resolve(); });
    advanceCountdown(); inputToken(); fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' }));
    view.unmount();
    await act(async () => { pending.resolve({ flowId: 'obsolete', roles: [role('old')] }); await pending.promise; });
    expect(api.bind).not.toHaveBeenCalled(); expect(api.apply).not.toHaveBeenCalled(); expect(bound).not.toHaveBeenCalled();
});

it.each(['unmount', 'relogin', 'account-roundtrip'])('ignores a pending bind completion after %s', async (transition) => {
    api.exchange.mockResolvedValue({ flowId: 'old', roles: [role('old')] });
    const pending = deferred<{ binding: EFBindingSummary }>(); api.bind.mockReturnValue(pending.promise);
    const close = vi.fn(), bound = vi.fn(); const view = render(<LocationBinding open onClose={close} onBound={bound} />);
    advanceCountdown(); inputToken();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(api.bind).toHaveBeenCalledOnce();
    if (transition === 'unmount') view.unmount();
    else act(() => {
        useAuthStore.setState({ sessionUser: transition === 'relogin' ? null : { uid: 'b', nickname: 'B' }, sessionVersion: 1 });
        useAuthStore.setState({ sessionUser: { uid: 'fixture-user', nickname: 'Fixture' }, sessionVersion: 2 });
    });
    await act(async () => { pending.resolve({ binding }); await pending.promise; });
    expect(api.apply).not.toHaveBeenCalled(); expect(api.cache).not.toHaveBeenCalled(); expect(bound).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
});

it('does not apply a previous session status after configuration changes account', async () => {
    const oldStatus = deferred<{ binding: EFBindingSummary }>();
    api.status.mockReturnValueOnce(oldStatus.promise);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(api.status).toHaveBeenCalledOnce();
    await act(async () => { useAuthStore.setState({ sessionUser: { uid: 'b', nickname: 'B' }, sessionVersion: 1 }); await Promise.resolve(); });
    expect(screen.getByText('Bound role')).toBeTruthy();
    api.cache.mockClear();
    await act(async () => { oldStatus.resolve({ binding: { ...binding, nickname: 'Obsolete role' } }); await oldStatus.promise; });
    expect(screen.queryByText('Obsolete role')).toBeNull();
    expect(api.cache).not.toHaveBeenCalled();
});

it.each(['unlink', 'policy'] as const)('ignores a pending %s mutation after relogin', async (operation) => {
    const pending = deferred<{ binding: EFBindingSummary }>();
    const close = vi.fn();
    if (operation === 'unlink') {
        render(<LocationConfig open onClose={close} onChangeBinding={vi.fn()} />);
        await act(async () => { await Promise.resolve(); });
        api.unlink.mockReturnValueOnce(pending.promise);
        fireEvent.click(screen.getByRole('button', { name: 'locator.roles.unlinkAll' }));
    } else {
        useLocatorStore.setState({ authOpen: true });
        api.agree.mockReturnValueOnce(pending.promise);
        render(<LocationAuth />);
        fireEvent.click(screen.getByRole('button', { name: 'locator.binding.authAndSync' }));
    }
    await act(async () => { useAuthStore.setState({ sessionVersion: 1 }); await Promise.resolve(); });
    api.cache.mockClear();
    await act(async () => { pending.resolve({ binding }); await pending.promise; });
    expect(api.cache).not.toHaveBeenCalled();
    expect(api.disable).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(api.config?.enabled).toBe(false);
    if (operation === 'policy') expect(useLocatorStore.getState().authOpen).toBe(true);
});

it('does not authorize a new policy episode from a response to the closed episode', async () => {
    const pending = deferred<{ binding: EFBindingSummary }>(); api.agree.mockReturnValueOnce(pending.promise);
    useLocatorStore.setState({ authOpen: true });
    render(<LocationAuth />);
    fireEvent.click(screen.getByRole('button', { name: 'locator.binding.authAndSync' }));
    act(() => { useLocatorStore.getState().closeAuth(); useLocatorStore.getState().openAuth(); });
    await act(async () => { pending.resolve({ binding }); await pending.promise; });
    expect(api.config?.enabled).toBe(false);
    expect(useLocatorStore.getState().authOpen).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'locator.binding.authAndSync' }).disabled).toBe(false);
});


it('retains a known role while status fails and retries until a current status succeeds', async () => {
    api.cacheHit = true; api.cachedBinding = binding;
    api.status.mockRejectedValueOnce(new Error('offline'));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Bound role')).toBeTruthy();
    expect(api.cache).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(api.cache).toHaveBeenCalledWith('fixture-user', binding);
});

it('keeps unknown status loading and cancels its retry when configuration closes', async () => {
    api.status.mockRejectedValue(new Error('offline'));
    const view = render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('common.loading')).toBeTruthy();
    view.rerender(<LocationConfig open={false} onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2400); });
    expect(api.status).toHaveBeenCalledOnce();
    expect(api.cache).not.toHaveBeenCalled();
});

it('opens login instead of retrying an unauthorized configuration status', async () => {
    api.status.mockRejectedValue(Object.assign(new Error('session expired'), { status: 401 }));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2400); });
    expect(openOemAuthModal).toHaveBeenCalledExactlyOnceWith('login');
    expect(api.status).toHaveBeenCalledOnce();
    expect(api.cache).not.toHaveBeenCalled();
});

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const clickAndFlush = (name: string | RegExp) => act(() => {
    click(name);
    return Promise.resolve();
});
const openRolePicker = () => clickAndFlush('locator.binding.changeBinding');

it.each([0, 1])('opens role settings with %s saved roles and offers authorization and Back', async (count) => {
    const authorize = vi.fn();
    api.roles.mockResolvedValue({ ...roleList, roles: roleList.roles.slice(0, count) });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={authorize} />);
    await openRolePicker();
    expect(screen.getByRole('dialog', { name: 'locator.roles.title' })).toBeTruthy();
    if (count === 0) expect(screen.getByText('locator.roles.empty')).toBeTruthy();
    else expect(screen.getByRole<HTMLButtonElement>('button', { name: /Global character/ }).disabled).toBe(true);
    expect(authorize).not.toHaveBeenCalled();
    click('locator.roles.back');
    expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    await openRolePicker();
    click('locator.roles.authorize');
    expect(authorize).toHaveBeenCalledOnce();
});

it.each([['desktop', false], ['mobile', true]] as const)('switches providers through the %s settings entry while preserving tracking (%s)', async (variant, enabled) => {
    vi.useRealTimers();
    api.mobile = variant === 'mobile';
    api.cacheHit = true;
    api.cachedBinding = binding;
    api.config = { ...api.config!, enabled, locatorSync: enabled, scope: ['gatherSpot'], trackPoints: false, centerOnPosition: true, intervalMs: 3500 };
    const next = { ...binding, provider: 'skland', bindingVersion: 4, nickname: chinaRole.nickname, serverName: 'China' } as const;
    api.switchRole.mockResolvedValue({ ok: true, binding: next, roles: roleList.roles });
    render(<LocatorButton variant={variant} />);
    if (api.mobile) click('locator.title');
    else fireEvent.pointerOver(screen.getByRole('button', { name: 'mapControls.locationTracking' }), { pointerType: 'mouse' });
    click('locator.config.title');
    await screen.findByRole('dialog', { name: 'locator.config.title' });
    await openRolePicker();
    const active = screen.getByRole<HTMLButtonElement>('button', { name: /Global character/ });
    expect(active.getAttribute('aria-current')).toBe('true');
    expect(active.disabled).toBe(true);
    expect(screen.getByRole('button', { name: /China character.*SKLAND.*Lv.20.*role-b/ })).toBeTruthy();
    await clickAndFlush(/China character/);
    expect(api.switchRole).toHaveBeenCalledExactlyOnceWith({ provider: 'skland', serverId: 2, roleId: 'role-b', expectedVersion: 3 }, expect.any(AbortSignal));
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', next);
    expect(api.config).toMatchObject({ baseUrl: 'skland', roleId: 'role-b', bindingVersion: 4, enabled, locatorSync: enabled,
        scope: ['gatherSpot'], trackPoints: false, centerOnPosition: true, intervalMs: 3500 });
    expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    expect(screen.getByText(chinaRole.nickname)).toBeTruthy();
    api.roles.mockResolvedValueOnce({ ...roleList, binding: next });
    await openRolePicker();
    click('locator.roles.authorize');
    expect(await screen.findByRole('tab', { name: 'locator.binding.globalTab' })).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeTruthy();
});

it('lets users re-enable a saved role and creates disabled local tracking preferences', async () => {
    api.config = null;
    api.roles.mockResolvedValue({ ...roleList, binding: { ...binding, enabled: false }, roles: [globalRole] });
    api.switchRole.mockResolvedValue({ ok: true, binding: { ...binding, bindingVersion: 4 }, roles: [globalRole] });
    const switched = vi.fn();
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} onBindingSwitched={switched} />);
    await openRolePicker();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Global character/ }).disabled).toBe(false);
    await clickAndFlush(/Global character/);
    expect(api.config).toMatchObject({ enabled: false, locatorSync: false, bindingVersion: 4 });
    expect(switched).toHaveBeenLastCalledWith({ ...binding, bindingVersion: 4 });
});

it('keeps saved roles visible through partial and total refresh failures', async () => {
    api.refresh.mockResolvedValueOnce({ ...roleList, results: [{ accountId: 'global', status: 'synced' }, { accountId: 'china', status: 'unavailable' }] })
        .mockResolvedValueOnce({ ...roleList, results: [{ accountId: 'global', status: 'unavailable' }, { accountId: 'china', status: 'unavailable' }] })
        .mockRejectedValueOnce(new Error('offline'));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await openRolePicker();
    for (const notice of ['partialRefresh', 'refreshFailed', 'refreshFailed']) {
        await clickAndFlush('locator.roles.refresh');
        expect(screen.getByText(`locator.roles.${notice}`)).toBeTruthy();
        expect(screen.getByRole<HTMLButtonElement>('button', { name: /China character/ }).disabled).toBe(false);
    }
    expect(api.refresh).toHaveBeenCalledTimes(3);
    expect(api.refresh).toHaveBeenLastCalledWith({}, expect.any(AbortSignal));
});

it('publishes an unbound projection after refreshing the saved roles', async () => {
    const unbound = { bound: false, enabled: false };
    api.refresh.mockResolvedValue({ ...roleList, binding: unbound, roles: [], results: [] });
    const switched = vi.fn();
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} onBindingSwitched={switched} />);
    await openRolePicker();
    await clickAndFlush('locator.roles.refresh');
    expect(switched).toHaveBeenLastCalledWith(unbound);
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', unbound);
    expect(screen.getByText('locator.roles.empty')).toBeTruthy();
});

it.each([[409, 'ENDFIELD_BINDING_VERSION_CONFLICT'], [404, 'ENDFIELD_ROLE_NOT_FOUND']] as const)('reloads roles for %s %s without resubmitting', async (status, code) => {
    const newer = { ...binding, bindingVersion: 5 };
    api.roles.mockResolvedValueOnce(roleList).mockResolvedValueOnce({ ...roleList, binding: newer });
    api.switchRole.mockRejectedValueOnce(new EFBackendError('changed', { status, code }));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await openRolePicker();
    await clickAndFlush(/China character/);
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
    expect(api.roles).toHaveBeenCalledTimes(2);
    expect(api.switchRole).toHaveBeenCalledOnce();
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', newer);
});

it('flags the affected account on reauthorization errors while preserving other choices', async () => {
    const sibling = { ...chinaRole, roleId: 'sibling', nickname: 'China sibling' };
    const healthy = { ...globalRole, roleId: 'different', nickname: 'Healthy character' };
    api.roles.mockResolvedValue({ ...roleList, roles: [...roleList.roles, sibling, healthy] });
    api.switchRole.mockRejectedValueOnce(new EFBackendError('reauth', { status: 409, code: 'ENDFIELD_ACCOUNT_REAUTH_REQUIRED' }));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await openRolePicker();
    await clickAndFlush(/China character/);
    for (const name of [/China character.*needsReauth/, /China sibling.*needsReauth/]) {
        expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    }
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Healthy character/ }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'locator.roles.authorize' })).toBeTruthy();
});

it.each(['back', 'reopen', 'owner'] as const)('ignores role reads abandoned by %s', async (boundary) => {
    const pending = deferred<EFRolesResponse>();
    api.roles.mockReturnValueOnce(pending.promise);
    const props = { onClose: vi.fn(), onChangeBinding: vi.fn() };
    const view = render(<LocationConfig {...props} open />);
    await openRolePicker();
    const signal = api.roles.mock.calls[0][0] as AbortSignal;
    if (boundary === 'back') click('locator.roles.back');
    else if (boundary === 'owner') act(() => useAuthStore.setState({ sessionVersion: 1 }));
    else {
        view.rerender(<LocationConfig {...props} open={false} />);
        view.rerender(<LocationConfig {...props} open />);
    }
    expect(signal.aborted).toBe(true);
    await act(() => {
        pending.resolve({ ...roleList, binding: { ...binding, nickname: 'Stale projection' } });
        return pending.promise;
    });
    expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    expect(screen.queryByText('Stale projection')).toBeNull();
});

it('reports a role catalog load error and retries with a refresh', async () => {
    api.roles.mockRejectedValueOnce(new Error('offline'));
    api.refresh.mockResolvedValueOnce({ ...roleList, results: [{ accountId: 'global', status: 'synced' }] });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await openRolePicker();
    expect(screen.getByText('locator.roles.refreshFailed')).toBeTruthy();
    await clickAndFlush('locator.roles.refresh');
    expect(screen.getByRole('button', { name: /China character/ })).toBeTruthy();
});

it('does not let an earlier settings status read replace a switched role', async () => {
    const status = deferred<{ binding: EFBindingSummary }>();
    api.status.mockReturnValueOnce(status.promise);
    const next = { ...binding, provider: 'skland', bindingVersion: 4, nickname: chinaRole.nickname } as const;
    api.switchRole.mockResolvedValue({ ok: true, binding: next, roles: roleList.roles });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => {});
    await openRolePicker();
    await clickAndFlush(/China character/);
    await act(() => { status.resolve({ binding }); return status.promise; });
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', next);
    expect(screen.getByText(chinaRole.nickname)).toBeTruthy();
});

it('pins policy consent to the captured role and version while reading the latest preferences', async () => {
    const pending = deferred<{ ok: true }>();
    api.agree.mockReturnValueOnce(pending.promise);
    api.config = { ...api.config!, baseUrl: 'skland', roleId: 'consent', bindingVersion: 5 };
    useLocatorStore.setState({ authOpen: true });
    render(<LocationAuth />);
    click('locator.binding.authAndSync');
    expect(api.agree).toHaveBeenCalledExactlyOnceWith({ provider: 'skland', serverId: 2, roleId: 'consent', bindingVersion: 5 });
    api.config = { ...api.config, trackPoints: false };
    await act(() => { pending.resolve({ ok: true }); return pending.promise; });
    expect(api.config).toMatchObject({ enabled: true, locatorSync: true, trackPoints: false });
    expect(useLocatorStore.getState().authOpen).toBe(false);
});

it('cannot enable a new binding from the consent response for the previous version', async () => {
    const pending = deferred<{ ok: true }>();
    api.agree.mockReturnValueOnce(pending.promise);
    api.config = { ...api.config!, bindingVersion: 5 };
    useLocatorStore.setState({ authOpen: true });
    render(<LocationAuth />);
    click('locator.binding.authAndSync');
    api.config = { ...api.config, bindingVersion: 6 };
    await act(() => { pending.resolve({ ok: true }); return pending.promise; });
    expect(api.config).toMatchObject({ enabled: false, bindingVersion: 6 });
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
});
