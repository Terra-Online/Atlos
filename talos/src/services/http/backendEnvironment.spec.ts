// @vitest-environment-options { "url": "https://beta.opendfieldmap.org/" }
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const key = 'atlos:beta:backend';
const api = 'https://beta.opendfieldmap.org/beta-api';
const fetchMock = vi.fn<typeof fetch>();
const hash = '1'.repeat(64);

// Import after changing the environment: API clients capture their backend at module initialization.
beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_ORG_BETA', '1');
    vi.stubEnv('VITE_AUTH_BASE', 'https://api.opendfieldmap.org');
    vi.stubEnv('DEV', false);
    vi.stubGlobal('fetch', fetchMock.mockReset());
    sessionStorage.removeItem(key);
    vi.spyOn(window, 'addEventListener');
});

afterEach(() => {
    for (const [type, handler, options] of vi.mocked(window.addEventListener).mock.calls) {
        if (type === 'pagehide' || type === 'pageshow') window.removeEventListener(type, handler, options);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    sessionStorage.removeItem(key);
});

describe('beta backend selection', () => {
    it('pins unknown values to UAT, blocks stale requests and changes both transport and keys only on reload', async () => {
        sessionStorage.setItem(key, 'https://other.invalid');
        const first = await import('./backendEnvironment');
        const { getAuthBase } = await import('./authRuntime');
        expect(first.backendKey('progress')).toBe('atlos:beta:uat:progress');
        expect(getAuthBase()).toBe('https://oem-backend-uatenv.cirisus.workers.dev');
        const { fetchCloudProgress } = await import('../progress/syncClient');
        expect(first.switchBackend()).toBe(true);
        expect(first.isProductionReadOnly).toBe(false);
        await expect(fetchCloudProgress(hash)).rejects.toThrow(/reload/i);
        expect(fetchMock).not.toHaveBeenCalled();
        vi.resetModules();
        const second = await import('./backendEnvironment');
        expect(second.backendKey('progress')).toBe('atlos:beta:prod:progress');
        expect((await import('./authRuntime')).getAuthBase()).toBe(api);
        expect(second.switchBackend()).toBe(true);
        expect(sessionStorage.getItem(key)).toBe('uat');
    });

    it('never switches non-beta builds even on the beta hostname', async () => {
        vi.stubEnv('VITE_ORG_BETA', '0');
        sessionStorage.setItem(key, 'prod');
        const env = await import('./backendEnvironment');
        expect(env.switchBackend()).toBe(false);
        expect(env.isProductionReadOnly).toBe(false);
        expect(env.backendKey('progress')).toBe('progress');
    });

    it('keeps UAT available if storage is inaccessible', async () => {
        const unavailable = () => { throw new DOMException('Storage disabled', 'SecurityError'); };
        const storagePrototype = Object.getPrototypeOf(window.sessionStorage) as Storage;
        vi.spyOn(storagePrototype, 'getItem').mockImplementation(unavailable);
        vi.spyOn(storagePrototype, 'setItem').mockImplementation(unavailable);
        const env = await import('./backendEnvironment');
        expect(env.isProductionReadOnly).toBe(false);
        expect(env.switchBackend()).toBe(false);
        expect((await import('./authRuntime')).getAuthBase()).toBe('https://oem-backend-uatenv.cirisus.workers.dev');
    });
});

describe('anonymous production compatibility mode', () => {
    beforeEach(() => { sessionStorage.setItem(key, 'prod'); });

    it('reads public UGC without a session bootstrap and confines media and stats to the beta proxy', async () => {
        const { listUGCComments, listPublicUGCImages } = await import('../ugc/client');
        const { fetchProgressStats } = await import('../progress/syncClient');
        fetchMock.mockResolvedValueOnce(Response.json({ items: [{ markerId: '42', content: 'public' }] }))
            .mockResolvedValueOnce(Response.json({ items: [{ markerId: '42', url: 'https://assets.opendfieldmap.org/poi/chest/ABC1234/photo.webp' }] }))
            .mockResolvedValueOnce(Response.json({ sampleSize: 12 }));
        expect(await listUGCComments('42')).toMatchObject([{ content: 'public' }]);
        expect(await listPublicUGCImages('42')).toMatchObject([{ url: '/beta-api/uploads/v1/public-file/poi/chest/ABC1234/photo.webp' }]);
        expect(await fetchProgressStats(hash)).toMatchObject({ sampleSize: 12 });
        expect(fetchMock.mock.calls.map(([url]) => typeof url === 'string' ? url : url instanceof URL ? url.href : url.url)).toEqual([
            `${api}/uploads/v1/comments?markerIds=42&limit=20&replyLimit=10&scope=prod&publicOnly=1`,
            `${api}/uploads/v1/images?markerIds=42&limit=6&scope=prod&publicOnly=1`,
            `${api}/progress/v1/stats?markerIndexHash=${hash}`,
        ]);
        for (const [, init] of fetchMock.mock.calls) {
            expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
            expect(init?.headers).toBeUndefined();
        }
    });

    it('blocks private clients, direct origins, writes and realtime before opening any transport', async () => {
        const socket = vi.fn();
        vi.stubGlobal('WebSocket', socket);
        const { fetchSessionUser, logoutUser, startOAuth } = await import('../auth/client');
        const { openEFPositionSocket } = await import('../endfield/backendClient');
        const { fetchCloudProgress, registerProgressManifest } = await import('../progress/syncClient');
        const { backendFetch } = await import('./backendFetch');
        await expect(fetchSessionUser()).rejects.toThrow(/read-only/);
        await expect(startOAuth('github', window.location.href)).rejects.toThrow(/read-only/);
        await expect(logoutUser()).rejects.toThrow(/compatibility/);
        await expect(fetchCloudProgress(hash)).rejects.toThrow(/compatibility/);
        await expect(registerProgressManifest({ markerIndexHash: hash, pointIds: ['42'] })).rejects.toThrow(/compatibility/);
        await expect(backendFetch(`https://api.opendfieldmap.org/progress/v1/stats?markerIndexHash=${hash}`, { credentials: 'omit' })).rejects.toThrow();
        expect(() => openEFPositionSocket()).toThrow(/read-only/);
        expect(socket).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
