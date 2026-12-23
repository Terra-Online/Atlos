import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import type { EFBindingSummary, EFTrackerConf } from '@/services/endfield';
import { deferred } from '../../../test-support/pages';
import { applyRole, enableSession, disableSession, syncTrackerConfBinding } from './session';

const api = vi.hoisted(() => ({ status: vi.fn(), cache: vi.fn(), save: vi.fn(), config: null as EFTrackerConf | null, cached: null as EFBindingSummary | null }));
vi.mock('@/services/endfield', async (original) => ({ ...await original<typeof import('@/services/endfield')>(), getEFBindingStatus: api.status }));
vi.mock('@/services/endfield/config', async (original) => ({ ...await original<typeof import('@/services/endfield/config')>(),
    readEFTrackerConf: () => api.config, saveEFTrackerConf: api.save }));
vi.mock('@/services/cache/backend', async (original) => ({ ...await original<typeof import('@/services/cache/backend')>(),
    getCachedSession: () => ({ hit: false, value: null }), setCachedSession: vi.fn(),
    getCachedBinding: () => ({ hit: api.cached !== null, value: api.cached }), setCachedBinding: api.cache }));
const initial = { auth: useAuthStore.getState(), locator: useLocatorStore.getState() };
const binding: EFBindingSummary = { bound: true, enabled: true, roleId: 'old-role', serverId: 1, provider: 'skport' };
beforeEach(() => {
    vi.useFakeTimers(); api.status.mockReset(); api.cache.mockClear().mockReturnValue(true); api.cached = null;
    api.save.mockReset().mockImplementation((next: EFTrackerConf) => { api.config = next; });
    useAuthStore.setState({ sessionUser: { uid: 'a', nickname: 'A' }, sessionVersion: 0 });
    useLocatorStore.setState({ viewMode: 'off' });
    api.config = { enabled: false, locatorSync: false, baseUrl: 'skport', roleId: 'old-role', serverId: 1, scope: ['balanced'] };
});
afterEach(() => { useAuthStore.setState(initial.auth, true); useLocatorStore.setState(initial.locator, true); vi.useRealTimers(); });

it.each(['relogin', 'account-roundtrip', 'disable'] as const)('does not enable tracking from an old status after %s', async (boundary) => {
    const pending = deferred<{ binding: EFBindingSummary }>(); api.status.mockReturnValue(pending.promise);
    const enable = enableSession();
    if (boundary === 'disable') disableSession();
    else {
        useAuthStore.setState({ sessionUser: boundary === 'relogin' ? null : { uid: 'b', nickname: 'B' }, sessionVersion: 1 });
        useAuthStore.setState({ sessionUser: { uid: 'a', nickname: 'A' }, sessionVersion: 2 });
    }
    pending.resolve({ binding });
    expect(await enable).toBeUndefined();
    expect(api.cache).not.toHaveBeenCalled();
    expect(api.config?.enabled).toBe(false);
    expect(api.config?.locatorSync).toBe(false);
    expect(useLocatorStore.getState().viewMode).toBe('off');
});

it('uses current preferences and the valid binding when enabling succeeds', async () => {
    const pending = deferred<{ binding: EFBindingSummary }>(); api.status.mockReturnValue(pending.promise);
    const enable = enableSession();
    api.config = { ...api.config!, scope: ['collection'], centerOnPosition: true };
    pending.resolve({ binding });
    expect(await enable).toBe(true);
    expect(api.cache).toHaveBeenCalledWith('a', binding);
    expect(api.config).toMatchObject({ enabled: true, scope: ['collection'], centerOnPosition: true });
    expect(useLocatorStore.getState().viewMode).toBe('tracking');
});

it('does not activate after the initiating UI owner disappears', async () => {
    const pending = deferred<{ binding: EFBindingSummary }>(); api.status.mockReturnValue(pending.promise);
    let current = true;
    const enable = enableSession(() => current);
    current = false;
    pending.resolve({ binding });
    expect(await enable).toBeUndefined();
    expect(api.cache).not.toHaveBeenCalled();
    expect(api.config?.enabled).toBe(false);
});

it('reports an unbound current account separately from cancellation', async () => {
    api.status.mockResolvedValue({ binding: { bound: false, enabled: false } });
    expect(await enableSession()).toBe(false);
    expect(useLocatorStore.getState().viewMode).toBe('off');
});


it('retries status errors without changing tracking until a valid binding is known', async () => {
    api.status.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ binding });
    const pending = enableSession();
    await vi.advanceTimersByTimeAsync(0);
    expect(useLocatorStore.getState().viewMode).toBe('off');
    expect(api.cache).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(800);
    expect(await pending).toBe(true);
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(useLocatorStore.getState().viewMode).toBe('tracking');
});

it.each(['disable', 'account-switch', 'owner-close'] as const)('stops status retries after %s', async (boundary) => {
    api.status.mockRejectedValue(new Error('offline'));
    const controller = new AbortController();
    const pending = enableSession(() => true, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    if (boundary === 'disable') disableSession();
    else if (boundary === 'account-switch') useAuthStore.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    else controller.abort();
    expect(await pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2400);
    expect(api.status).toHaveBeenCalledOnce();
    expect(api.config?.enabled).toBe(false);
});

it('starts from a versioned cached role without a status read or rewriting the cached timestamp', async () => {
    api.cached = { ...binding, bindingVersion: 3 };
    api.config = { ...api.config!, scope: ['manual'], trackPoints: false, centerOnPosition: true, intervalMs: 4200 };
    expect(await enableSession()).toBe(true);
    expect(api.status).not.toHaveBeenCalled();
    expect(api.cache).not.toHaveBeenCalled();
    expect(api.config).toMatchObject({ enabled: true, locatorSync: true, bindingVersion: 3, scope: ['manual'], trackPoints: false, centerOnPosition: true, intervalMs: 4200 });
});

it('loads status for an unversioned cached role and saves its version', async () => {
    api.cached = binding;
    api.status.mockResolvedValue({ binding: { ...binding, bindingVersion: 7 } });
    expect(await enableSession()).toBe(true);
    expect(api.status).toHaveBeenCalledOnce();
    expect(api.config).toMatchObject({ enabled: true, bindingVersion: 7 });
});

it('leaves an already cancelled fast-start activation inactive', async () => {
    api.cached = { ...binding, bindingVersion: 3 };
    const controller = new AbortController();
    controller.abort();
    expect(await enableSession(() => true, controller.signal)).toBeUndefined();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.status).not.toHaveBeenCalled();
});

it('synchronizes only the active role and avoids writing an identical configuration', () => {
    api.config = { ...api.config!, enabled: true, locatorSync: false, trackPoints: false, scope: [], centerOnPosition: true, intervalMs: 1200 };
    const next = { ...binding, provider: 'skland', roleId: 'switch', serverId: 2, bindingVersion: 4 } as const;
    syncTrackerConfBinding(next);
    expect(api.config).toEqual({ enabled: true, locatorSync: false, baseUrl: 'skland', roleId: 'switch', serverId: 2,
        bindingUid: 'a', bindingVersion: 4, scope: [], trackPoints: false, centerOnPosition: true, intervalMs: 1200 });
    syncTrackerConfBinding(next);
    expect(api.save).toHaveBeenCalledOnce();
    api.config = null;
    syncTrackerConfBinding(next);
    expect(api.config).toMatchObject({ enabled: false, locatorSync: false, roleId: 'switch', bindingVersion: 4, scope: ['balanced'] });
});

it('rejects an older tracker projection for the same owner and accepts it for a different owner', () => {
    api.config = { ...api.config!, bindingUid: 'a', roleId: 'new-role', bindingVersion: 5 };
    const older = { ...binding, bindingVersion: 4 };
    expect(syncTrackerConfBinding(older)).toBe(false);
    expect(api.save).not.toHaveBeenCalled();
    expect(api.config).toMatchObject({ roleId: 'new-role', bindingVersion: 5 });

    useAuthStore.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    expect(syncTrackerConfBinding(older)).toBe(true);
    expect(api.config).toMatchObject({ bindingUid: 'b', roleId: 'old-role', bindingVersion: 4 });
});

it('adopts a verified binding for the current OEM user when the legacy tracker has a higher unscoped version', () => {
    api.config = { ...api.config!, bindingVersion: 9, roleId: 'legacy', centerOnPosition: true };
    const verified = { ...binding, bindingVersion: 1 };
    expect(syncTrackerConfBinding(verified)).toBe(true);
    expect(api.config).toMatchObject({ bindingUid: 'a', roleId: 'old-role', bindingVersion: 1, centerOnPosition: true });
});

it('copies the cached version immediately after a bind only for the matching provider and role', () => {
    const role = { roleId: binding.roleId!, serverId: binding.serverId!, nickname: 'New role', level: 1, serverName: '', serverType: '', isDefault: true };
    api.cached = { ...binding, bindingVersion: 9 };
    applyRole('skport', role);
    expect(api.config?.bindingVersion).toBe(9);
    applyRole('skland', role);
    expect(api.config?.bindingVersion).toBeUndefined();
});
