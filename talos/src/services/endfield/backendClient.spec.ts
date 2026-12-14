import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../../../test-support/pages';
import { SESSION_REVALIDATE_EVENT } from '@/services/auth/sessionEvents';
import { BACKEND_CACHE_KEY, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { LOCATOR_CONFIG_KEY, saveEFTrackerConf } from './config';

let client: typeof import('./backendClient');
let auth: typeof import('@/store/auth').useAuthStore;
const network = vi.fn<typeof fetch>();
const response = (roleId: string) => Response.json({ binding: { bound: true, enabled: true, roleId, serverId: 1 } });

beforeEach(async () => {
    vi.resetModules(); vi.useFakeTimers({ toFake: ['Date'] }); network.mockReset(); localStorage.clear();
    network.mockImplementation(() => Promise.resolve(response('latest')));
    vi.stubGlobal('fetch', network);
    ({ useAuthStore: auth } = await import('@/store/auth'));
    auth.getState().setSessionUser({ uid: 'a', nickname: 'A' });
    client = await import('./backendClient');
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('deduplicates current session requests, expires the cache and preserves HTTP credentials', async () => {
    const pending = deferred<Response>(); network.mockReturnValue(pending.promise);
    const first = client.getEFBindingStatus(), second = client.getEFBindingStatus();
    expect(second).toBe(first);
    pending.resolve(response('current')); expect((await first).binding.roleId).toBe('current');
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('current');
    expect(network).toHaveBeenCalledOnce();
    const [url, options] = network.mock.calls[0];
    expect(url).toContain('/binding/v1/endfield/status');
    expect(options?.credentials).toBe('include');
    expect(options?.headers).toBeInstanceOf(Headers);
    vi.setSystemTime(Date.now() + 3001);
    network.mockResolvedValueOnce(response('after-ttl'));
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('after-ttl');
    expect(network).toHaveBeenCalledTimes(2);
});

it.each(['account-switch', 'relogin', 'account-roundtrip'] as const)('does not reuse a warm binding cache after %s', async (boundary) => {
    network.mockResolvedValueOnce(response('old')).mockResolvedValueOnce(response('fresh'));
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('old');
    if (boundary === 'relogin') auth.getState().clearSessionUser();
    else auth.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    if (boundary !== 'account-switch') auth.getState().setSessionUser({ uid: 'a', nickname: 'A' });
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('fresh');
    expect(network).toHaveBeenCalledTimes(2);
});

it('starts a new account request and keeps its lock when an older request finishes', async () => {
    const older = deferred<Response>(), newer = deferred<Response>();
    network.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const oldRequest = client.getEFBindingStatus();
    auth.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    const newRequest = client.getEFBindingStatus();
    expect(network).toHaveBeenCalledTimes(2);
    older.resolve(response('old')); await oldRequest;
    expect(client.getEFBindingStatus()).toBe(newRequest);
    newer.resolve(response('fresh')); expect((await newRequest).binding.roleId).toBe('fresh');
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('fresh');
    expect(network).toHaveBeenCalledTimes(2);
});

it('does not let a previous account mutation invalidate the new account status request', async () => {
    const unlink = deferred<Response>(), status = deferred<Response>();
    network.mockReturnValueOnce(unlink.promise).mockReturnValueOnce(status.promise);
    const oldMutation = client.unlinkEFBinding();
    auth.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    const newStatus = client.getEFBindingStatus();
    unlink.resolve(Response.json({ ok: true, binding: { bound: false, enabled: false } })); await oldMutation;
    expect(client.getEFBindingStatus()).toBe(newStatus);
    status.resolve(response('b')); expect((await newStatus).binding.roleId).toBe('b');
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('b');
    expect(network).toHaveBeenCalledTimes(2);
});

it('cannot refill an invalidated status cache or clear a newer status lock after a binding mutation', async () => {
    const oldStatus = deferred<Response>(), bind = deferred<Response>(), newStatus = deferred<Response>();
    network.mockReturnValueOnce(oldStatus.promise).mockReturnValueOnce(bind.promise).mockReturnValueOnce(newStatus.promise);
    const stale = client.getEFBindingStatus();
    const mutation = client.bindEFRole('flow', { roleId: 'new-role', serverId: 1 }, 'a');
    bind.resolve(Response.json({ ok: true, binding: { bound: true, enabled: true, roleId: 'new-role', serverId: 1 } })); await mutation;
    const fresh = client.getEFBindingStatus();
    oldStatus.resolve(response('stale')); await stale;
    expect(client.getEFBindingStatus()).toBe(fresh);
    newStatus.resolve(response('new-role')); expect((await fresh).binding.roleId).toBe('new-role');
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('new-role');
    expect(network).toHaveBeenCalledTimes(3);
});

it('keeps a later mutation in charge of cache invalidation within the same account', async () => {
    const first = deferred<Response>(), last = deferred<Response>(), status = deferred<Response>();
    network.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise).mockReturnValueOnce(status.promise);
    const oldMutation = client.bindEFRole('old-flow', { roleId: 'old-role', serverId: 1 }, 'a');
    const latestMutation = client.unlinkEFBinding();
    const duringMutation = client.getEFBindingStatus();
    first.resolve(Response.json({ ok: true, binding: { bound: true, enabled: true } })); await oldMutation;
    expect(client.getEFBindingStatus()).toBe(duringMutation);
    last.resolve(Response.json({ ok: true, binding: { bound: false, enabled: false } })); await latestMutation;
    status.resolve(response('during-mutation')); await duringMutation;
    expect((await client.getEFBindingStatus()).binding.roleId).toBe('latest');
    expect(network).toHaveBeenCalledTimes(4);
});

it('forces an independent status read when a shared request is pending and keeps aborts local', async () => {
    const pending = deferred<Response>();
    const cancelled = new AbortController();
    network.mockReturnValueOnce(pending.promise).mockImplementationOnce((_request, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
    })).mockResolvedValueOnce(response('fresh'));
    const shared = client.getEFBindingStatus();
    const forced = client.getEFBindingStatusFresh(cancelled.signal);
    const other = client.getEFBindingStatusFresh();
    cancelled.abort();
    await expect(forced).rejects.toMatchObject({ name: 'AbortError' });
    await expect(other).resolves.toMatchObject({ binding: { roleId: 'fresh' } });
    expect(client.getEFBindingStatus()).toBe(shared);
    pending.resolve(response('shared'));
    await expect(shared).resolves.toMatchObject({ binding: { roleId: 'shared' } });
    network.mockResolvedValueOnce(response('newer'));
    expect((await client.getEFBindingStatusFresh()).binding.roleId).toBe('newer');
    expect(network).toHaveBeenCalledTimes(4);
});

it.each(['switch-role', 'roles/refresh'] as const)('lets %s replace a racing status result in the same scope', async (path) => {
    const oldStatus = deferred<Response>(), duringMutation = deferred<Response>();
    const next = { bound: true, enabled: true, provider: 'skland', roleId: 'new', serverId: 2, bindingVersion: 4 };
    network.mockReturnValueOnce(oldStatus.promise).mockResolvedValueOnce(Response.json({ binding: next, roles: [] }))
        .mockReturnValueOnce(duringMutation.promise);
    const old = client.getEFBindingStatus();
    const signal = new AbortController().signal;
    const input = { provider: 'skland', serverId: 2, roleId: 'new', expectedVersion: 3 } as const;
    const mutation = path === 'switch-role' ? client.switchEFRole(input, signal) : client.refreshEFRoles({ accountId: 'account' }, signal);
    const racing = client.getEFBindingStatus();
    await mutation;
    oldStatus.resolve(response('old'));
    duringMutation.resolve(response('during'));
    for (const result of await Promise.all([old, racing, client.getEFBindingStatus()])) expect(result.binding).toEqual(next);
    expect(network.mock.calls[1][0]).toContain(`/binding/v1/endfield/${path}`);
    expect(network.mock.calls[1][1]).toMatchObject({ method: 'POST', signal, body: JSON.stringify(path === 'switch-role' ? input : { accountId: 'account' }) });
    expect(network).toHaveBeenCalledTimes(3);
});

it('sends versioned tracker, policy, official marks and role requests with their contract parameters', async () => {
    const signal = new AbortController().signal;
    await client.getEFPosition({ includeBinding: true, includeSocketTicket: true, expectedBindingVersion: 5, signal });
    await client.getEFOfficialMarks({ expectedVersion: 5, signal });
    await client.getEFRoles(signal);
    const selection = { provider: 'skland', roleId: 'r', serverId: 2, bindingVersion: 5 } as const;
    const binding = { ...selection, bound: true, enabled: true };
    network.mockResolvedValueOnce(Response.json({ ok: true, binding }));
    const result = await client.agreePolicy(selection);
    expect(result.ok).toBe(true);
    expect(result.binding).toEqual(binding);
    await client.refreshEFRoles();
    const paths = network.mock.calls.map(([url]) => typeof url === 'string' ? url : null);
    expect(paths[0]).toContain('/locator/position?binding=1&socket_ticket=1&expectedBindingVersion=5');
    expect(new Headers(network.mock.calls[0][1]?.headers).get('x-oem-expected-uid')).toBe('a');
    expect(paths[1]).toContain('/sync/v1/official?expectedVersion=5');
    expect(paths[2]).toContain('/binding/v1/endfield/roles');
    for (const [, options] of network.mock.calls.slice(0, 3)) expect(options?.signal).toBe(signal);
    expect(paths[3]).toContain('/locator/agree-policy');
    expect(network.mock.calls[3][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ ...selection, serverId: '2' }) });
    expect(network.mock.calls[4][1]?.body).toBe('{}');
});

it('omits the owner header when a read has no local session', async () => {
    auth.getState().clearSessionUser();
    await client.getEFPosition();
    await client.getEFBindingStatus();
    await client.getEFBindingStatusFresh();
    expect(network).toHaveBeenCalledTimes(3);
    for (const [, options] of network.mock.calls) {
        expect(new Headers(options?.headers).has('x-oem-expected-uid')).toBe(false);
        expect(options?.credentials).toBe('include');
    }
});

it('sends the confirmed UID at both binding steps and revalidates only on account mismatch', async () => {
    const revalidate = vi.fn();
    const role = { serverId: 2, roleId: 'role' };
    const mismatch = { code: 'ENDFIELD_BINDING_ACCOUNT_MISMATCH' };
    network.mockResolvedValueOnce(Response.json(mismatch, { status: 409 }))
        .mockResolvedValueOnce(Response.json({ error: mismatch }, { status: 409 }))
        .mockResolvedValueOnce(Response.json({ code: 'ENDFIELD_CAPTCHA_REQUIRED' }, { status: 409 }));
    window.addEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    try {
        await expect(client.exchangeEFToken('skport', 'external-token', 'a')).rejects.toMatchObject(mismatch);
        expect(revalidate).toHaveBeenCalledOnce();
        await expect(client.bindEFRole('flow', role, 'a')).rejects.toMatchObject(mismatch);
        expect(revalidate).toHaveBeenCalledTimes(2);
        expect(network.mock.calls[0][1]).toMatchObject({
            method: 'POST', credentials: 'include',
            body: JSON.stringify({ provider: 'skport', token: 'external-token', expectedUid: 'a' }),
        });
        expect(network.mock.calls[1][1]).toMatchObject({
            method: 'POST', credentials: 'include',
            body: JSON.stringify({ flowId: 'flow', ...role, expectedUid: 'a' }),
        });
        await expect(client.exchangeEFToken('skport', 'external-token', 'a')).rejects.toMatchObject({ code: 'ENDFIELD_CAPTCHA_REQUIRED' });
        expect(revalidate).toHaveBeenCalledTimes(2);
        await expect(client.exchangeEFToken('skport', 'external-token', '')).rejects.toThrow('owner');
        await expect(client.bindEFRole('flow', role, '')).rejects.toThrow('owner');
        expect(network).toHaveBeenCalledTimes(3);
    } finally {
        window.removeEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    }
});

it('verifies heatmap reads and binds writes to the displayed account even if the cookie changes', async () => {
    const preference = { enabled: true, revision: 0, noticeVersion: 'heatmap-v1' };
    const signal = new AbortController().signal;
    const revalidate = vi.fn();
    window.addEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    try {
        network.mockResolvedValueOnce(Response.json({ ...preference, uid: 'a' }))
            .mockResolvedValueOnce(Response.json({ code: 'HEATMAP_ACCOUNT_MISMATCH' }, { status: 409 }))
            .mockResolvedValueOnce(Response.json({ ...preference, uid: 'b' }))
            .mockResolvedValueOnce(Response.json(preference));
        await expect(client.getHeatmapPreference('a', signal)).resolves.toMatchObject(preference);
        expect(network.mock.calls[0][0]).toContain('/locator/heatmap-preference?includeUid=1');
        expect(network.mock.calls[0][1]).toMatchObject({ signal, cache: 'no-store', credentials: 'include' });
        await expect(client.setHeatmapPreference(false, 0, 'a')).rejects.toMatchObject({ code: 'HEATMAP_ACCOUNT_MISMATCH' });
        expect(network.mock.calls[1][0]).toContain('/locator/heatmap-preference');
        expect(network.mock.calls[1][1]).toMatchObject({
            method: 'PUT', keepalive: true, credentials: 'include',
            body: JSON.stringify({ enabled: false, revision: 0, expectedUid: 'a' }),
        });
        expect(revalidate).toHaveBeenCalledOnce();
        await expect(client.getHeatmapPreference('a')).rejects.toThrow('owner');
        expect(revalidate).toHaveBeenCalledTimes(2);
        await expect(client.getHeatmapPreference('a')).rejects.toThrow('owner');
        await expect(client.setHeatmapPreference(false, 0, '')).rejects.toThrow('owner');
        expect(network).toHaveBeenCalledTimes(4);
    } finally {
        window.removeEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    }
});

it('rejects malformed or future binding cache timestamps without changing the time of a read', () => {
    const key = BACKEND_CACHE_KEY;
    try {
        vi.setSystemTime(new Date('2026-12-03T01:00:00Z'));
        const now = Date.now();
        for (const ts of ['123', null, now + 1, now - 7 * 24 * 60 * 60 * 1000 - 1]) {
            localStorage.setItem(key, JSON.stringify({ ver: 1, binding: { ts, uid: 'a', value: { bound: true, enabled: true } } }));
            expect(getCachedBinding('a').hit).toBe(false);
        }
        setCachedBinding('a', { bound: true, enabled: true });
        const stored = localStorage.getItem(key);
        vi.setSystemTime(now + 1000);
        expect(getCachedBinding('a').hit).toBe(true);
        expect(getCachedBinding('b').hit).toBe(false);
        expect(localStorage.getItem(key)).toBe(stored);
    } finally {
        localStorage.removeItem(key);
    }
});

it('keeps a newer binding projection for the same UID while accepting a current unbound result', () => {
    const active = { bound: true, enabled: true, provider: 'skport', serverId: 1, roleId: 'new', bindingVersion: 5 } as const;
    expect(setCachedBinding('a', active)).toBe(true);
    const serialized = localStorage.getItem(BACKEND_CACHE_KEY);
    const older = { ...active, roleId: 'old', bindingVersion: 4 };
    expect(setCachedBinding('a', older)).toBe(false);
    expect(localStorage.getItem(BACKEND_CACHE_KEY)).toBe(serialized);
    expect(getCachedBinding('a').value).toEqual(active);

    const unbound = { bound: false, enabled: false };
    expect(setCachedBinding('a', unbound)).toBe(true);
    expect(getCachedBinding('a').value).toEqual(unbound);
    saveEFTrackerConf({ baseUrl: 'skport', enabled: true, locatorSync: true, roleId: 'new', serverId: 1, bindingVersion: 5, bindingUid: 'a' });
    expect(localStorage.getItem(LOCATOR_CONFIG_KEY)).toBeTruthy();
    expect(setCachedBinding('a', older)).toBe(false);
    expect(setCachedBinding('b', older)).toBe(true);
    expect(getCachedBinding('b').value).toEqual(older);
});

it('treats inaccessible local storage as a miss and tolerates a write', () => {
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    try {
        expect(getCachedBinding('a').hit).toBe(false);
        expect(() => setCachedBinding('a', { bound: true, enabled: true })).not.toThrow();
    } finally {
        blocked.mockRestore();
    }
});
