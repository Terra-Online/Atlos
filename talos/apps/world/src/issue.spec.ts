import { afterEach, expect, it, vi } from 'vitest';
import { submitFeedback } from '@/services/feedback';
import { feedbackFailure, worldIssue } from './issue';

afterEach(() => vi.unstubAllGlobals());

it.each([
    [502, 'FEEDBACK_REJECTED', 'rejected'],
    [503, 'FEEDBACK_UNAVAILABLE', 'unavailable'],
    [502, 'HTTP_502', 'unavailable'],
    [429, 'RATE_LIMITED', 'rateLimited'],
    [409, 'FEEDBACK_UNCONFIRMED', 'unconfirmed'],
] as const)('classifies %s %s from the feedback API', async (status, code, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code } }, { status })));
    const result = await submitFeedback(worldIssue('startup', 'en-US')).catch(feedbackFailure);
    expect(result).toBe(expected);
});

it('separates a lost connection from a timeout with unknown delivery', () => {
    expect(feedbackFailure(new TypeError('Load failed'))).toBe('failed');
    expect(feedbackFailure(new DOMException('Timed out', 'TimeoutError'))).toBe('unconfirmed');
});

it('reports a missing adapter without requesting a second one or sharing private error context', async () => {
    const requestAdapter = vi.fn();
    vi.stubGlobal('navigator', { userAgent: 'Trial browser', hardwareConcurrency: 8, gpu: { requestAdapter } });
    const fetch = vi.fn().mockResolvedValue(Response.json({ threadId: '1', ticket: 'OEMIS-B001' }));
    vi.stubGlobal('fetch', fetch);
    const report = worldIssue([
        'Adapter failed at https://host.invalid/private?token=secret',
        'C:\\Users\\Test Person\\local\\secret',
        'file:///home/private/error',
        'Authorization: Bearer abc',
        'cookie=123',
    ].join('\n'), 'zh-CN', { stage: 'adapter', preference: 'default' });
    expect(report.body).toContain('Adapter failed');
    expect(JSON.stringify(report)).not.toMatch(/private|secret|Test Person|Bearer|cookie/);
    expect(report.issue).toMatchObject({ stage: 'adapter / default', adapter: '—', browser: 'Trial browser' });
    expect(requestAdapter).not.toHaveBeenCalled();

    await submitFeedback(report);
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/feedback\/v1$/), expect.objectContaining({
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        body: JSON.stringify(report),
    }));
});

it('reports device loss before the first scene submission separately from a later loss', () => {
    const graphics = { stage: 'renderer', preference: 'high-performance' } as const;
    const stage = (progress: 'setup' | number, reduced = false) =>
        worldIssue('device lost', 'en-US', { ...graphics, progress, reduced }).issue?.stage;
    expect(stage('setup')).toContain('/ setup');
    expect(stage(0)).toContain('/ submitted=0');
    expect(stage(320, true)).toContain('/ submitted=320 / reduced');
});

it('keeps the wire format bounded and uses fresh submission IDs for distinct failures', () => {
    const first = worldIssue('x'.repeat(1500), 'en-US', undefined, true);
    const next = worldIssue('x'.repeat(1500), 'en-US', undefined, true);
    expect(first.body).toHaveLength(1200);
    expect(first.issue?.stage).toMatch(/^scene/);
    expect(first.submissionId).not.toBe(next.submissionId);
});
