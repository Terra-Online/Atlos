import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, checkSession } = vi.hoisted(() => ({
    fetchMock: vi.fn<typeof fetch>(),
    checkSession: vi.fn<() => Promise<import('@/services/auth/types').SessionUser | null>>(),
}));

vi.mock('@/services/http/authRuntime', () => ({
    getAuthBase: () => '/api',
    getAuthHeaders: () => ({ Authorization: 'test-session' }),
}));

vi.mock('@/services/auth/client', () => ({ fetchSessionUser: checkSession }));

it.each([['1', 'ugc'], [undefined, 'uploads']] as const)('switches only JSON queries for VITE_UGC_READS=%s', async (flag, domain) => {
    vi.resetModules();
    vi.stubEnv('VITE_UGC_READS', flag);
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    try {
        const client = await import('./client');
        fetchMock.mockResolvedValueOnce(Response.json({ images: { items: [] }, mine: { items: [] } }));
        await client.listUGCPointImages('m', 'viewer');
        expect(fetchMock.mock.calls[0][0]).toContain(`/api/${domain}/v1/images?`);
        expect(fetchMock.mock.calls[0][1]?.credentials).toBe('include');
        fetchMock.mockResolvedValueOnce(Response.json({ items: [] }));
        await client.listPublicUGCImages('public');
        expect(fetchMock.mock.calls[1][0]).toContain(`/api/${domain}/v1/images?`);
        expect(fetchMock.mock.calls[1][1]?.credentials).toBe('omit');
        fetchMock.mockResolvedValueOnce(Response.json({ items: [] }));
        await client.listUGCComments('m');
        expect(fetchMock.mock.calls[2][0]).toContain(`/api/${domain}/v1/comments?`);
        expect(client.getUGCCommentAttachmentUrl('c', 's', 'a')).toBe('/api/uploads/v1/comments/c/snapshots/s/attachments/a');
        fetchMock.mockResolvedValueOnce(Response.json({ items: [] }));
        await client.transUGCComments(['c'], 'en', { cachedOnly: true });
        expect(fetchMock.mock.calls[3][0]).toBe('/api/uploads/v1/comments/translations');
    } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    }
});

describe('UGC translation request credentials', () => {
    beforeEach(() => {
        fetchMock.mockReset();
        fetchMock.mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ items: [] }),
        } as Response);
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('keeps cache reads anonymous and includes cookies for live translation', async () => {
        const { transUGCComments } = await import('./client');

        await transUGCComments(['comment-1'], 'zh-cn', { cachedOnly: true });
        await transUGCComments(['comment-1'], 'zh-hk', { cachedOnly: false });

        expect(fetchMock.mock.calls[0][1]?.credentials).toBe('omit');
        expect(fetchMock.mock.calls[1][1]?.credentials).toBe('include');
    });
});

describe('UGC anonymous comment reads', () => {
    const publicComment = { id: 'comment', markerId: 'm', content: 'Public', snapshotId: 'public-1', status: 'active' };
    const ownerComment = { ...publicComment, content: 'Owner only', snapshotId: 'owner-1', status: 'pending_audit', viewerVote: 1 };
    const response = (items: unknown[] = [], cacheControl = 'public, max-age=5') =>
        Response.json({ items }, { headers: { 'Cache-Control': cacheControl } });
    const request = (index: number) => {
        const [input, init] = fetchMock.mock.calls[index];
        return { query: new URL(typeof input === 'string' || input instanceof URL ? input : input.url, 'https://test.example').searchParams, init };
    };
    function pending<T>() {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((finish) => { resolve = finish; });
        return { promise, resolve };
    }
    async function confirmAnonymous() {
        const { refreshSessionUser } = await import('@/services/auth/sessionLifecycle');
        checkSession.mockResolvedValueOnce(null);
        await refreshSessionUser();
    }

    beforeEach(() => {
        vi.resetModules();
        fetchMock.mockReset();
        checkSession.mockReset();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('keeps cold and validating sessions on the old route, then reads explicitly public without cookies or auth headers', async () => {
        const { setCachedSession } = await import('@/services/cache/backend');
        setCachedSession(null);
        const { refreshSessionUser } = await import('@/services/auth/sessionLifecycle');
        const { isVerifiedAnonymousSession } = await import('@/services/auth/sessionReadiness');
        const { listUGCComments, peekUGCComments } = await import('./client');
        fetchMock.mockResolvedValueOnce(response([ownerComment]));
        expect(isVerifiedAnonymousSession()).toBe(false);
        await listUGCComments('m');
        expect(request(0).query.has('publicOnly')).toBe(false);
        expect(request(0).init).toMatchObject({ credentials: 'include', headers: { Authorization: 'test-session' } });

        const check = pending<null>();
        checkSession.mockReturnValueOnce(check.promise);
        const verifying = refreshSessionUser();
        fetchMock.mockResolvedValueOnce(response());
        await listUGCComments('another');
        expect(request(1).query.has('publicOnly')).toBe(false);
        expect(request(1).init?.credentials).toBe('include');

        check.resolve(null);
        await verifying;
        expect(isVerifiedAnonymousSession()).toBe(true);
        expect(peekUGCComments('m')).toBeNull();
        fetchMock.mockResolvedValueOnce(response([publicComment]));
        await expect(listUGCComments('m')).resolves.toMatchObject([{ snapshotId: 'public-1' }]);
        const { query, init } = request(2);
        expect(query.get('publicOnly')).toBe('1');
        expect(query.get('markerIds')).toBe('m');
        expect(query.get('limit')).toBe('20');
        expect(query.get('replyLimit')).toBe('10');
        expect(query.get('scope')).toBe('test');
        expect(init).toEqual({ credentials: 'omit' });
        expect(peekUGCComments('m')).toMatchObject([{ snapshotId: 'public-1' }]);
    });

    it('rejects old public and old owner responses across successive session versions', async () => {
        const { listUGCComments, peekUGCComments } = await import('./client');
        const { useAuthStore } = await import('@/store/auth');
        await confirmAnonymous();
        const oldPublic = pending<Response>();
        fetchMock.mockReturnValueOnce(oldPublic.promise);
        const readPublic = expect(listUGCComments('m')).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        useAuthStore.getState().setSessionUser({ uid: 'owner', nickname: 'Owner' });
        const oldOwner = pending<Response>();
        fetchMock.mockReturnValueOnce(oldOwner.promise);
        const readOwner = expect(listUGCComments('m')).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        expect(request(1).init?.credentials).toBe('include');

        await confirmAnonymous();
        fetchMock.mockResolvedValueOnce(response([{ ...publicComment, snapshotId: 'public-current' }]));
        await listUGCComments('m');
        oldPublic.resolve(response([publicComment]));
        oldOwner.resolve(response([ownerComment]));
        await Promise.all([readPublic, readOwner]);
        expect(peekUGCComments('m')).toMatchObject([{ snapshotId: 'public-current' }]);
    });

    it('does not send a deferred anonymous batch after a new login starts', async () => {
        const { listUGCComments } = await import('./client');
        const { useAuthStore } = await import('@/store/auth');
        await confirmAnonymous();
        const queued = expect(listUGCComments('m')).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
        useAuthStore.getState().setSessionUser({ uid: 'owner', nickname: 'Owner' });
        fetchMock.mockResolvedValueOnce(response([ownerComment], 'private, no-store'));
        await expect(listUGCComments('m')).resolves.toMatchObject([{ snapshotId: 'owner-1', viewerVote: 1 }]);
        await queued;
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(request(0).query.has('publicOnly')).toBe(false);
    });

    it('uses the old route while revalidating, even for a previously confirmed guest', async () => {
        const { pauseSessionRefresh, refreshSessionUser } = await import('@/services/auth/sessionLifecycle');
        const { isVerifiedAnonymousSession } = await import('@/services/auth/sessionReadiness');
        const { listUGCComments, peekUGCComments } = await import('./client');
        await confirmAnonymous();
        const resume = pauseSessionRefresh();
        expect(isVerifiedAnonymousSession()).toBe(false);
        resume();
        expect(isVerifiedAnonymousSession()).toBe(true);
        fetchMock.mockResolvedValueOnce(response([publicComment]));
        await listUGCComments('m');
        const check = pending<null>();
        checkSession.mockReturnValueOnce(check.promise);
        const validating = refreshSessionUser();
        expect(isVerifiedAnonymousSession()).toBe(false);
        expect(peekUGCComments('m')).toBeNull();
        fetchMock.mockResolvedValueOnce(response([ownerComment], 'private, no-store'));
        await listUGCComments('m');
        expect(request(1).query.has('publicOnly')).toBe(false);
        expect(request(1).init?.credentials).toBe('include');
        check.resolve(null);
        await validating;
        expect(peekUGCComments('m')).toBeNull();
    });

    it('deduplicates public reads, caps freshness at the server TTL and invalidates an approved marker', async () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
        const { invalidateUGCCommentCache, listUGCComments, listUGCCommentsByMarkerIds, peekUGCComments } = await import('./client');
        await confirmAnonymous();
        fetchMock.mockResolvedValueOnce(response([publicComment]));
        await Promise.all([listUGCComments('m'), listUGCCommentsByMarkerIds([' m ', 'm'])]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        now.mockReturnValue(5_999);
        expect(peekUGCComments('m')).not.toBeNull();
        now.mockReturnValue(6_000);
        expect(peekUGCComments('m')).toBeNull();

        fetchMock.mockResolvedValueOnce(response([publicComment]));
        await listUGCComments('m');
        invalidateUGCCommentCache('m');
        expect(peekUGCComments('m')).toBeNull();
        fetchMock.mockResolvedValueOnce(response([{ ...publicComment, snapshotId: 'approved' }]));
        await expect(listUGCComments('m')).resolves.toMatchObject([{ snapshotId: 'approved' }]);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it.each([undefined, 'private, max-age=60', 'public', 'public, max-age=60'])(
        'does not cache a partial response, even with Cache-Control %s',
        async (cacheControl) => {
            const { listUGCComments, peekUGCComments } = await import('./client');
            await confirmAnonymous();
            fetchMock.mockResolvedValueOnce(Response.json(
                { items: [publicComment], partial: true, failedMarkerIds: [] },
                cacheControl ? { headers: { 'Cache-Control': cacheControl } } : undefined,
            ));
            await expect(listUGCComments('m')).resolves.toMatchObject([{ snapshotId: 'public-1' }]);
            expect(peekUGCComments('m')).toBeNull();
        },
    );

    it.each([undefined, 'private, max-age=60', 'public', 'public, max-age=0'])(
        'does not cache a complete response without explicit public freshness (%s)',
        async (cacheControl) => {
            const { listUGCComments, peekUGCComments } = await import('./client');
            await confirmAnonymous();
            fetchMock.mockResolvedValueOnce(Response.json(
                { items: [publicComment] },
                cacheControl ? { headers: { 'Cache-Control': cacheControl } } : undefined,
            ));
            await expect(listUGCComments('m')).resolves.toMatchObject([{ snapshotId: 'public-1' }]);
            expect(peekUGCComments('m')).toBeNull();
        },
    );

    it('delivers successful peers from a partial no-store batch and lets failures retry', async () => {
        const { listUGCComments, peekUGCComments } = await import('./client');
        await confirmAnonymous();
        fetchMock.mockResolvedValueOnce(Response.json(
            { items: [publicComment], partial: true, failedMarkerIds: ['retry'] },
            { headers: { 'Cache-Control': 'private, No-Store' } },
        ));
        await Promise.all([
            expect(listUGCComments('m')).resolves.toMatchObject([{ snapshotId: 'public-1' }]),
            expect(listUGCComments('retry')).rejects.toMatchObject({ code: 'partialResponse' }),
        ]);
        expect(peekUGCComments('m')).toBeNull();
        expect(peekUGCComments('retry')).toBeNull();
        fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 'UGC_UNAVAILABLE', message: 'Retry' } }, { status: 503 }));
        await expect(listUGCComments('retry')).rejects.toMatchObject({ code: 'UGC_UNAVAILABLE' });
        expect(peekUGCComments('retry')).toBeNull();
        fetchMock.mockResolvedValueOnce(response());
        await expect(listUGCComments('retry')).resolves.toEqual([]);
        expect(peekUGCComments('retry')).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
});
