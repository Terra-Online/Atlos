import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UGCClientError } from '@/services/ugc/error';
import type { IMarkerData } from '@/data/marker';
import useUGCPointImages from '@/pages/uploader/useUGCPointImages';
const state = vi.hoisted(() => ({
    user: { uid: 'a' } as { uid: string } | null,
    request: null as { markerId: string; imageId: string } | null,
    detail: vi.fn(), byId: vi.fn(), clear: vi.fn(),
}));
vi.mock('@/store/auth', () => ({ useAuthStore: (select: (s: unknown) => unknown) => select({ sessionUser: state.user }) }));
vi.mock('@/store/marker', () => ({ useMarkerStore: (select: (s: unknown) => unknown) => select({ imageOpenRequest: state.request, clearImageOpenRequest: state.clear }) }));
vi.mock('@/services/ugc/client', () => ({
    listUGCPointImages: state.detail, getUGCImageById: state.byId,
    resolveUGCUploadTarget: (point: unknown) => point,
}));
const point = { id: 'm', type: 'test' } as IMarkerData;
const photo = (id: string, uid: string | null, secondsAgo: number) => ({
    markerId: point.id, id, status: 'active',
    author: uid ? { publicUid: uid, nickname: 'Same nickname' } : null,
    createdAt: new Date(Date.UTC(2026, 8, 4, 5) - secondsAgo * 1000).toISOString(),
});
beforeEach(() => {
    vi.resetAllMocks(); state.user = { uid: 'a' }; state.request = null;
    state.detail.mockResolvedValue({ images: [], myImages: [{ id: 'pending', markerId: 'm', status: 'pending_audit' }] });
});
describe('detail image demand', () => {
    it('finishes a twelve-image sequence crossing the tenth slot in upload order', async () => {
        const series = Array.from({ length: 12 }, (_, i) => photo('step-' + (12 - i), 'author', 600 + i * 30));
        state.detail.mockResolvedValue({
            images: [photo('latest', 'other', 0), ...series, photo('unrelated', 'older', 980)],
            myImages: [],
        });
        const { result } = renderHook(() => useUGCPointImages(point, true));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.activeImages.map(image => image.id)).toEqual([
            'latest', ...series.map(image => image.id).reverse(),
        ]);
    });

    it('starts a new sequence after a gap, a different author or a missing identity', async () => {
        state.detail.mockResolvedValue({
            images: [
                photo('second', 'one', 0), photo('first', 'one', 900), photo('old', 'one', 1801),
                photo('other', 'two', 1802), photo('earlier', 'one', 1803),
                photo('anonymous', null, 1804), photo('unknown', null, 1805),
            ],
            myImages: [],
        });
        const { result } = renderHook(() => useUGCPointImages(point, true));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.activeImages.map(image => image.id)).toEqual([
            'first', 'second', 'old', 'other', 'earlier', 'anonymous', 'unknown',
        ]);
    });

    it('keeps pending and explicitly linked images accessible within the 24-image cap', async () => {
        state.request = { markerId: 'm', imageId: 'shared' };
        state.byId.mockResolvedValue(photo('shared', 'old', 9999));
        state.detail.mockResolvedValue({
            images: Array.from({ length: 24 }, (_, i) => photo('part-' + i, 'one', i)),
            myImages: [{ ...photo('pending', 'a', 100), status: 'pending_audit' }],
        });
        const { result } = renderHook(() => useUGCPointImages(point, true));
        await waitFor(() => expect(result.current.viewerOpen).toBe(true));
        expect(result.current.activeImages).toHaveLength(24);
        expect(result.current.activeImages[0].id).toBe('pending');
        expect(result.current.active?.id).toBe('shared');
    });

    it('loads pending images only when detail becomes visible, without refetching on profile updates', async () => {
        const { result, rerender } = renderHook(({ enabled }) => useUGCPointImages(point, enabled), { initialProps: { enabled: false } });
        expect(state.detail).not.toHaveBeenCalled();
        rerender({ enabled: true });
        await waitFor(() => expect(result.current.pendingOwn?.id).toBe('pending'));
        expect(state.detail).toHaveBeenCalledTimes(1);
        state.user = { uid: 'a' };
        rerender({ enabled: true });
        expect(state.detail).toHaveBeenCalledTimes(1);
        state.user = null;
        state.detail.mockResolvedValue({ images: [], myImages: [] });
        rerender({ enabled: true });
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.myImages).toEqual([]);
        expect(state.detail).toHaveBeenLastCalledWith('m', undefined);
    });

    it('keeps a completed detail read when the images tab is temporarily hidden', async () => {
        const { result, rerender } = renderHook(({ enabled }) => useUGCPointImages(point, enabled), { initialProps: { enabled: true } });
        await waitFor(() => expect(result.current.pendingOwn?.id).toBe('pending'));
        rerender({ enabled: false });
        rerender({ enabled: true });
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(state.detail).toHaveBeenCalledTimes(1);
    });
    it('discards late results after switching points or accounts', async () => {
        let resolve!: (value: unknown) => void;
        state.detail.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
        const { result, rerender } = renderHook(({ marker }) => useUGCPointImages(marker, true), { initialProps: { marker: point } });
        state.user = { uid: 'b' };
        state.detail.mockResolvedValue({ images: [], myImages: [] });
        rerender({ marker: { ...point, id: 'next' } });
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => { resolve({ images: [], myImages: [{ id: 'secret', markerId: 'm' }] }); await Promise.resolve(); });
        expect(result.current.myImages).toEqual([]);
    });
    it('ignores a deleted shared image even when its old list entry arrives after the 404', async () => {
        state.request = { markerId: 'm', imageId: 'deleted' };
        state.byId.mockRejectedValue(new UGCClientError('Image not found.', 'NOT_FOUND', 404));
        let finish!: (value: unknown) => void;
        state.detail.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
        const { result } = renderHook(() => useUGCPointImages(point, true));
        await waitFor(() => expect(state.clear).toHaveBeenCalled());
        act(() => finish({
            images: [{ markerId: 'm', id: 'deleted' }, { markerId: 'm', id: 'visible' }], myImages: [],
        }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.activeImages.map(image => image.id)).toEqual(['visible']);
        expect(result.current.selectedImageId).toBe('visible');
        expect(result.current.viewerOpen).toBe(false);
    });
    it('keeps a shared image opened during the detail entrance transition', async () => {
        state.request = { markerId: 'm', imageId: 'shared' };
        state.byId.mockResolvedValue({ id: 'shared', markerId: 'm' });
        const { result, rerender } = renderHook(({ enabled }) => useUGCPointImages(point, enabled), { initialProps: { enabled: false } });
        await waitFor(() => expect(result.current.viewerOpen).toBe(true));
        rerender({ enabled: true });
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.viewerOpen).toBe(true);
        expect(result.current.activeImages.some((image) => image.id === 'shared')).toBe(true);
    });
});
