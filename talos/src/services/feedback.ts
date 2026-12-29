import { getAuthBase, getAuthHeaders, requestJson } from '@/services/http';
import { readUGCError } from '@/services/ugc/error';

type Fields = 'build' | 'browser' | 'locale' | 'device' | 'display' | 'stage' | 'adapter' | 'limits' | 'features';

export interface Submission {
    submissionId: string;
    body: string;
    issue?: Record<Fields, string>;
}

export function submitFeedback(submission: Submission | FormData) {
    const form = submission instanceof FormData;
    const anonymous = !form && !!submission.issue;
    return requestJson<{ threadId?: string; queued?: boolean; ticket: string }>(getAuthBase(), '/feedback/v1', {
        method: 'POST',
        ...(anonymous ? {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            signal: AbortSignal.timeout(20000),
        } : { headers: getAuthHeaders() }),
        body: form ? submission : JSON.stringify(submission),
    }, readUGCError);
}
