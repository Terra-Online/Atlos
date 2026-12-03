import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/auth';
import { useUserRecordStore } from '@/store/userRecord';
import { useMarkerStore } from '@/store/marker';
import * as history from '@/store/history';
import { BACKEND_CACHE_KEY, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { deferred } from '../../../test-support/pages';
import { switchEFRole } from './backendClient';
import { getBindingMutationRevision } from './bindingState';
import { LOCATOR_CONFIG_KEY, readEFTrackerConf, saveEFTrackerConf } from './config';
import { importOfficial, loadOfficialMarksSnapshot, verifyOfficialMarksSnapshotCurrent } from './officialMarks';

const auth = useAuthStore.getState();
const record = useUserRecordStore.getState();
const markers = useMarkerStore.getState();
const network = vi.fn<typeof fetch>();
const binding = { bound: true, enabled: true, provider: 'skland', serverId: 2, roleId: 'r', bindingVersion: 7 } as const;
const official = { binding, markedIds: ['hash'], pointIds: ['official', 'official'], markers: [] };
const tracker = { enabled: false, locatorSync: false, baseUrl: binding.provider, roleId: binding.roleId,
    serverId: binding.serverId, bindingVersion: binding.bindingVersion, bindingUid: 'a' };

beforeEach(() => {
    network.mockReset();
    localStorage.clear();
    vi.stubGlobal('fetch', network);
    useAuthStore.getState().setSessionUser({ uid: 'a', nickname: 'A' });
});
afterEach(() => {
    useAuthStore.setState(auth, true);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useUserRecordStore.setState(record, true);
    useMarkerStore.setState(markers, true);
});

it.each(['local role switch', 'local cache write', 'local tracker update', 'cross-tab cache', 'cross-tab tracker'] as const)(
    'blocks stale marks when a %s wins while the final status read is in flight', async (change) => {
        const next = { ...binding, roleId: 'next', bindingVersion: 8 } as const;
        const config = { enabled: false, locatorSync: false, baseUrl: binding.provider, roleId: binding.roleId,
            serverId: binding.serverId, bindingVersion: binding.bindingVersion, bindingUid: 'a' };
        setCachedBinding('a', binding);
        saveEFTrackerConf(config);
        const reply = deferred<Response>(), finalStatusStarted = deferred<void>();
        network.mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(official))
            .mockImplementationOnce(() => { finalStatusStarted.resolve(); return reply.promise; })
            .mockResolvedValueOnce(Response.json({ ok: true, binding: next, roles: [] }));

        const replace = vi.spyOn(history, 'replacePointProgressFromExternal');
        const select = vi.spyOn(useMarkerStore.getState(), 'setSelected');
        const userRecord = useUserRecordStore.getState();
        const imported = expect(importOfficial()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
        await finalStatusStarted.promise;
        expect(network.mock.lastCall?.[0]).toContain('/binding/v1/endfield/status');
        const revision = getBindingMutationRevision();
        if (change === 'local role switch') {
            await expect(switchEFRole({ provider: next.provider, roleId: next.roleId, serverId: next.serverId, expectedVersion: binding.bindingVersion }))
                .resolves.toMatchObject({ binding: next });
        } else if (change === 'local cache write') {
            expect(setCachedBinding('a', next)).toBe(true);
        } else if (change === 'local tracker update') {
            saveEFTrackerConf({ ...config, roleId: next.roleId, bindingVersion: next.bindingVersion });
        } else if (change === 'cross-tab cache') {
            localStorage.setItem(BACKEND_CACHE_KEY, JSON.stringify({ ver: 1, binding: { uid: 'a', ts: Date.now(), value: next } }));
            window.dispatchEvent(new StorageEvent('storage', { key: BACKEND_CACHE_KEY }));
        } else {
            localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify({ ...config, roleId: next.roleId, bindingVersion: next.bindingVersion }));
            window.dispatchEvent(new StorageEvent('storage', { key: LOCATOR_CONFIG_KEY }));
        }
        expect(getBindingMutationRevision()).toBeGreaterThan(revision);
        reply.resolve(Response.json({ binding }));
        await imported;
        expect(replace).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
        expect(useUserRecordStore.getState()).toBe(userRecord);
    },
);

it('changes the revision again when a switch settles after the snapshot was loaded', async () => {
    const switched = deferred<Response>(), final = deferred<Response>(), statusStarted = deferred<void>();
    const next = { ...binding, roleId: 'next', bindingVersion: 8 } as const;
    network.mockReturnValueOnce(switched.promise)
        .mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(official))
        .mockImplementationOnce(() => { statusStarted.resolve(); return final.promise; });
    const mutation = switchEFRole({ provider: next.provider, roleId: next.roleId, serverId: next.serverId, expectedVersion: binding.bindingVersion });
    const imported = expect(importOfficial()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
    await statusStarted.promise;
    switched.resolve(Response.json({ ok: true, binding: next, roles: [] }));
    await mutation;
    final.resolve(Response.json({ binding }));
    await imported;
});

it('attaches the binding tuple and auth owner to the preview and rejects an account roundtrip', async () => {
    network.mockResolvedValueOnce(Response.json(official));
    const preview = await loadOfficialMarksSnapshot({ expectedVersion: binding.bindingVersion });
    const { provider, serverId, roleId, bindingVersion } = binding;
    expect(preview.binding).toEqual({ provider, serverId, roleId, bindingVersion });
    expect(preview.owner).toEqual({ uid: 'a', sessionVersion: useAuthStore.getState().sessionVersion });
    expect(preview.officialPointIds).toEqual(['official']);
    useAuthStore.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    useAuthStore.getState().setSessionUser({ uid: 'a', nickname: 'A' });
    expect(await verifyOfficialMarksSnapshotCurrent(preview)).toBe(false);
    expect(network).toHaveBeenCalledOnce();
});

it('rejects an unversioned official marks response', async () => {
    network.mockResolvedValueOnce(Response.json({ ...official, binding: { ...binding, bindingVersion: undefined } }));
    await expect(loadOfficialMarksSnapshot()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
});

it('pins a direct import and leaves both stores untouched if the same role has a newer selection version', async () => {
    const userRecord = useUserRecordStore.getState(), markers = useMarkerStore.getState();
    network.mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(official))
        .mockResolvedValueOnce(Response.json({ binding: { ...binding, bindingVersion: 8 } }));
    await expect(importOfficial()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
    expect(useUserRecordStore.getState()).toBe(userRecord);
    expect(useMarkerStore.getState()).toBe(markers);
    const paths = network.mock.calls.flatMap(([url]) => typeof url === 'string' ? [url] : []);
    expect(paths[1]).toContain('/sync/v1/official?expectedVersion=7');
    expect(paths.filter((path) => path.endsWith('/status'))).toHaveLength(2);
});

it('skips marker selection when replacing progress synchronously switches the active role', async () => {
    const next = { ...binding, roleId: 'next', bindingVersion: 8 };
    const select = vi.spyOn(useMarkerStore.getState(), 'setSelected');
    const selectBatch = vi.spyOn(useMarkerStore.getState(), 'setSelectedBatch');
    const unsubscribe = useUserRecordStore.subscribe((state, previous) => {
        if (state.activePoints !== previous.activePoints) setCachedBinding('a', next);
    });
    network.mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(official))
        .mockResolvedValueOnce(Response.json({ binding }));

    try {
        await expect(importOfficial()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
        expect(useUserRecordStore.getState().activePoints).toEqual(['official']);
        expect(getCachedBinding('a').value).toEqual(next);
        expect(select).not.toHaveBeenCalled();
        expect(selectBatch).not.toHaveBeenCalled();
        expect(useMarkerStore.getState().selectedPoints).toEqual(markers.selectedPoints);
    } finally {
        unsubscribe();
    }
});

it('imports the new device selection on the first try and a retry with local tracking off', async () => {
    setCachedBinding('a', { ...binding, roleId: 'old', bindingVersion: 6 });
    saveEFTrackerConf({ ...tracker, roleId: 'old', bindingVersion: 6 });
    const pointIds = ['official', 'second'];
    const marksResponse = { ...official, pointIds, markedIds: pointIds };
    for (let attempt = 0; attempt < 2; attempt += 1) {
        network.mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(marksResponse))
            .mockResolvedValueOnce(Response.json({ binding }));
    }
    const selectBatch = vi.spyOn(useMarkerStore.getState(), 'setSelectedBatch');

    await expect(importOfficial()).resolves.toEqual({ imported: 2, alreadyImported: 0, unresolved: 0 });
    expect(selectBatch).toHaveBeenCalledExactlyOnceWith(pointIds, true);
    expect(getCachedBinding('a').value).toEqual(binding);
    expect(readEFTrackerConf()).toMatchObject(tracker);
    expect(useUserRecordStore.getState().activePoints).toEqual(pointIds);
    expect(useMarkerStore.getState().selectedPoints).toEqual(expect.arrayContaining(pointIds));
    await expect(importOfficial()).resolves.toEqual({ imported: 0, alreadyImported: 2, unresolved: 0 });
    expect(network).toHaveBeenCalledTimes(6);
});

it.each([
    { bound: false, enabled: false },
    { ...binding, roleId: 'next', bindingVersion: 8 },
])('keeps an intervening local selection (bound=$bound) during the initial import status read', async (next) => {
    setCachedBinding('a', { ...binding, roleId: 'old', bindingVersion: 6 });
    const pending = deferred<Response>();
    network.mockReturnValueOnce(pending.promise);
    const failed = expect(importOfficial()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
    setCachedBinding('a', next);
    pending.resolve(Response.json({ binding }));

    await failed;
    expect(getCachedBinding('a').value).toEqual(next);
    expect(network).toHaveBeenCalledOnce();
});

it.each([BACKEND_CACHE_KEY, LOCATOR_CONFIG_KEY])('continues importing after a metadata-only storage update to %s', async (key) => {
    setCachedBinding('a', binding);
    saveEFTrackerConf(tracker);
    const reply = deferred<Response>(), finalStatusStarted = deferred<void>();
    network.mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(official))
        .mockImplementationOnce(() => { finalStatusStarted.resolve(); return reply.promise; });
    const imported = importOfficial();
    await finalStatusStarted.promise;
    const revision = getBindingMutationRevision();
    const oldValue = localStorage.getItem(key);
    const newValue = JSON.stringify(key === BACKEND_CACHE_KEY
        ? { ver: 1, binding: { ts: Date.now() - 100, uid: 'a', value: { ...binding, updatedAt: '2026-12-03' } } }
        : { ...tracker, trackPoints: false });
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue }));
    reply.resolve(Response.json({ binding }));

    await expect(imported).resolves.toMatchObject({ imported: 1 });
    expect(getBindingMutationRevision()).toBe(revision);
});
