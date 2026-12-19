// @vitest-environment-options { "url": "https://beta.opendfieldmap.org/" }
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetch: vi.fn(), sync: vi.fn() }));
vi.mock('@/services/progress', () => ({
    registerProgressManifest: () => Promise.resolve({ ok: true }),
    getProgressMarkerIndex: () => Promise.resolve({ markerIndexHash: 'index', pointIds: ['42'] }),
    getProgressManifestPayload: () => Promise.resolve({ markerIndexHash: 'index', pointIds: ['42'] }),
    fetchCloudProgress: api.fetch,
    syncCloudProgress: api.sync,
}));
vi.mock('@/component/shared/sync/conflict', () => ({ default: () => null }));

const uat = 'atlos:beta:uat:';
const prod = 'atlos:beta:prod:';
const selection = 'atlos:beta:backend';
const progress = (id: string) => JSON.stringify({ state: { activePoints: [id], activeArchives: [`archive-${id}`], updatedAt: 1 }, version: 0 });
// Only a fresh module graph observes a new per-tab selection; static store imports would hydrate too early.

beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_ORG_BETA', '1');
    localStorage.clear();
    sessionStorage.clear();
});
afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
});

it('isolates legacy and concurrent map/Intel progress, storage events and broadcasts across a reload', async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('BroadcastChannel', class {
        constructor(readonly name: string) {}
        set onmessage(listener: () => void) { listeners.set(this.name, listener); }
        postMessage() { listeners.get(this.name)?.(); }
        close() {}
    });
    for (const prefix of ['', prod]) {
        localStorage.setItem(`${prefix}points-storage`, progress('old'));
        localStorage.setItem(`${prefix}talos-progress-sync`, JSON.stringify({ version: 5, state: { baselineUid: 'same', baseline: { revision: 'old' } } }));
        localStorage.setItem(`${prefix}marker-filter`, JSON.stringify({ state: { selectedPoints: ['old'] } }));
        localStorage.setItem(`${prefix}endfield.tracker.config`, JSON.stringify({ roleId: 'old', serverId: 1, baseUrl: 'cn' }));
        localStorage.setItem(`${prefix}talos:backendCache`, JSON.stringify({ ver: 1, binding: { uid: 'same', ts: Date.now(), value: { bound: true } } }));
    }
    const map = await import('./userRecord');
    expect(map.useUserRecordStore.getState()).toMatchObject({ activePoints: [], activeArchives: [] });
    expect((await import('./progressSync')).useProgressSyncStore.getState().baseline).toBeNull();
    expect((await import('./marker')).useMarkerStore.getState().selectedPoints).toEqual([]);
    expect((await import('@/services/endfield/config')).readEFTrackerConf()).toBeNull();
    expect((await import('@/services/cache/backend')).getCachedBinding('same').hit).toBe(false);
    const changed = vi.fn();
    const stop = map.observeProgressStorage(changed);
    try {
        sessionStorage.setItem(selection, 'prod');
        vi.resetModules();
        const other = await import('./userRecord');
        expect(other.useUserRecordStore.getState().activePoints).toEqual(['old']);
        other.useUserRecordStore.setState({ activePoints: ['prod'] });
        localStorage.setItem(`${uat}points-storage`, progress('uat'));
        for (const key of ['points-storage', `${prod}points-storage`]) window.dispatchEvent(new StorageEvent('storage', { key }));
        other.publishProgressChange();
        expect(changed).not.toHaveBeenCalled();
        map.publishProgressChange();
        expect(map.useUserRecordStore.getState()).toMatchObject({ activePoints: ['uat'], activeArchives: ['archive-uat'] });
        localStorage.setItem(`${uat}points-storage`, progress('next'));
        window.dispatchEvent(new StorageEvent('storage', { key: `${uat}points-storage` }));
        expect(changed).toHaveBeenCalledTimes(2);
        expect(map.useUserRecordStore.getState().activePoints).toEqual(['next']);
        expect(JSON.parse(localStorage.getItem(`${prod}points-storage`)!)).toMatchObject({ state: { activePoints: ['prod'] } });
        expect(localStorage.getItem('points-storage')).toBe(progress('old'));
    } finally { stop(); }
});

it('replays and acknowledges only the UAT mutation even when the same uid and marker index exist in all queues', async () => {
    const key = 'talos-progress-pending-mutation:same';
    const pending = (clientMutationId: string) => JSON.stringify({
        uid: 'same', pointIds: ['42'],
        payload: { baseRevision: 'previous', markerIndexHash: 'index', clientMutationId, updatedAt: 7, setPointIds: ['42'], clearPointIds: [] },
    });
    localStorage.setItem('points-storage', progress('legacy'));
    localStorage.setItem(`${uat}points-storage`, progress('42'));
    for (const prefix of ['', prod, uat]) localStorage.setItem(prefix + key, pending(prefix || 'legacy'));
    api.sync.mockResolvedValue({ ok: true, progress: { revision: 'ack', markerIndexHash: 'index', updatedAt: 7, retainedPointIds: [] } });
    const { useAuthStore } = await import('./auth');
    const { useProgressSyncStore } = await import('./progressSync');
    const { default: ProgressSyncHost } = await import('@/component/shared/sync/ProgressSyncHost');
    useAuthStore.getState().setSessionUser({ uid: 'same', nickname: 'Test' });
    render(<ProgressSyncHost />);
    await waitFor(() => expect(useProgressSyncStore.getState().status).toBe('synced'));
    expect(api.sync).toHaveBeenCalledOnce();
    expect(api.sync.mock.calls[0][0]).toMatchObject({ clientMutationId: uat });
    expect(api.fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(uat + key)).toBeNull();
    expect(localStorage.getItem(prod + key)).toBe(pending(prod));
    expect(localStorage.getItem(key)).toBe(pending('legacy'));
    expect(JSON.parse(localStorage.getItem(`${uat}talos-progress-sync`)!)).toMatchObject({ state: { baselineUid: 'same' } });
});

it('lists and clears only active backend data, even for direct paths and whole-storage actions', async () => {
    sessionStorage.setItem(selection, 'prod');
    for (const storage of [localStorage, sessionStorage]) {
        for (const prefix of ['', uat, prod]) storage.setItem(`${prefix}points-storage`, progress('saved'));
    }
    localStorage.setItem('ui-prefs', 'theme');
    const databases = { databases: () => Promise.resolve([{ name: 'legacy' }, { name: `${uat}records` }]), open: vi.fn(), deleteDatabase: vi.fn() };
    const caches = { keys: () => Promise.resolve(['legacy', `${uat}images`]), open: vi.fn(), delete: vi.fn() };
    vi.stubGlobal('indexedDB', databases);
    vi.stubGlobal('caches', caches);
    const { getStorageTreeMapData, clearStorageItem, clearAllStorage } = await import('@/services/storageInspector');
    const tree = await getStorageTreeMapData();
    expect(tree.find(node => node.name === 'LocalStorage')?.children?.map(node => node.name)).toEqual([`${prod}points-storage`]);
    await clearStorageItem(['LocalStorage', `${uat}points-storage`]);
    await clearStorageItem(['IndexedDB', `${uat}records`]);
    await clearStorageItem(['CacheStorage', 'legacy']);
    await clearStorageItem(['SessionStorage']);
    expect(sessionStorage.getItem(`${prod}points-storage`)).toBeNull();
    await clearAllStorage();
    expect(databases.open).not.toHaveBeenCalled();
    expect(databases.deleteDatabase).not.toHaveBeenCalled();
    expect(caches.open).not.toHaveBeenCalled();
    expect(caches.delete).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${prod}points-storage`)).toBeNull();
    for (const storage of [localStorage, sessionStorage]) {
        expect(storage.getItem('points-storage')).toBe(progress('saved'));
        expect(storage.getItem(`${uat}points-storage`)).toBe(progress('saved'));
    }
    expect(localStorage.getItem('ui-prefs')).toBe('theme');
    expect(sessionStorage.getItem(selection)).toBe('prod');
});
