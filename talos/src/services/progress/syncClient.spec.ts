import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_REVALIDATE_EVENT } from '@/services/auth/sessionEvents';
import {
    fetchCloudProgress,
    fetchProgressStats,
    ProgressSyncError,
    syncCloudProgress,
} from './syncClient';

vi.mock('@/services/http/authRuntime', () => ({ getAuthBase: () => 'https://progress.test' }));

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
});

// Bayes emits both the top-level fields and the nested error envelope.
const apiError = (status: number, code: string, message: string, details?: unknown): Response => json({
    code,
    message,
    details,
    requestId: 'request-1',
    error: { code, message, details, requestId: 'request-1' },
}, status);

const markerProgress = {
    revision: 'rev-marker',
    markerIndexHash: 'a'.repeat(64),
    updatedAt: 10,
    pointIds: ['p1'],
    retainedPointIds: ['legacy'],
};

const captureError = async (run: () => Promise<unknown>): Promise<ProgressSyncError> => {
    try {
        await run();
    } catch (error) {
        if (error instanceof ProgressSyncError) return error;
        throw error;
    }
    throw new Error('Expected the request to fail');
};

beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('progress API client', () => {
    it('decodes conflict errors with the current remote snapshot', async () => {
        const current = { ...markerProgress, revision: 'rev-new', pointIds: ['p2'] };
        const message = 'Incoming patch is based on an older cloud revision.';
        fetchMock.mockResolvedValueOnce(apiError(409, 'PROGRESS_REVISION_CONFLICT', message, { current }));

        const error = await captureError(() => fetchCloudProgress('hash'));
        expect(error.status).toBe(409);
        expect(error.code).toBe('PROGRESS_REVISION_CONFLICT');
        expect(error.message).toBe(message);
        expect(error.details).toEqual({ current });
        expect(error.current).toEqual(current);
    });

    it('reports temporary service disablement and non-JSON failures with usable status codes', async () => {
        fetchMock
            .mockResolvedValueOnce(apiError(
                503,
                'PROGRESS_TEMPORARILY_DISABLED',
                'Progress endpoints are temporarily disabled during stabilization.',
            ))
            .mockResolvedValueOnce(new Response('upstream unavailable', {
                status: 503,
                headers: { 'content-type': 'text/plain' },
            }));

        const disabled = await captureError(() => fetchCloudProgress('hash'));
        expect(disabled.status).toBe(503);
        expect(disabled.code).toBe('PROGRESS_TEMPORARILY_DISABLED');
        expect(disabled.message).toBe('Progress endpoints are temporarily disabled during stabilization.');
        expect(disabled.current).toBeUndefined();

        const unavailable = await captureError(() => fetchCloudProgress('hash'));
        expect(unavailable.status).toBe(503);
        expect(unavailable.code).toBe('HTTP_503');
        expect(unavailable.message).toBe('HTTP 503');
    });

    it('requests session revalidation on unauthorized responses and keeps public stats anonymous', async () => {
        const revalidate = vi.fn();
        window.addEventListener(SESSION_REVALIDATE_EVENT, revalidate);
        fetchMock
            .mockResolvedValueOnce(apiError(401, 'SESSION_REQUIRED', 'Session is required.'))
            .mockResolvedValueOnce(json({
                markerIndexHash: 'a'.repeat(64),
                pointCount: 2,
                totalSyncedUsers: 3,
                sampleSize: 4,
                counts: 'AAAA',
                updatedAt: null,
            }));

        try {
            const unauthorized = await captureError(() => syncCloudProgress({
                baseRevision: '',
                clientMutationId: 'mutation',
                markerIndexHash: 'a'.repeat(64),
                setPointIds: [],
                clearPointIds: [],
                updatedAt: 1,
            }));
            expect(unauthorized.status).toBe(401);
            expect(unauthorized.code).toBe('SESSION_REQUIRED');
            expect(unauthorized.message).toBe('Session is required.');
            expect(revalidate).toHaveBeenCalledOnce();

            await fetchProgressStats('a'.repeat(64));
            const statsCall = fetchMock.mock.calls[1];
            expect(statsCall?.[0]).toBe(`https://progress.test/progress/v1/stats?markerIndexHash=${'a'.repeat(64)}`);
            expect(statsCall?.[1]).toMatchObject({ credentials: 'omit' });
        } finally {
            window.removeEventListener(SESSION_REVALIDATE_EVENT, revalidate);
        }
    });
});
