import { afterEach, expect, it, vi } from 'vitest';
import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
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

it('distinguishes an unsignaled WebGL2 fence from the workload before device loss', () => {
    const before: NonNullable<GraphicsInfo['workload']> = {
        output: [1920, 1080], budgetMiB: 1536, residentBytes: 64 * 1024 ** 2, textureBytes: 0, poolBytes: 0,
    };
    const report = worldIssue('GPU work timed out.', 'en-US', {
        stage: 'renderer', preference: 'default', backend: 'webgl2', reduced: true, progress: 192,
        fenceWaitMs: 1297, workload: { ...before, output: [960, 540], budgetMiB: 384, residentBytes: 1024 ** 2 },
    }, false, { attempts: [{ reason: 'Device lost', graphics: {
        stage: 'renderer', preference: 'default', workload: before,
    } }] });
    expect(report.body).toContain('Before recovery: 1920×1080, resident=64 MiB');
    expect(report.body).toContain('WebGL2 fence pending at 1297 ms, 960×540, resident=1 MiB, budget=384 MiB');
    expect(report.issue?.stage).toContain('submitted=192');
});

it('keeps validation and limits from the WebGPU attempt that actually failed layout negotiation', () => {
    const report = worldIssue('WebGL2 context lost.', 'en-US',
        { backend: 'webgl2', stage: 'renderer', preference: 'default', reduced: true }, false, {
            attempts: [
                { reason: 'Out of Memory', graphics: {
                    stage: 'device', preference: 'default',
                    limits: { maxStorageBuffersInVertexStage: 16 } as GPUSupportedLimits,
                } },
                { reason: 'Pipeline failure', graphics: {
                    stage: 'renderer', preference: 'low-power', reduced: true,
                    layoutValidation: 'storageBufferCount(9) > maxStorageBuffers(8)',
                    limits: { maxStorageBuffersInVertexStage: 8 } as GPUSupportedLimits,
                    workload: { scene: 'map01', level: 'map01_lv001', output: [960, 540],
                        residentBytes: 1024 ** 2, textureBytes: 0, poolBytes: 0, budgetMiB: 384 },
                } },
            ],
        });
    expect(report.body).toContain('storageBufferCount(9) > maxStorageBuffers(8)');
    expect(report.body).toContain('Vertex storage limit: 8');
    expect(report.body).toContain('Before recovery: map01, map01_lv001, 960×540');
    expect(report.body.length).toBeLessThanOrEqual(1200);
});

it('reports the reduced WebGPU workload when a replacement queue stalls after memory exhaustion', () => {
    const original: NonNullable<GraphicsInfo['workload']> = {
        output: [1879, 919], budgetMiB: 1536, residentBytes: 917 * 1024 ** 2, textureBytes: 0, poolBytes: 632 * 1024 ** 2,
    };
    const report = worldIssue('GPU work timed out. Rendering has stopped.', 'ja-JP', {
        stage: 'renderer', preference: 'low-power', reduced: true, progress: 3, failure: 'queue-timeout',
        workload: { ...original, output: [1371, 670], budgetMiB: 384, residentBytes: 0, poolBytes: 270 * 1024 ** 2 },
    }, false, { attempts: [{ reason: 'Out of Memory', graphics: {
        stage: 'renderer', preference: 'high-performance', workload: original,
    } }] });
    expect(report.body).toContain('Before recovery: 1879×919, resident=917 MiB');
    expect(report.body).toContain('At timeout: 1371×670, resident=0 MiB, budget=384 MiB, pool=270 MiB');
    expect(report.body).not.toContain('WebGL2 fence');
    expect(report.issue?.stage).toContain('submitted=3 / reduced / queue-timeout');
});

it('reports the pre-recovery graphics evidence and sanitizes user notes within the existing wire format', () => {
    const graphics: GraphicsInfo = {
        stage: 'renderer', preference: 'default', failure: 'pipeline-layout',
        adapter: { vendor: 'apple', architecture: 'apple' } as GPUAdapterInfo,
        limits: { maxStorageBuffersPerShaderStage: 44, maxStorageBuffersInVertexStage: 8 } as GPUSupportedLimits,
        layoutValidation: 'Resource usage limits exceeded: storageBufferCount(9) > maxStorageBuffers(8)',
        workload: { scene: 'map02', level: 'map02_lv004', output: [1206, 2142],
            residentBytes: 64 * 1024 ** 2, textureBytes: 20 * 1024 ** 2, poolBytes: 90 * 1024 ** 2,
            budgetMiB: 1536 },
    };
    const report = worldIssue('WebGL2 context lost. ' + 'x'.repeat(1200), 'en-US',
        { backend: 'webgl2', stage: 'renderer', preference: 'default', reduced: true }, false, {
            attempts: [{ graphics, reason: 'Pipeline layout is not valid or created from different device' }],
            notes: 'iPhone Safari 27.0.1. token=keep-this-private\nOpened the Wuling overview.',
        });
    expect(report.body).toHaveLength(1200);
    expect(report.body).toMatch(/^WebGL2 context lost\./);
    expect(report.body).toContain('storageBufferCount(9) > maxStorageBuffers(8)');
    expect(report.body).toContain('Vertex storage limit: 8');
    expect(report.body).toContain('resident=64 MiB');
    expect(report.body).toContain('iPhone Safari 27.0.1. [redacted]\nOpened the Wuling overview.');
    expect(report.body).not.toContain('keep-this-private');
    expect(report.issue).toMatchObject({ adapter: 'apple apple' });
    expect(report.issue?.limits).toContain('vertexStorage=8');
    expect(worldIssue('Layout failed', 'en-US', graphics).issue?.limits).toContain('vertexStorage=8');
});
