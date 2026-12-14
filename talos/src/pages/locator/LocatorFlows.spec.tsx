import { act, cleanup, fireEvent, render, screen, waitForElementToBeRemoved, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LocationBinding from './LocationBinding';
import LocationAuth from './LocationAuth';
import LocationConfig from './LocationConfig';
import { HeatmapContribution } from './HeatmapContribution';
import { enableSession } from './session';
import LocatorButton from './LocatorButton';
import LocatorBanner from './LocatorBanner';
import EndfieldBindingHost from './EndfieldBindingHost';
import { requestEndfieldBinding, useLocatorStore } from '@/store/locator';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { EFBackendError, LOCATOR_CONFIG_KEY, readEFTrackerConf, readEFTrackerPreferences, removeEFTrackerConf, saveEFTrackerConf,
    type EFBindingRoleSummary, type EFBindingSummary, type EFPositionEnvelope, type EFRoleOption, type EFRolesResponse, type HeatmapPreference } from '@/services/endfield';
import { getEFBindingStatus, getEFBindingStatusFresh, refreshEFRoles, switchEFRole } from '@/services/endfield/backendClient';
import { refreshSessionUser } from '@/services/auth/sessionLifecycle';
import { BACKEND_CACHE_KEY, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { installPointerCapture, installPopover, installResizeObserver } from '../../../test-support/browser';
import { deferred } from '../../../test-support/pages';
import { useAuthStore } from '@/store/auth';
import { openOemAuthModal } from '@/component/shared/account/authEvents';
import { useLocator } from '@/pages/map/useLocator';
import styles from './Locator.module.scss';

const api = vi.hoisted(() => ({ exchange: vi.fn(), bind: vi.fn(), status: vi.fn(), freshStatus: vi.fn(), agree: vi.fn(), unlink: vi.fn(),
    cache: vi.fn<(uid: string, binding: EFBindingSummary | null) => void>(), apply: vi.fn(), disable: vi.fn(),
    roles: vi.fn(), refresh: vi.fn(), switchRole: vi.fn(),
    heatmapPreference: vi.fn(), saveHeatmapPreference: vi.fn(),
    position: vi.fn<typeof import('@/services/endfield').getEFPosition>(), openSocket: vi.fn(), mobile: false, t: (key: string) => key }));
vi.mock('@/locale', () => ({ useTranslateUI: () => api.t, useLocale: () => 'en-US' }));
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: api.mobile }),
}));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document, getOpenerDocument: () => document }));
vi.mock('@/component/effects/AdaptiveLinearBlur', () => ({ default: () => null }));
vi.mock('@/component/shared/account/authEvents', async (original) => ({
    ...await original<typeof import('@/component/shared/account/authEvents')>(), openOemAuthModal: vi.fn(),
}));
vi.mock('@/services/cache/backend', async (original) => {
    const cache = await original<typeof import('@/services/cache/backend')>();
    return { ...cache, setCachedBinding: (uid: string, binding: EFBindingSummary | null) => {
        api.cache(uid, binding);
        return cache.setCachedBinding(uid, binding);
    } };
});
vi.mock('@/services/endfield', async (original) => ({ ...await original<typeof import('@/services/endfield')>(),
    exchangeEFToken: api.exchange, bindEFRole: api.bind, getEFBindingStatus: api.status, getEFBindingStatusFresh: api.freshStatus,
    agreePolicy: api.agree, unlinkEFBinding: api.unlink, getEFRoles: api.roles, refreshEFRoles: api.refresh, switchEFRole: api.switchRole,
    getHeatmapPreference: api.heatmapPreference, setHeatmapPreference: api.saveHeatmapPreference,
    getEFPosition: api.position, openEFPositionSocket: api.openSocket }));
vi.mock('./session', async (original) => ({ ...await original<typeof import('./session')>(), applyRole: api.apply, disableSession: api.disable }));
const role = (id: string, isDefault = false): EFRoleOption => ({ roleId: id, serverId: 2, nickname: `Role ${id}`, serverName: 'Europe', serverType: 'official', level: 20, isDefault });
const binding: EFBindingSummary = { bound: true, enabled: true, provider: 'skport', roleId: 'role-b', serverId: 2, nickname: 'Bound role', serverName: 'Europe', bindingVersion: 3 };
const globalRole: EFBindingRoleSummary = { ...role('role-b'), nickname: 'Global character', provider: 'skport', accountId: 'global', needsReauth: false, updatedAt: '' };
const chinaRole: EFBindingRoleSummary = { ...globalRole, nickname: 'China character', serverName: 'China', provider: 'skland', accountId: 'china' };
const roleList: EFRolesResponse = { binding, roles: [globalRole, chinaRole], catalogSynced: true, needsReauth: false };
const nextBinding = { ...binding, provider: 'skland', roleId: 'next-role', bindingVersion: 4, nickname: 'Next role' } as const;
const unbound = { bound: false, enabled: false } as const;
const initialLocator = useLocatorStore.getState(), initialPrefs = useUiPrefsStore.getState(), initialAuth = useAuthStore.getState();
const fixtureUid = 'fixture-user';
const primeCachedBinding = (value: EFBindingSummary) => { setCachedBinding(fixtureUid, value); api.cache.mockClear(); };
beforeEach(() => {
    vi.clearAllMocks(); vi.useFakeTimers(); installResizeObserver(); api.mobile = false; localStorage.clear();
    useAuthStore.setState({ sessionUser: { uid: fixtureUid, nickname: 'Fixture' }, sessionVersion: 0, sessionOwnerVersion: 0 });
    saveEFTrackerConf({ enabled: false, locatorSync: false, baseUrl: 'skport', roleId: 'old', serverId: 2, scope: ['balanced'], trackPoints: true, centerOnPosition: false });
    api.status.mockResolvedValue({ binding }); api.freshStatus.mockResolvedValue({ binding });
    api.agree.mockResolvedValue({ ok: true, binding }); api.unlink.mockResolvedValue({ binding: { bound: false, enabled: false } });
    api.roles.mockReset().mockResolvedValue(roleList); api.refresh.mockReset(); api.switchRole.mockReset();
    api.heatmapPreference.mockReset().mockResolvedValue({ enabled: true, revision: 0, noticeVersion: 'heatmap-v1' });
    api.saveHeatmapPreference.mockReset();
    api.position.mockReset(); api.openSocket.mockReset();
    api.bind.mockResolvedValue({ binding }); api.exchange.mockResolvedValue({ flowId: 'flow', roles: [role('role-a'), role('role-b', true)] });
    useLocatorStore.setState({ authOpen: false, bannerKey: null, lastPosition: null });
});
afterEach(() => { cleanup(); localStorage.clear(); useLocatorStore.setState(initialLocator, true); useUiPrefsStore.setState(initialPrefs, true); useAuthStore.setState(initialAuth, true); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const advanceCountdown = async () => {
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
};
const inputToken = () => fireEvent.change(screen.getByRole('textbox'), { target: { value: '{"code":0,"data":{"content":"account-token"}}' } });

it('enforces the countdown, extracts a token, selects the default role, and binds only after role confirmation', async () => {
    const close = vi.fn(), bound = vi.fn();
    render(<LocationBinding open onClose={close} onBound={bound} />);
    inputToken();
    fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bindWithCountdown' }));
    expect(api.exchange).not.toHaveBeenCalled();
    await advanceCountdown();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(api.exchange).toHaveBeenCalledExactlyOnceWith('skport', 'account-token', fixtureUid);
    expect(api.bind).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Role role-b/ })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' })); await Promise.resolve(); });
    expect(api.bind).toHaveBeenCalledExactlyOnceWith('flow', role('role-b', true), fixtureUid);
    expect(api.apply).toHaveBeenCalledExactlyOnceWith('skport', role('role-b', true));
    expect(api.cache).toHaveBeenCalledWith('fixture-user', binding);
    expect(bound).toHaveBeenCalledExactlyOnceWith(binding);
    expect(close).toHaveBeenCalledOnce();
});

it('binds a single role without enabling tracking for the import-only flow', async () => {
    api.exchange.mockResolvedValue({ flowId: 'single', roles: [role('only')] });
    const close = vi.fn();
    render(<LocationBinding open enableLocatorOnBound={false} onClose={close} />);
    await advanceCountdown(); inputToken();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bindOnly' })); await Promise.resolve(); });
    expect(api.bind).toHaveBeenCalledExactlyOnceWith('single', role('only'), fixtureUid);
    expect(api.apply).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
});

it('rejects an empty token and an empty role list without binding, then permits retry', async () => {
    render(<LocationBinding open onClose={vi.fn()} />); await advanceCountdown();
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
    const close = vi.fn(); render(<LocationBinding open onClose={close} />); await advanceCountdown(); inputToken();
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
        removeEFTrackerConf();
        api.exchange.mockRejectedValueOnce(new Error('需要进行设备验证'));
        const close = vi.fn();
        render(<LocationBinding open onClose={close} />);
        fireEvent.click(screen.getByRole('tab', { name: 'locator.binding.chinaTab' }));
        await advanceCountdown(); inputToken();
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
    expect(readEFTrackerConf()?.enabled).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.binding.authAndSync' })); await Promise.resolve(); });
    expect(api.freshStatus).toHaveBeenCalledTimes(2);
    expect(api.agree).toHaveBeenLastCalledWith({ roleId: 'role-b', serverId: 2, provider: 'skport', bindingVersion: 3 });
    expect(readEFTrackerConf()).toMatchObject({ enabled: true, locatorSync: true });
    expect(useLocatorStore.getState()).toMatchObject({ authOpen: false, bannerKey: null, viewMode: 'tracking' });
});

it('persists tracking options without losing the binding and keeps scope actions disabled when reminders are off', async () => {
    const close = vi.fn(); render(<LocationConfig open onClose={close} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: /Bound role/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'locator.config.trackPoints' }));
    expect(readEFTrackerConf()).toMatchObject({ roleId: 'role-b', trackPoints: false, enabled: false });
    const scope = screen.getByRole('button', { name: /locator.config.scope.balanced.title/ });
    expect((scope as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'locator.config.centerOnPosition' }));
    expect(readEFTrackerConf()?.centerOnPosition).toBe(true);
    api.unlink.mockRejectedValueOnce(new Error('unlink unavailable'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.roles.unlinkAll' })); await Promise.resolve(); });
    expect(screen.getByText('unlink unavailable')).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'locator.roles.unlinkAll' })); await Promise.resolve(); });
    expect(api.disable).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
});

it.each(['detached', 'off'] as const)('enabling centering handles the %s view mode', async (mode) => {
    saveEFTrackerConf({ ...readEFTrackerConf()!, enabled: true, centerOnPosition: false });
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
    expect(readEFTrackerConf()?.centerOnPosition).toBe(true);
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
    await advanceCountdown(); inputToken();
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
    await advanceCountdown(); inputToken(); fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' }));
    view.unmount();
    await act(async () => { pending.resolve({ flowId: 'obsolete', roles: [role('old')] }); await pending.promise; });
    expect(api.bind).not.toHaveBeenCalled(); expect(api.apply).not.toHaveBeenCalled(); expect(bound).not.toHaveBeenCalled();
});

it.each(['unmount', 'relogin', 'account-roundtrip'])('ignores a pending bind completion after %s', async (transition) => {
    api.exchange.mockResolvedValue({ flowId: 'old', roles: [role('old')] });
    const pending = deferred<{ binding: EFBindingSummary }>(); api.bind.mockReturnValue(pending.promise);
    const close = vi.fn(), bound = vi.fn(); const view = render(<LocationBinding open onClose={close} onBound={bound} />);
    await advanceCountdown(); inputToken();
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

it.each(['switch', 'unlink'] as const)('does not enable an obsolete role after a cross-tab %s', async (transition) => {
    primeCachedBinding({ ...binding, bindingVersion: 2 });
    const pending = deferred<{ binding: EFBindingSummary }>();
    api.bind.mockReturnValueOnce(pending.promise);
    if (transition === 'unlink') api.exchange.mockResolvedValueOnce({ flowId: 'single', roles: [role('role-b')] });
    const close = vi.fn();
    const bound = vi.fn();
    render(<LocationBinding open onClose={close} onBound={bound} />);
    await advanceCountdown();
    inputToken();
    const submit = () => act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'locator.binding.bind' }));
        await Promise.resolve();
    });
    await submit();
    if (transition === 'switch') {
        await submit();
    }
    expect(api.bind).toHaveBeenCalledOnce();

    const next = transition === 'switch' ? nextBinding : unbound;
    const config = transition === 'switch'
        ? { ...readEFTrackerConf(), baseUrl: nextBinding.provider, roleId: nextBinding.roleId,
            serverId: nextBinding.serverId, bindingUid: fixtureUid, bindingVersion: 4 }
        : { scope: ['balanced'], trackPoints: true, centerOnPosition: false };
    localStorage.setItem(BACKEND_CACHE_KEY, JSON.stringify({
        ver: 1, binding: { ts: Date.now(), uid: fixtureUid, value: next },
    }));
    localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify(config));
    api.freshStatus.mockResolvedValueOnce({ binding: next });
    await act(() => {
        pending.resolve({ binding });
        return pending.promise;
    });

    expect(api.freshStatus).toHaveBeenCalledOnce();
    expect(api.apply).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(getCachedBinding(fixtureUid).value).toEqual(next);
    if (transition === 'switch') {
        expect(readEFTrackerConf()).toMatchObject({ enabled: false, roleId: nextBinding.roleId, bindingVersion: 4 });
    } else {
        expect(readEFTrackerConf()).toBeNull();
    }
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
});

it('does not apply a previous session status after configuration changes account', async () => {
    api.roles.mockRejectedValueOnce(new Error('Role catalog unavailable'));
    const oldStatus = deferred<{ binding: EFBindingSummary }>();
    api.status.mockReturnValueOnce(oldStatus.promise);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(api.status).toHaveBeenCalledOnce();
    await act(async () => { useAuthStore.setState({ sessionUser: { uid: 'b', nickname: 'B' }, sessionVersion: 1 }); await Promise.resolve(); });
    expect(screen.getByRole('button', { name: /Bound role/ })).toBeTruthy();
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
    await act(() => {
        useAuthStore.getState().setSessionUser({ uid: fixtureUid, nickname: 'Fixture' });
        return Promise.resolve();
    });
    api.cache.mockClear();
    await act(async () => { pending.resolve({ binding }); await pending.promise; });
    expect(api.cache).not.toHaveBeenCalled();
    expect(api.disable).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(readEFTrackerConf()?.enabled).toBe(false);
    if (operation === 'policy') expect(useLocatorStore.getState().authOpen).toBe(true);
});

it('does not authorize a new policy episode from a response to the closed episode', async () => {
    const pending = deferred<{ binding: EFBindingSummary }>(); api.agree.mockReturnValueOnce(pending.promise);
    useLocatorStore.setState({ authOpen: true });
    render(<LocationAuth />);
    fireEvent.click(screen.getByRole('button', { name: 'locator.binding.authAndSync' }));
    act(() => { useLocatorStore.getState().closeAuth(); useLocatorStore.getState().openAuth(); });
    await act(async () => { pending.resolve({ binding }); await pending.promise; });
    expect(readEFTrackerConf()?.enabled).toBe(false);
    expect(useLocatorStore.getState().authOpen).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'locator.binding.authAndSync' }).disabled).toBe(false);
});


it('retains a known role while status fails and retries until a current status succeeds', async () => {
    api.roles.mockRejectedValueOnce(new Error('Role catalog unavailable'));
    primeCachedBinding(binding);
    api.status.mockRejectedValueOnce(new Error('offline'));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Bound role')).toBeTruthy();
    expect(api.cache).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(api.cache).toHaveBeenCalledWith('fixture-user', binding);
});

it('does not show a binding card for unknown status and cancels its retry when configuration closes', async () => {
    api.roles.mockRejectedValueOnce(new Error('Role catalog unavailable'));
    api.status.mockRejectedValue(new Error('offline'));
    const view = render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('common.loading')).toBeNull();
    expect(screen.getByRole('dialog').querySelector(`.${styles.roleCard}`)).toBeNull();
    view.rerender(<LocationConfig open={false} onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2400); });
    expect(api.status).toHaveBeenCalledOnce();
    expect(api.cache).not.toHaveBeenCalled();
});

it('opens login instead of retrying an unauthorized configuration status', async () => {
    api.roles.mockRejectedValueOnce(new Error('Role catalog unavailable'));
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
const settleRoles = () => act(async () => { await Promise.resolve(); });

it('reconciles the account heatmap revision and saves opt-out from locator settings', async () => {
    const buttonName = 'heatmap.contribute';
    const preference = { enabled: true, revision: 2, noticeVersion: 'heatmap-v1' };
    api.saveHeatmapPreference.mockRejectedValueOnce(new EFBackendError('Changed elsewhere', {
        status: 409, code: 'HEATMAP_PREFERENCE_CONFLICT', details: preference,
    })).mockResolvedValueOnce({ ...preference, enabled: false, revision: 3 });
    const view = render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    expect(api.saveHeatmapPreference).not.toHaveBeenCalled();
    const toggle = screen.getByRole('button', { name: buttonName, pressed: true });
    await act(async () => { fireEvent.click(toggle); await Promise.resolve(); });
    expect(screen.getByText('heatmap.preferenceChanged')).toBeTruthy();
    expect(api.saveHeatmapPreference).toHaveBeenCalledExactlyOnceWith(false, 0, fixtureUid);
    await act(async () => { fireEvent.click(toggle); await Promise.resolve(); });
    expect(api.saveHeatmapPreference).toHaveBeenNthCalledWith(2, false, 2, fixtureUid);
    expect(screen.getByRole('button', { name: buttonName, pressed: false })).toBe(toggle);

    api.heatmapPreference.mockResolvedValueOnce({ ...preference, enabled: false, revision: 3 });
    view.rerender(<LocationConfig open={false} onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    view.rerender(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    expect(api.heatmapPreference).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: buttonName, pressed: false })).toBeTruthy();
    act(() => { useAuthStore.setState({ sessionUser: null, sessionOwnerVersion: 1 }); });
    expect(screen.queryByRole('button', { name: buttonName })).toBeNull();
});

it('requires a confirmed account preference before offering a toggle and re-reads a lost save', async () => {
    const off = { enabled: false, revision: 4, noticeVersion: 'heatmap-v1' };
    api.heatmapPreference.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(off)
        .mockResolvedValueOnce({ ...off, enabled: true, revision: 5 });
    api.saveHeatmapPreference.mockRejectedValueOnce(new Error('lost reply'));
    const settings = { onClose: vi.fn(), onChangeBinding: vi.fn() };
    const view = render(<LocationConfig {...settings} open={false} />);
    expect(api.heatmapPreference).not.toHaveBeenCalled();
    view.rerender(<LocationConfig {...settings} open />);
    await settleRoles();
    expect(screen.queryByRole('button', { name: 'heatmap.contribute' })).toBeNull();
    expect(screen.getByText(/heatmap.preferenceError/)).toBeTruthy();
    await clickAndFlush('common.reload');
    expect(screen.getByRole('button', { name: 'heatmap.contribute', pressed: false })).toBeTruthy();
    expect(api.saveHeatmapPreference).not.toHaveBeenCalled();
    await clickAndFlush('heatmap.contribute');
    expect(api.saveHeatmapPreference).toHaveBeenCalledExactlyOnceWith(true, 4, fixtureUid);
    expect(screen.getByText(/heatmap.saveError/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'heatmap.contribute' })).toBeNull();
    await clickAndFlush('common.reload');
    expect(screen.getByRole('button', { name: 'heatmap.contribute', pressed: true })).toBeTruthy();
    expect(api.saveHeatmapPreference).toHaveBeenCalledOnce();
});

it('reopens settings instead of starting tracking with an unresolved opt-out after import-only binding', async () => {
    removeEFTrackerConf();
    api.exchange.mockResolvedValueOnce({ flowId: 'import', roles: [role('role-b')] });
    const form = render(<EndfieldBindingHost />);
    await act(async () => { requestEndfieldBinding({ enableLocator: false }); await Promise.resolve(); });
    await advanceCountdown();
    inputToken();
    await clickAndFlush('locator.binding.bindOnly');
    expect(getCachedBinding(fixtureUid).value).toEqual(binding);
    expect(readEFTrackerConf()).toMatchObject({ enabled: false, locatorSync: false });
    form.unmount();

    const pending = deferred<HeatmapPreference>();
    api.saveHeatmapPreference.mockReturnValueOnce(pending.promise);
    render(<><LocatorButton /><Tracker /></>);
    const primary = screen.getByRole('button', { name: 'mapControls.locationTracking' });
    fireEvent.pointerOver(primary, { pointerType: 'mouse' });
    await clickAndFlush('locator.config.title');
    await act(async () => { await vi.dynamicImportSettled(); });
    click('heatmap.contribute');
    expect(api.saveHeatmapPreference).toHaveBeenCalledExactlyOnceWith(false, 0, fixtureUid);

    const retryActivation = async () => {
        await clickAndFlush('common.close');
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        expect(screen.queryByRole('dialog')).toBeNull();
        await clickAndFlush('mapControls.locationTracking');
    };
    await retryActivation();
    expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    expect(api.heatmapPreference).toHaveBeenCalledTimes(2);
    expect(readEFTrackerConf()).toMatchObject({ enabled: false, locatorSync: false });
    expect(api.position).not.toHaveBeenCalled();

    api.heatmapPreference.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
        pending.reject(new Error('lost reply'));
        await pending.promise.catch(() => undefined);
    });
    expect(screen.getByText(/heatmap.preferenceError/)).toBeTruthy();
    await retryActivation();
    expect(screen.getByText('heatmap.preferenceChanged')).toBeTruthy();
    expect(useLocatorStore.getState().viewMode).toBe('off');
    expect(api.position).not.toHaveBeenCalled();
    expect(api.openSocket).not.toHaveBeenCalled();

    api.saveHeatmapPreference.mockResolvedValueOnce({ enabled: false, revision: 1, noticeVersion: 'heatmap-v1' });
    await clickAndFlush('heatmap.contribute');
    expect(api.saveHeatmapPreference).toHaveBeenNthCalledWith(2, false, 0, fixtureUid);
    api.position.mockResolvedValueOnce(position(binding, 12));
    await retryActivation();
    expect(readEFTrackerConf()).toMatchObject({ enabled: true, locatorSync: true });
    expect(api.position).toHaveBeenCalledOnce();
});

it('checks opt-outs begun during a binding lookup and accepts confirmation after settings unmount', async () => {
    const status = deferred<{ binding: EFBindingSummary }>(), pending = deferred<HeatmapPreference>();
    api.status.mockReturnValueOnce(status.promise);
    api.saveHeatmapPreference.mockReturnValueOnce(pending.promise);
    const settings = render(<HeatmapContribution />);
    await settleRoles();
    const activation = enableSession();
    await settleRoles();
    expect(api.status).toHaveBeenCalledOnce();
    click('heatmap.contribute');
    settings.unmount();
    status.resolve({ binding });
    expect(await activation).toBeUndefined();
    expect(readEFTrackerConf()?.enabled).toBe(false);
    await act(() => {
        pending.resolve({ enabled: false, revision: 1, noticeVersion: 'heatmap-v1' });
        return pending.promise;
    });
    expect(await enableSession()).toBe(true);
    expect(api.heatmapPreference).toHaveBeenCalledOnce();
});

it('discards a delayed heatmap opt-out reply after the session owner changes', async () => {
    const pending = deferred<HeatmapPreference>(), reread = deferred<HeatmapPreference>();
    api.saveHeatmapPreference.mockReturnValueOnce(pending.promise);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    click('heatmap.contribute');
    const saving = screen.getByRole<HTMLButtonElement>('button', { name: 'heatmap.contribute', pressed: true });
    expect(saving.disabled).toBe(true);
    act(() => useAuthStore.getState().setSessionUser({ uid: fixtureUid, nickname: 'Fixture' }));
    await settleRoles();
    expect(api.heatmapPreference).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'heatmap.contribute' })).toBeNull();
    api.heatmapPreference.mockReturnValueOnce(reread.promise);
    await act(async () => {
        pending.resolve({ enabled: false, revision: 1, noticeVersion: 'heatmap-v1' });
        await pending.promise;
    });
    expect(api.heatmapPreference).toHaveBeenCalledTimes(2);
    expect(await enableSession()).toBeUndefined();
    await act(() => {
        reread.resolve({ enabled: true, revision: 2, noticeVersion: 'heatmap-v1' });
        return reread.promise;
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'heatmap.contribute', pressed: true }).disabled).toBe(false);
    expect(await enableSession()).toBeUndefined();
    expect(readEFTrackerConf()?.enabled).toBe(false);
    api.heatmapPreference.mockResolvedValueOnce({ enabled: false, revision: 3, noticeVersion: 'heatmap-v1' });
    act(() => useAuthStore.getState().setSessionUser({ uid: fixtureUid, nickname: 'Fixture' }));
    await settleRoles();
    await act(async () => { expect(await enableSession()).toBe(true); });
});

it.each(['confirmed', 'lost reply', 'superseded'])('refetches after a pending heatmap save on reopening before allowing binding (%s)', async (outcome) => {
    const pending = deferred<HeatmapPreference>();
    const reread = deferred<HeatmapPreference>();
    const ready = vi.fn();
    const off = { enabled: false, revision: 1, noticeVersion: 'heatmap-v1' };
    api.saveHeatmapPreference.mockReturnValueOnce(pending.promise);
    const view = render(<HeatmapContribution onReadyChange={ready} />);
    await settleRoles();
    expect(ready).toHaveBeenLastCalledWith(true);
    act(() => {
        click('heatmap.contribute');
        expect(ready).toHaveBeenLastCalledWith(false);
    });
    view.unmount();
    api.heatmapPreference.mockReturnValueOnce(reread.promise);
    const reopened = vi.fn();
    render(<HeatmapContribution onReadyChange={reopened} />);
    await settleRoles();
    expect(api.heatmapPreference).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'heatmap.contribute' })).toBeNull();
    await act(async () => {
        if (outcome === 'lost reply') pending.reject(new Error('lost reply'));
        else pending.resolve(off);
        await pending.promise.catch(() => undefined);
    });
    expect(api.heatmapPreference).toHaveBeenCalledTimes(2);
    expect(reopened).not.toHaveBeenCalledWith(true);
    const revision = outcome === 'superseded' ? 2 : 0;
    await act(async () => {
        reread.resolve(outcome === 'confirmed' ? off : { ...off, enabled: true, revision });
        await reread.promise;
    });
    if (outcome !== 'confirmed') {
        expect(reopened).not.toHaveBeenCalledWith(true);
        expect(screen.getByText('heatmap.preferenceChanged')).toBeTruthy();
        expect(await enableSession()).toBeUndefined();
        api.saveHeatmapPreference.mockResolvedValueOnce({ ...off, revision: revision + 1 });
        await clickAndFlush('heatmap.contribute');
    }
    expect(screen.getByRole('button', { name: 'heatmap.contribute', pressed: false })).toBeTruthy();
    expect(reopened).toHaveBeenLastCalledWith(true);
});

it('blocks an open binding form during a settings save for the same account only', async () => {
    const pending = deferred<HeatmapPreference>();
    api.saveHeatmapPreference.mockReturnValueOnce(pending.promise);
    const settings = render(<HeatmapContribution />);
    render(<LocationBinding open onClose={vi.fn()} />);
    await advanceCountdown();
    const bind = () => screen.getByRole<HTMLButtonElement>('button', { name: 'locator.binding.bind' });
    expect(bind().disabled).toBe(false);
    fireEvent.click(within(settings.container).getByRole('button', { name: 'heatmap.contribute' }));
    expect(bind().disabled).toBe(true);
    expect(api.heatmapPreference).toHaveBeenCalledTimes(2);
    settings.unmount();
    act(() => useAuthStore.getState().setSessionUser({ uid: 'b', nickname: 'B' }));
    await advanceCountdown();
    expect(api.heatmapPreference).toHaveBeenLastCalledWith('b', expect.any(AbortSignal));
    expect(bind().disabled).toBe(false);
    await act(async () => { expect(await enableSession()).toBe(true); });
    await act(async () => {
        pending.resolve({ enabled: false, revision: 1, noticeVersion: 'heatmap-v1' });
        await pending.promise;
    });
    expect(api.heatmapPreference).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'heatmap.contribute', pressed: true })).toBeTruthy();
    api.heatmapPreference.mockResolvedValueOnce({ enabled: false, revision: 1, noticeVersion: 'heatmap-v1' });
    act(() => useAuthStore.getState().setSessionUser({ uid: fixtureUid, nickname: 'Fixture' }));
    await advanceCountdown();
    expect(screen.getByRole('button', { name: 'heatmap.contribute', pressed: false })).toBeTruthy();
    expect(bind().disabled).toBe(false);
});

it('disables the refresh button without replacing its label during role requests', async () => {
    const pendingRoles = deferred<EFRolesResponse>();
    const pendingRefresh = deferred<Awaited<ReturnType<typeof refreshEFRoles>>>();
    primeCachedBinding(binding);
    api.roles.mockReturnValueOnce(pendingRoles.promise);
    api.refresh.mockReturnValueOnce(pendingRefresh.promise);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);

    const refresh = () => screen.getByRole<HTMLButtonElement>('button', { name: 'locator.roles.refresh' });
    const expectBusy = () => {
        expect(refresh().disabled).toBe(true);
        expect(refresh().getAttribute('aria-busy')).toBe('true');
        expect(screen.queryByText('common.loading')).toBeNull();
        expect(screen.getByText('Bound role')).toBeTruthy();
    };
    expectBusy();

    await act(async () => { pendingRoles.resolve(roleList); await pendingRoles.promise; });
    expect(refresh().disabled).toBe(false);
    fireEvent.click(refresh());
    expectBusy();
    expect(screen.getByText('China character')).toBeTruthy();

    await act(async () => { pendingRefresh.resolve({ ...roleList, results: [] }); await pendingRefresh.promise; });
    expect(refresh().disabled).toBe(false);
});

it.each([0, 1, 2])('shows %s saved roles as separate original cards in tracking settings', async (count) => {
    const authorize = vi.fn();
    api.roles.mockResolvedValue({ ...roleList, roles: roleList.roles.slice(0, count) });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={authorize} />);
    await settleRoles();
    const dialog = screen.getByRole('dialog', { name: 'locator.config.title' });
    const settings = within(dialog);
    expect(settings.getByRole('button', { name: 'locator.config.trackPoints' })).toBeTruthy();
    expect(settings.getByRole('button', { name: 'heatmap.contribute', pressed: true })).toBeTruthy();
    const cards = dialog.querySelectorAll(`.${styles.configPane} > .${styles.roleCard}`);
    expect(cards).toHaveLength(Math.max(count, 1));
    expect(within(cards[0] as HTMLElement).getByText('Bound role')).toBeTruthy();
    for (const card of cards) {
        expect(card.querySelector(`.${styles.roleBar}`)).toBeTruthy();
        expect(card.querySelector(`.${styles.roleServer}`)).toBeTruthy();
        expect(card.querySelector(`.${styles.roleUid}`)).toBeTruthy();
        expect(card.querySelector(`.${styles.roleTag}`)).toBeTruthy();
    }
    if (count === 0) expect(settings.getByText('locator.roles.empty')).toBeTruthy();
    else expect(settings.getByRole<HTMLButtonElement>('button', { name: /Bound role/ }).disabled).toBe(true);
    expect(api.roles).toHaveBeenCalledOnce();
    expect(api.status).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    click('locator.binding.changeBinding');
    expect(authorize).toHaveBeenCalledOnce();
});

it.each([['desktop', false], ['mobile', true]] as const)('switches providers through the %s settings entry while preserving tracking (%s)', async (variant, enabled) => {
    vi.useRealTimers();
    api.mobile = variant === 'mobile';
    primeCachedBinding(binding);
    saveEFTrackerConf({ ...readEFTrackerConf()!, enabled, locatorSync: enabled, scope: ['gatherSpot'], trackPoints: false, centerOnPosition: true, intervalMs: 3500 });
    const next = { ...binding, provider: 'skland', bindingVersion: 4, nickname: chinaRole.nickname, serverName: 'China' } as const;
    api.switchRole.mockResolvedValue({ ok: true, binding: next, roles: roleList.roles });
    render(<LocatorButton variant={variant} />);
    if (api.mobile) click('locator.title');
    else fireEvent.pointerOver(screen.getByRole('button', { name: 'mapControls.locationTracking' }), { pointerType: 'mouse' });
    click('locator.config.title');
    await screen.findByRole('dialog', { name: 'locator.config.title' });
    await settleRoles();
    const active = screen.getByRole<HTMLButtonElement>('button', { name: /Bound role/ });
    expect(active.getAttribute('aria-current')).toBe('true');
    expect(active.disabled).toBe(true);
    expect(screen.getByRole('button', { name: /China character.*China.*role-b.*CN/ })).toBeTruthy();
    await clickAndFlush(/China character/);
    expect(api.switchRole).toHaveBeenCalledExactlyOnceWith({ provider: 'skland', serverId: 2, roleId: 'role-b', expectedVersion: 3 });
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', next);
    expect(readEFTrackerConf()).toMatchObject({ baseUrl: 'skland', roleId: 'role-b', bindingVersion: 4, enabled, locatorSync: enabled,
        scope: ['gatherSpot'], trackPoints: false, centerOnPosition: true, intervalMs: 3500 });
    expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    expect(screen.getByText(chinaRole.nickname)).toBeTruthy();
    click('locator.binding.changeBinding');
    expect(await screen.findByRole('tab', { name: 'locator.binding.globalTab' })).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeTruthy();
});

it('lets users re-enable a saved role and creates disabled local tracking preferences', async () => {
    removeEFTrackerConf();
    api.roles.mockResolvedValue({ ...roleList, binding: { ...binding, enabled: false }, roles: [globalRole] });
    api.switchRole.mockResolvedValue({ ok: true, binding: { ...binding, bindingVersion: 4 }, roles: [globalRole] });
    const switched = vi.fn();
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} onBindingSwitched={switched} />);
    await settleRoles();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Bound role/ }).disabled).toBe(false);
    await clickAndFlush(/Bound role/);
    expect(readEFTrackerConf()).toMatchObject({ enabled: false, locatorSync: false, bindingVersion: 4 });
    expect(switched).toHaveBeenLastCalledWith({ ...binding, bindingVersion: 4 });
});

it('keeps saved roles visible through partial and total refresh failures', async () => {
    api.refresh.mockResolvedValueOnce({ ...roleList, results: [{ accountId: 'global', status: 'synced' }, { accountId: 'china', status: 'unavailable' }] })
        .mockResolvedValueOnce({ ...roleList, results: [{ accountId: 'global', status: 'unavailable' }, { accountId: 'china', status: 'unavailable' }] })
        .mockRejectedValueOnce(new Error('offline'));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    for (const notice of ['partialRefresh', 'refreshFailed', 'refreshFailed']) {
        await clickAndFlush('locator.roles.refresh');
        expect(screen.getByText(`locator.roles.${notice}`)).toBeTruthy();
        expect(screen.getByRole<HTMLButtonElement>('button', { name: /China character/ }).disabled).toBe(false);
    }
    expect(api.refresh).toHaveBeenCalledTimes(3);
    expect(api.refresh).toHaveBeenLastCalledWith({}, expect.any(AbortSignal));
});

it('publishes an unbound projection after refreshing the saved roles', async () => {
    saveEFTrackerConf({ ...readEFTrackerConf()!, enabled: true, locatorSync: true, scope: ['manual'],
        trackPoints: false, centerOnPosition: true, intervalMs: 3500 });
    api.refresh.mockResolvedValue({ ...roleList, binding: unbound, roles: [], results: [] });
    const switched = vi.fn();
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} onBindingSwitched={switched} />);
    await settleRoles();
    await clickAndFlush('locator.roles.refresh');
    expect(switched).toHaveBeenLastCalledWith(unbound);
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', unbound);
    expect(readEFTrackerConf()).toBeNull();
    expect(JSON.parse(localStorage.getItem(LOCATOR_CONFIG_KEY)!)).toEqual({ scope: ['manual'], trackPoints: false, centerOnPosition: true, intervalMs: 3500 });
    expect(screen.getByText('locator.roles.empty')).toBeTruthy();
    click('locator.config.trackPoints');
    expect(readEFTrackerConf()).toBeNull();
    expect(readEFTrackerPreferences()).toEqual({ scope: ['manual'], trackPoints: true, centerOnPosition: true, intervalMs: 3500 });

    api.refresh.mockResolvedValueOnce({ ...roleList, binding: unbound, results: [] });
    api.switchRole.mockResolvedValueOnce({ ok: true, binding: { ...nextBinding, roleId: chinaRole.roleId }, roles: roleList.roles });
    await clickAndFlush('locator.roles.refresh');
    await clickAndFlush(/China character/);
    expect(readEFTrackerConf()).toMatchObject({ roleId: chinaRole.roleId, bindingVersion: 4, enabled: false,
        scope: ['manual'], trackPoints: true, centerOnPosition: true, intervalMs: 3500 });
});

it.each([[409, 'ENDFIELD_BINDING_VERSION_CONFLICT'], [404, 'ENDFIELD_ROLE_NOT_FOUND']] as const)('reloads roles for %s %s without resubmitting', async (status, code) => {
    const newer = { ...binding, bindingVersion: 5 };
    api.roles.mockResolvedValueOnce(roleList).mockResolvedValueOnce({ ...roleList, binding: newer });
    api.switchRole.mockRejectedValueOnce(new EFBackendError('changed', { status, code }));
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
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
    await settleRoles();
    await clickAndFlush(/China character/);
    for (const name of [/China character.*needsReauth/, /China sibling.*needsReauth/]) {
        expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    }
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Healthy character/ }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'locator.binding.changeBinding' })).toBeTruthy();
});

it.each(['unmount', 'reopen', 'owner'] as const)('ignores role reads abandoned by %s', async (boundary) => {
    const pending = deferred<EFRolesResponse>();
    api.roles.mockReturnValueOnce(pending.promise);
    const props = { onClose: vi.fn(), onChangeBinding: vi.fn() };
    const view = render(<LocationConfig {...props} open />);
    await settleRoles();
    const signal = api.roles.mock.calls[0][0] as AbortSignal;
    if (boundary === 'unmount') view.unmount();
    else if (boundary === 'owner') act(() => useAuthStore.getState().setSessionUser({ uid: fixtureUid, nickname: 'Fixture' }));
    else {
        view.rerender(<LocationConfig {...props} open={false} />);
        view.rerender(<LocationConfig {...props} open />);
    }
    expect(signal.aborted).toBe(true);
    await act(() => {
        pending.resolve({ ...roleList, binding: { ...binding, nickname: 'Stale projection' } });
        return pending.promise;
    });
    if (boundary === 'unmount') expect(screen.queryByRole('dialog', { name: 'locator.config.title' })).toBeNull();
    else expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    expect(screen.queryByText('Stale projection')).toBeNull();
});

it('reports a role catalog load error and retries with a refresh', async () => {
    api.roles.mockRejectedValueOnce(new Error('offline'));
    api.refresh.mockResolvedValueOnce({ ...roleList, results: [{ accountId: 'global', status: 'synced' }] });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    expect(screen.getByText('locator.roles.refreshFailed')).toBeTruthy();
    await clickAndFlush('locator.roles.refresh');
    expect(screen.getByRole('button', { name: /China character/ })).toBeTruthy();
});

it('does not let an earlier settings status read replace a switched role', async () => {
    api.roles.mockRejectedValueOnce(new Error('Role catalog unavailable'));
    const status = deferred<{ binding: EFBindingSummary }>();
    api.status.mockReturnValueOnce(status.promise);
    const next = { ...binding, provider: 'skland', bindingVersion: 4, nickname: chinaRole.nickname } as const;
    api.switchRole.mockResolvedValue({ ok: true, binding: next, roles: roleList.roles });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => {});
    api.refresh.mockResolvedValueOnce({ ...roleList, results: [] });
    await clickAndFlush('locator.roles.refresh');
    await clickAndFlush(/China character/);
    await act(() => { status.resolve({ binding }); return status.promise; });
    expect(api.cache).toHaveBeenLastCalledWith('fixture-user', next);
    expect(screen.getByText(chinaRole.nickname)).toBeTruthy();
});

it('pins policy consent to the captured role and version while reading the latest preferences', async () => {
    const pending = deferred<{ ok: true; binding: EFBindingSummary }>();
    api.agree.mockReturnValueOnce(pending.promise);
    saveEFTrackerConf({ ...readEFTrackerConf()!, baseUrl: 'skland', roleId: 'consent', bindingVersion: 5 });
    useLocatorStore.setState({ authOpen: true });
    render(<LocationAuth />);
    click('locator.binding.authAndSync');
    expect(api.agree).toHaveBeenCalledExactlyOnceWith({ provider: 'skland', serverId: 2, roleId: 'consent', bindingVersion: 5 });
    saveEFTrackerConf({ ...readEFTrackerConf()!, trackPoints: false });
    await act(() => { pending.resolve({ ok: true, binding: { ...binding, provider: 'skland', roleId: 'consent', bindingVersion: 5 } }); return pending.promise; });
    expect(readEFTrackerConf()).toMatchObject({ enabled: true, locatorSync: true, trackPoints: false });
    expect(useLocatorStore.getState().authOpen).toBe(false);
});

it('cannot enable a new binding from the consent response for the previous version', async () => {
    const pending = deferred<{ ok: true; binding: EFBindingSummary }>();
    api.agree.mockReturnValueOnce(pending.promise);
    saveEFTrackerConf({ ...readEFTrackerConf()!, bindingVersion: 5 });
    useLocatorStore.setState({ authOpen: true });
    render(<LocationAuth />);
    click('locator.binding.authAndSync');
    saveEFTrackerConf({ ...readEFTrackerConf()!, bindingVersion: 6 });
    await act(() => { pending.resolve({ ok: true, binding: { ...binding, provider: 'skland', roleId: 'consent', bindingVersion: 5 } }); return pending.promise; });
    expect(readEFTrackerConf()).toMatchObject({ enabled: false, bindingVersion: 6 });
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
});

it.each(['settles in the dialog', 'outlives the dialog', 'outlives the OEM session'] as const)('handles a submitted role switch that %s', async (boundary) => {
    const pending = deferred<{ ok: true; binding: EFBindingSummary; roles: EFBindingRoleSummary[] }>();
    const close = vi.fn(), authorize = vi.fn(), switched = vi.fn();
    api.switchRole.mockReturnValueOnce(pending.promise);
    const view = render(<LocationConfig open onClose={close} onChangeBinding={authorize} onBindingSwitched={switched} />);
    await settleRoles();
    switched.mockClear();
    click(/China character/);
    expect(api.switchRole).toHaveBeenCalledExactlyOnceWith({ provider: 'skland', roleId: chinaRole.roleId, serverId: 2, expectedVersion: 3 });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /China character/ }).disabled).toBe(true);
    expect(screen.queryByText('common.loading')).toBeNull();

    for (const label of ['locator.roles.refresh', 'locator.binding.changeBinding']) {
        const button = screen.getByRole<HTMLButtonElement>('button', { name: label });
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
    }
    expect(screen.queryByRole('button', { name: 'common.close' })).toBeNull();
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();

    if (boundary !== 'settles in the dialog') view.unmount();
    if (boundary === 'outlives the OEM session') act(() => useAuthStore.getState().setSessionUser({ uid: fixtureUid, nickname: 'Fixture' }));
    const selected = { ...nextBinding, roleId: chinaRole.roleId };
    await act(() => { pending.resolve({ ok: true, binding: selected, roles: roleList.roles }); return pending.promise; });
    if (boundary === 'outlives the OEM session') {
        expect(getCachedBinding(fixtureUid).value).toEqual(binding);
        expect(readEFTrackerConf()).toMatchObject({ baseUrl: binding.provider, bindingVersion: 3 });
        expect(switched).not.toHaveBeenCalled();
    } else {
        expect(getCachedBinding(fixtureUid).value).toEqual(selected);
        expect(readEFTrackerConf()).toMatchObject({ baseUrl: selected.provider, roleId: selected.roleId, bindingVersion: 4 });
        expect(switched).toHaveBeenCalledExactlyOnceWith(selected);
    }
});

function installExternalBinding(next: EFBindingSummary, eventKey: string | null) {
    const prefs = readEFTrackerPreferences();
    localStorage.setItem(BACKEND_CACHE_KEY, JSON.stringify({ ver: 1, binding: { ts: Date.now(), uid: fixtureUid, value: next } }));
    localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify(next.bound ? {
        ...prefs, baseUrl: next.provider, roleId: next.roleId, serverId: next.serverId, bindingVersion: next.bindingVersion,
        bindingUid: fixtureUid, enabled: true, locatorSync: true,
    } : prefs));
    if (eventKey) window.dispatchEvent(new StorageEvent('storage', { key: eventKey }));
}

it('reconciles a delayed switch reply against fresh status after another tab unlinks', async () => {
    const pending = deferred<Response>();
    const network = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({ binding: unbound }));
    vi.stubGlobal('fetch', network);
    api.switchRole.mockImplementation(switchEFRole);
    api.freshStatus.mockImplementation(getEFBindingStatusFresh);
    const onBindingSwitched = vi.fn();
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} onBindingSwitched={onBindingSwitched} />);
    await settleRoles();
    click(/China character/);
    expect(network.mock.lastCall?.[0]).toContain('/switch-role');
    onBindingSwitched.mockClear();
    api.cache.mockClear();

    act(() => installExternalBinding(unbound, null));
    const switched = { ...nextBinding, roleId: chinaRole.roleId };
    await act(() => { pending.resolve(Response.json({ ok: true, binding: switched, roles: roleList.roles })); return pending.promise; });

    expect(network).toHaveBeenCalledTimes(2);
    expect(network.mock.lastCall).toEqual([expect.stringContaining('/status'), expect.objectContaining({ cache: 'no-store' })]);
    expect(api.cache).toHaveBeenCalledExactlyOnceWith(fixtureUid, unbound);
    expect(onBindingSwitched).not.toHaveBeenCalledWith(switched);
    expect(getCachedBinding(fixtureUid).value).toEqual(unbound);
    expect(readEFTrackerConf()).toBeNull();
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
});

it('keeps the newer cross-tab role when a delayed roles refresh reports unbound', async () => {
    const pending = deferred<Response>();
    const network = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({ binding: nextBinding }));
    vi.stubGlobal('fetch', network);
    api.refresh.mockImplementation(refreshEFRoles);
    api.freshStatus.mockImplementation(getEFBindingStatusFresh);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    click('locator.roles.refresh');
    expect(network.mock.lastCall?.[0]).toContain('/roles/refresh');
    api.cache.mockClear();

    act(() => installExternalBinding(nextBinding, BACKEND_CACHE_KEY));
    await act(() => { pending.resolve(Response.json({ ...roleList, binding: unbound, roles: [], results: [] })); return pending.promise; });

    expect(network).toHaveBeenCalledTimes(2);
    expect(network.mock.lastCall).toEqual([expect.stringContaining('/status'), expect.objectContaining({ cache: 'no-store' })]);
    expect(api.cache).toHaveBeenCalledExactlyOnceWith(fixtureUid, nextBinding);
    expect(getCachedBinding(fixtureUid).value).toEqual(nextBinding);
    expect(readEFTrackerConf()).toMatchObject({ roleId: nextBinding.roleId, bindingVersion: 4, enabled: true });
    expect(screen.getByText('locator.roles.changed')).toBeTruthy();
    expect(screen.getByRole('button', { name: /China character/ })).toBeTruthy();
});

const position = (value: EFBindingSummary, x: number, socketTicket?: string): EFPositionEnvelope => ({
    binding: value, socketTicket, data: { isOnline: true, mapId: 'map02', levelId: 'map02_lv010', pos: { x, y: 0, z: 0 } },
});

function Tracker() {
    useLocator(undefined, true);
    return null;
}

it.each(['refresh after unmount', 'lost response after commit'] as const)('moves the live socket to the switched role after %s', async (scenario) => {
    const pending = deferred<Response>(), status = deferred<Response>();
    const network = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    vi.stubGlobal('fetch', network);
    api.switchRole.mockImplementation(switchEFRole);
    api.freshStatus.mockImplementation(getEFBindingStatusFresh);
    primeCachedBinding(binding);
    const selected = { ...nextBinding, roleId: chinaRole.roleId };
    saveEFTrackerConf({ enabled: true, locatorSync: true, baseUrl: 'skport', roleId: globalRole.roleId, serverId: globalRole.serverId,
        bindingVersion: 3, bindingUid: fixtureUid });
    const oldSocket = Object.assign(new EventTarget(), { close: vi.fn() });
    const newSocket = Object.assign(new EventTarget(), { close: vi.fn() });
    api.openSocket.mockReturnValueOnce(oldSocket).mockReturnValueOnce(newSocket);
    api.position.mockResolvedValueOnce(position(binding, 12, 'ticket-a')).mockResolvedValueOnce(position(selected, 24, 'ticket-b'));
    const sendOldPosition = () => oldSocket.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'position', ...position(binding, 99) }),
    }));
    render(<Tracker />);
    const settings = render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => {});
    expect(useLocatorStore.getState().lastPosition?.gameX).toBe(12);
    await settleRoles();

    click(/China character/);
    expect(oldSocket.close).toHaveBeenCalledOnce();
    act(() => { sendOldPosition(); });
    expect(useLocatorStore.getState().lastPosition).toBeNull();
    if (scenario === 'refresh after unmount') {
        settings.unmount();
        const { sessionOwnerVersion } = useAuthStore.getState();
        network.mockResolvedValueOnce(Response.json({ user: { uid: fixtureUid, nickname: 'Refreshed' } }));
        await act(async () => { await refreshSessionUser(); });
        expect(useAuthStore.getState()).toMatchObject({ sessionVersion: 1, sessionOwnerVersion });
        await act(() => { pending.resolve(Response.json({ ok: true, binding: selected, roles: roleList.roles })); return pending.promise; });
        expect(api.freshStatus).not.toHaveBeenCalled();
    } else {
        network.mockReturnValueOnce(status.promise);
        await act(async () => { pending.reject(new TypeError('Failed to fetch')); await pending.promise.catch(() => {}); });
        expect(network.mock.lastCall).toEqual([expect.stringContaining('/status'), expect.objectContaining({ cache: 'no-store' })]);
        act(() => { sendOldPosition(); });
        expect(useLocatorStore.getState().lastPosition).toBeNull();
        expect(api.openSocket).toHaveBeenCalledOnce();
        await act(() => { status.resolve(Response.json({ binding: selected })); return status.promise; });
        expect(screen.getByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    }

    expect(getCachedBinding(fixtureUid).value).toEqual(selected);
    expect(readEFTrackerConf()).toMatchObject({ baseUrl: 'skland', bindingVersion: 4, enabled: true, locatorSync: true });
    expect(api.openSocket).toHaveBeenCalledTimes(2);
    expect(api.openSocket).toHaveBeenLastCalledWith({ includeBinding: true, socketTicket: 'ticket-b' });
    act(() => { sendOldPosition(); });
    expect(useLocatorStore.getState()).toMatchObject({ viewMode: 'tracking', lastPosition: { gameX: 24 } });
});

it('enables tracking when the mount lookup caches the shared status before the click resumes', async () => {
    removeEFTrackerConf();
    const pending = deferred<Response>();
    const network = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    vi.stubGlobal('fetch', network);
    api.status.mockImplementation(getEFBindingStatus);
    render(<LocatorButton />);
    await act(async () => {});
    const button = screen.getByRole('button', { name: 'mapControls.locationTracking' });
    expect(network).toHaveBeenCalledOnce();
    fireEvent.click(button);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(useLocatorStore.getState().viewMode).toBe('off');

    await act(() => { pending.resolve(Response.json({ binding })); return pending.promise; });

    expect(network).toHaveBeenCalledOnce();
    expect(api.cache).toHaveBeenCalledExactlyOnceWith(fixtureUid, binding);
    expect(readEFTrackerConf()).toMatchObject({ roleId: binding.roleId, bindingVersion: 3, enabled: true, locatorSync: true });
    expect(useLocatorStore.getState().viewMode).toBe('tracking');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.getAttribute('aria-busy')).toBe('false');
});

it('exposes desktop settings when the first position fills the cache ahead of status', async () => {
    const status = deferred<{ binding: EFBindingSummary }>(), firstPosition = deferred<EFPositionEnvelope>();
    api.status.mockReturnValueOnce(status.promise);
    api.position.mockReturnValueOnce(firstPosition.promise);
    saveEFTrackerConf({ enabled: true, locatorSync: true, baseUrl: 'skport', roleId: globalRole.roleId, serverId: globalRole.serverId,
        bindingVersion: 3, bindingUid: fixtureUid });
    render(<><LocatorButton /><Tracker /></>);
    await act(async () => {});
    expect(getCachedBinding(fixtureUid).hit).toBe(false);
    expect(api.status).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'locator.config.title' })).toBeNull();
    await act(() => { firstPosition.resolve(position(binding, 12)); return firstPosition.promise; });
    expect(getCachedBinding(fixtureUid).value).toEqual(binding);

    const button = screen.getByRole('button', { name: 'mapControls.locationTracking' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
    fireEvent.pointerOver(button, { pointerType: 'mouse' });
    expect(screen.getByRole('button', { name: 'locator.config.title' })).toBeTruthy();
    await act(() => { status.resolve({ binding: unbound }); return status.promise; });
    expect(screen.getByRole('button', { name: 'locator.config.title' })).toBeTruthy();
    expect(getCachedBinding(fixtureUid).value).toEqual(binding);
});

it.each([
    { endpoint: 'roles', eventKey: BACKEND_CACHE_KEY, next: nextBinding, delayed: binding },
    { endpoint: 'roles', eventKey: LOCATOR_CONFIG_KEY, next: unbound, delayed: binding },
    { endpoint: 'roles', eventKey: BACKEND_CACHE_KEY, next: nextBinding, delayed: unbound },
    { endpoint: 'roles', eventKey: null, next: unbound, delayed: binding },
    { endpoint: 'status', eventKey: LOCATOR_CONFIG_KEY, next: unbound, delayed: binding },
] as const)('discards a delayed $endpoint projection with storage event $eventKey and bound=$next.bound', async ({ endpoint, eventKey, next, delayed }) => {
    const pending = deferred<EFRolesResponse>();
    primeCachedBinding(binding);
    if (endpoint === 'status') api.roles.mockRejectedValueOnce(new Error('Role catalog unavailable'));
    const lookup = endpoint === 'roles' ? api.roles : api.status;
    lookup.mockReturnValueOnce(pending.promise);
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    expect(lookup).toHaveBeenCalledOnce();
    api.cache.mockClear();
    act(() => { installExternalBinding(next, eventKey); });
    await act(() => { pending.resolve({ ...roleList, binding: delayed }); return pending.promise; });

    expect(api.cache).not.toHaveBeenCalled();
    expect(getCachedBinding(fixtureUid).value).toEqual(next);
    if (next.bound) expect(readEFTrackerConf()).toMatchObject({ roleId: next.roleId, bindingVersion: next.bindingVersion });
    else expect(readEFTrackerConf()).toBeNull();
    if (endpoint === 'roles') expect(screen.getByText('locator.roles.changed')).toBeTruthy();
});

it('displays the region beside each saved role and blocks a disabled current role that needs reauthorization', async () => {
    api.roles.mockResolvedValue({ ...roleList, binding: { ...binding, enabled: false }, roles: [
        { ...globalRole, needsReauth: true, serverName: 'EU/AMER' },
        { ...globalRole, roleId: 'eu', nickname: 'Europe character', serverName: 'EU' },
        { ...globalRole, roleId: 'asia', nickname: 'Asia character', serverName: 'Asia' },
        { ...globalRole, roleId: 'sea', nickname: 'SEA character', serverName: 'SEA' },
        { ...globalRole, roleId: 'mainland', nickname: 'Mainland character', serverName: 'China' },
        { ...globalRole, roleId: 'other', nickname: 'Other character', serverName: 'Unknown' },
        chinaRole,
    ] });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await settleRoles();
    for (const [name, tag] of [
        ['Bound role', 'EU/AMER'], ['Europe character', 'EU'], ['Asia character', 'APAC'],
        ['SEA character', 'APAC'], ['Mainland character', 'CN'], ['Other character', 'GLOBAL'],
        ['China character', 'CN'],
    ]) {
        const row = screen.getByRole('button', { name: new RegExp(name) });
        expect(within(row).getByText(tag, { selector: `.${styles.roleTag}`, exact: true })).toBeTruthy();
    }
    const current = screen.getByRole<HTMLButtonElement>('button', { name: /Bound role/ });
    expect(current.getAttribute('aria-current')).toBe('true');
    expect(current.disabled).toBe(true);
    fireEvent.click(current);
    expect(api.switchRole).not.toHaveBeenCalled();
});

it('uses a neutral region tag when unbound', async () => {
    api.roles.mockResolvedValueOnce({ ...roleList, binding: unbound, roles: [] });
    render(<LocationConfig open onClose={vi.fn()} onChangeBinding={vi.fn()} />);
    await act(async () => {});
    expect(screen.getByText('-', { selector: `.${styles.roleTag}` })).toBeTruthy();
});

it('consumes a desktop binding request before the mobile locator remounts', async () => {
    vi.useRealTimers();
    const desktop = render(<LocatorButton variant="desktop" />);
    act(() => useLocatorStore.getState().reqBind());
    expect(await screen.findByRole('tab', { name: 'locator.binding.globalTab' })).toBeTruthy();
    const dialog = screen.getByRole('dialog');
    click('common.close');
    await waitForElementToBeRemoved(dialog);
    expect(screen.queryByRole('dialog')).toBeNull();
    desktop.unmount();

    render(<LocatorButton variant="mobile" />);
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => useLocatorStore.getState().reqBind());
    expect(await screen.findByRole('tab', { name: 'locator.binding.globalTab' })).toBeTruthy();
});

it('resolves the server role before opening first-snapshot consent and authorizing its version', async () => {
    const status = deferred<{ binding: EFBindingSummary }>();
    api.freshStatus.mockReturnValueOnce(status.promise);
    api.position.mockRejectedValueOnce(new EFBackendError('policy required', { status: 403, code: 'ENDFIELD_UPSTREAM_REJECTED', details: { upstreamCode: 19002 } }));
    api.position.mockResolvedValue({ binding: nextBinding, data: { isOnline: false, mapId: '', levelId: '', pos: { x: 0, y: 0, z: 0 } } });
    api.agree.mockResolvedValueOnce({ ok: true, binding: nextBinding });
    primeCachedBinding(binding);
    saveEFTrackerConf({ ...readEFTrackerConf()!, roleId: binding.roleId!, bindingVersion: binding.bindingVersion, enabled: true, locatorSync: true });
    function LocatorWithConsent() {
        useLocator(undefined, true);
        return <LocationAuth />;
    }
    render(<LocatorWithConsent />);
    await act(async () => {});
    expect(api.position).toHaveBeenCalledOnce();
    const { signal, ...query } = api.position.mock.calls[0][0]!;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(query).toEqual({ includeBinding: true, includeSocketTicket: true });
    expect(api.freshStatus).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(useLocatorStore.getState().authOpen).toBe(false);

    await act(() => { status.resolve({ binding: nextBinding }); return status.promise; });
    expect(getCachedBinding(fixtureUid).value).toEqual(nextBinding);
    expect(readEFTrackerConf()).toMatchObject({ baseUrl: 'skland', roleId: nextBinding.roleId, bindingVersion: 4 });
    expect(api.position).toHaveBeenCalledOnce();
    await clickAndFlush('locator.binding.authAndSync');
    expect(api.agree).toHaveBeenCalledExactlyOnceWith({ provider: 'skland', serverId: 2, roleId: nextBinding.roleId, bindingVersion: 4 });
    expect(useLocatorStore.getState().authOpen).toBe(false);
    expect(api.freshStatus).toHaveBeenCalledOnce();
});

it.each(['SESSION_REQUIRED', 'TOKEN_EXPIRED'])('opens OEM login when policy consent returns %s', async (code) => {
    saveEFTrackerConf({ ...readEFTrackerConf()!, roleId: binding.roleId!, bindingVersion: binding.bindingVersion });
    api.agree.mockRejectedValueOnce(new EFBackendError('Session unavailable', { status: 401, code }));
    useLocatorStore.getState().openAuth();
    render(<LocationAuth />);
    await clickAndFlush('locator.binding.authAndSync');
    expect(useLocatorStore.getState().authOpen).toBe(false);
    expect(openOemAuthModal).toHaveBeenCalledExactlyOnceWith('login');
    expect(screen.queryByText('Session unavailable')).toBeNull();
});

it('expands the mobile locator on the first tap when mount lookup caches the shared status first', async () => {
    removeEFTrackerConf();
    const pending = deferred<Response>();
    const network = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise);
    vi.stubGlobal('fetch', network);
    api.status.mockImplementation(getEFBindingStatus);
    const { container } = render(<LocatorButton variant="mobile" />);
    await act(async () => {});
    const button = screen.getByRole('button', { name: 'locator.title' });
    const shell = container.querySelector('[data-guide="mobile-locator-shell"]');
    expect(shell?.getAttribute('data-expanded')).toBe('false');
    expect(network).toHaveBeenCalledOnce();

    fireEvent.click(button);
    expect(button.getAttribute('aria-busy')).toBe('true');

    await act(() => { pending.resolve(Response.json({ binding })); return pending.promise; });

    expect(network).toHaveBeenCalledOnce();
    expect(api.cache).toHaveBeenCalledExactlyOnceWith(fixtureUid, binding);
    expect(getCachedBinding(fixtureUid).value).toEqual(binding);
    expect(button.getAttribute('aria-busy')).toBe('false');
    expect(shell?.getAttribute('data-expanded')).toBe('true');
});

it('opens location settings when the heatmap requests configuration', async () => {
    vi.useRealTimers();
    primeCachedBinding(binding);
    render(<LocatorButton />);
    act(() => useLocatorStore.getState().reqConfig());
    expect(await screen.findByRole('dialog', { name: 'locator.config.title' })).toBeTruthy();
    expect(useLocatorStore.getState().configReq).toBe(0);
});
