import { afterEach, expect, it, vi } from 'vitest';
import { submitFeedback } from '@/services/feedback';
import { worldIssue } from './issue';

afterEach(() => vi.unstubAllGlobals());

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

it('keeps the wire format bounded and uses fresh submission IDs for distinct failures', () => {
    const first = worldIssue('x'.repeat(1500), 'en-US', undefined, true);
    const next = worldIssue('x'.repeat(1500), 'en-US', undefined, true);
    expect(first.body).toHaveLength(1200);
    expect(first.issue?.stage).toMatch(/^scene/);
    expect(first.submissionId).not.toBe(next.submissionId);
});
