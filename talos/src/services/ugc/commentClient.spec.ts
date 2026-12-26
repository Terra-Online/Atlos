import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/services/http/authRuntime', () => ({
    getAuthBase: () => 'https://api.example.test',
    getAuthHeaders: () => ({}),
}));
vi.mock('@/data/marker', () => ({ MARKER_TYPE_DICT: {} }));
vi.mock('@/services/routing/share', () => ({ buildPointShareToken: () => 'poi-hash' }));
vi.mock('@/services/auth/sessionLifecycle', () => ({ refreshSessionUser: vi.fn(() => Promise.resolve(null)) }));

import { editUGCComment, getUGCCommentById, listUGCCommentsByMarkerIds, submitUGCComment } from './client';
import { useAuthStore } from '@/store/auth';
import { SESSION_REVALIDATE_EVENT } from '@/services/auth/sessionEvents';
import { refreshSessionUser } from '@/services/auth/sessionLifecycle';
import type { IMarkerData } from '@/data/marker';

const marker: IMarkerData = { id: 'marker', type: 'crate_ii', subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 };

afterEach(() => vi.unstubAllGlobals());

it.each(['create', 'edit'])('cancels a screenshot %s before dispatch when the user signs out and back in', async (operation) => {
    const original = useAuthStore.getState();
    const xhr = vi.fn();
    vi.stubGlobal('XMLHttpRequest', xhr);
    try {
        original.setSessionUser({ uid: 'a', nickname: 'A' });
        const attachment = {
            attachments: [{ key: 'draft', file: new File(['image'], 'draft.heic', { type: 'image/heic' }), spoiler: false }],
            clientRequestId: crypto.randomUUID(),
        };
        const request = operation === 'create' ? submitUGCComment(marker, 'draft', null, attachment)
            : editUGCComment('comment', 'draft', 'original', attachment);
        original.clearSessionUser();
        original.setSessionUser({ uid: 'a', nickname: 'A' });
        await expect(request).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
        expect(xhr).not.toHaveBeenCalled();
    } finally {
        useAuthStore.setState(original, true);
    }
});

it('binds a screenshot retry to the public UID and request ID across a profile refresh', async () => {
    const original = useAuthStore.getState();
    const forms: FormData[] = [];
    vi.stubGlobal('XMLHttpRequest', class {
        upload = {};
        status = 200;
        responseText = JSON.stringify({ submission: { id: 'saved' } });
        onload?: () => void;
        open() {}
        getResponseHeader() { return 'application/json'; }
        send(form: FormData) { forms.push(form); this.onload?.(); }
    });
    try {
        original.setSessionUser({ uid: 'a', nickname: 'A' });
        const attachment = {
            attachments: [{ key: 'draft', file: new File(['data'], 'image.heic', { type: 'image/heic' }), spoiler: true }],
            clientRequestId: crypto.randomUUID(),
        };
        const request = submitUGCComment(marker, 'draft', null, attachment);
        original.updateSessionUser({ uid: 'a', nickname: 'Updated' });
        await expect(request).resolves.toMatchObject({ id: 'saved' });
        expect(forms[0].get('expectedPublicUid')).toBe('a');
        expect(forms[0].get('attachments')).toBe(JSON.stringify([{ fileIndex: 0, spoiler: true }]));
        expect(forms[0].getAll('file')).toEqual([attachment.attachments[0].file]);
        expect(forms[0].get('clientRequestId')).toBe(attachment.clientRequestId);
    } finally {
        useAuthStore.setState(original, true);
    }
});

it('releases private drafts and refreshes the session when the server detects a different cookie owner', async () => {
    const original = useAuthStore.getState();
    vi.stubGlobal('XMLHttpRequest', class {
        upload = {};
        status = 409;
        responseText = JSON.stringify({ code: 'COMMENT_ACCOUNT_CHANGED' });
        onload?: () => void;
        open() {}
        getResponseHeader() { return 'application/json'; }
        send() { this.onload?.(); }
    });
    try {
        original.setSessionUser({ uid: 'a', nickname: 'A' });
        const before = useAuthStore.getState().sessionOwnerVersion;
        const attachment = {
            attachments: [{ key: 'draft', file: new File(['data'], 'image.heic', { type: 'image/heic' }), spoiler: true }],
            clientRequestId: crypto.randomUUID(),
        };
        await expect(editUGCComment('comment', 'edit', 's', attachment)).rejects.toMatchObject({ code: 'COMMENT_ACCOUNT_CHANGED' });
        expect(useAuthStore.getState().sessionUser).toBeNull();
        expect(useAuthStore.getState().sessionOwnerVersion).toBeGreaterThan(before);
        await vi.waitFor(() => expect(refreshSessionUser).toHaveBeenCalledOnce());
    } finally {
        useAuthStore.setState(original, true);
    }
});

it('requests marker-scoped context and reads canonical public comments', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ item: {
        targetId: 'reply/1',
        path: [{ id: 'reply/1', snapshotId: 'snapshot-reply', markerId: 'marker', status: 'active', parentId: null, depth: 0, content: 'Reply', score: 2, replyCount: 0, replies: [], createdAt: '2026-10-01' }],
        replies: [],
        repliesTruncated: true,
    } }))));
    vi.stubGlobal('fetch', fetch);

    const result = await getUGCCommentById('marker', 'reply/1');

    expect(fetch).toHaveBeenCalledWith(
        `https://api.example.test/${import.meta.env.VITE_UGC_READS === '1' ? 'ugc' : 'uploads'}/v1/comments/reply%2F1?markerId=marker`,
        expect.any(Object),
    );
    expect(result).toMatchObject({
        targetId: 'reply/1',
        path: [{ snapshotId: 'snapshot-reply', replies: [], parentId: null, score: 2 }],
        repliesTruncated: true,
    });
});

it('preserves the unavailable-comment error code', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({
        error: { code: 'COMMENT_NOT_FOUND', message: 'Missing' },
    }), { status: 404 })));

    await expect(getUGCCommentById('marker', 'missing')).rejects.toMatchObject({
        code: 'COMMENT_NOT_FOUND',
    });
});

it('does not negative-cache a failed marker, while caching successful empty results', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ items: [], partial: true, failedMarkerIds: ['partial-failed'] }))
        .mockImplementation(() => Promise.resolve(Response.json({ items: [] })));
    vi.stubGlobal('fetch', fetch);
    await expect(listUGCCommentsByMarkerIds(['partial-ok', 'partial-failed']))
        .rejects.toMatchObject({ code: 'partialResponse' });
    await expect(listUGCCommentsByMarkerIds(['partial-ok'])).resolves.toEqual({ 'partial-ok': [] });
    expect(fetch).toHaveBeenCalledTimes(1);
    await listUGCCommentsByMarkerIds(['partial-failed']);
    expect(fetch).toHaveBeenCalledTimes(2);
});

it('splits 201 missing markers without dropping any marker', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => Promise.resolve(Response.json({ items: [] })));
    vi.stubGlobal('fetch', fetch);
    const ids = Array.from({ length: 201 }, (_, index) => `batch-${index}`);
    const result = await listUGCCommentsByMarkerIds(ids);
    expect(Object.keys(result)).toHaveLength(201);
    expect(fetch).toHaveBeenCalledTimes(3);
    const sent = fetch.mock.calls.flatMap(([input]) => new URL(input instanceof Request ? input.url : input).searchParams.get('markerIds')!.split(','));
    expect(new Set(sent)).toEqual(new Set(ids));
    expect(fetch.mock.calls.every(([input]) => new URL(input instanceof Request ? input.url : input).searchParams.get('markerIds')!.split(',').length <= 100)).toBe(true);
});


it('sends the editor baseline and preserves the committed snapshot identity', async () => {
    const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
            Response.json({
                submission: {
                    id: 'comment',
                    markerId: 'marker',
                    snapshotId: 'B',
                    status: 'pending_openai',
                },
            }),
        );
    vi.stubGlobal('fetch', fetch);
    expect(await editUGCComment('comment', 'New body', 'A')).toMatchObject({
        snapshotId: 'B',
    });
    const body = fetch.mock.calls[0][1]?.body;
    if (typeof body !== 'string') throw new Error('Expected JSON request body');
    expect(JSON.parse(body)).toEqual({
        content: 'New body',
        parentSnapshotId: 'A',
    });
});

it('requests session revalidation without replaying a rejected screenshot upload', async () => {
    const original = useAuthStore.getState();
    const revalidate = vi.fn();
    const sent = vi.fn();
    window.addEventListener(SESSION_REVALIDATE_EVENT, revalidate);
    vi.stubGlobal('XMLHttpRequest', class {
        upload = {};
        status = 401;
        responseText = '{}';
        onload?: () => void;
        open() {}
        getResponseHeader() { return 'application/json'; }
        send() { sent(); this.onload?.(); }
    });
    try {
        original.setSessionUser({ uid: 'a', nickname: 'A' });
        await expect(submitUGCComment(marker, 'draft', null, {
            attachments: [{ key: 'draft', file: new File(['data'], 'image.png', { type: 'image/png' }), spoiler: false }],
            clientRequestId: crypto.randomUUID(),
        })).rejects.toMatchObject({ status: 401 });
        expect(revalidate).toHaveBeenCalledOnce();
        expect(sent).toHaveBeenCalledOnce();
    } finally {
        window.removeEventListener(SESSION_REVALIDATE_EVENT, revalidate);
        useAuthStore.setState(original, true);
    }
});
