import type { GraphicsAttempt, GraphicsInfo } from '@endfield/noclip-viewer/host';
import type { Submission } from '@/services/feedback';
import { UGCClientError } from '@/services/ugc/error';

export function feedbackFailure(error: unknown) {
    if (error instanceof UGCClientError) {
        if (error.status === 429) return 'rateLimited';
        if (error.status === 409) return 'unconfirmed';
        if (error.code === 'FEEDBACK_REJECTED') return 'rejected';
        return 'unavailable';
    }
    // The server can finish posting after the client stops waiting.
    if (error instanceof DOMException && error.name === 'TimeoutError') return 'unconfirmed';
    return error instanceof TypeError ? 'failed' : 'unavailable';
}

// Keep the diagnostic independent of the localized guidance and sanitize it before submission.
function clean(value: string): string {
    return value
        .replace(/(?:blob:)?(?:https?|file|moz-extension|chrome-extension):\/\/[^\s)]+/gi, '[url]')
        .replace(/(?:[a-z]:[\\/]|\/)(?:users|home)[\\/][^\r\n)]+/gi, '[path]')
        .replace(/\b(?:bearer\s+|(?:token|authorization|cookie|password|api[_-]?key|access[_-]?token|session[_-]?id)\s*[:=]\s*)[^\n]+/gi, '[redacted]');
}

function field(value: string, length: number) {
    return clean(value).replace(/\s+/g, ' ').trim().slice(0, length) || '—';
}

export const MAX_ISSUE_NOTES = 240;

function vertexStorage(limits?: GPUSupportedLimits) {
    return limits && 'maxStorageBuffersInVertexStage' in limits &&
        typeof limits.maxStorageBuffersInVertexStage === 'number' ? limits.maxStorageBuffersInVertexStage : undefined;
}

function reportBody(reason: string, graphics?: GraphicsInfo, attempts: readonly GraphicsAttempt[] = [], notes = '') {
    const layout = attempts.find(({ graphics }) => graphics?.layoutValidation)?.graphics ?? graphics;
    const validation = layout?.layoutValidation;
    const earlyWorkload = attempts.find(({ graphics }) => graphics?.workload)?.graphics?.workload;
    const workload = earlyWorkload ?? graphics?.workload;
    const vertexLimit = vertexStorage(layout?.limits);
    const toMiB = (bytes: number) => Math.round(bytes / (1024 ** 2));
    const sample = workload && [
        workload.scene, workload.level, workload.output.join('×'),
        'resident=' + toMiB(workload.residentBytes) + ' MiB',
        'textures=' + toMiB(workload.textureBytes) + ' MiB',
        'pool=' + toMiB(workload.poolBytes) + ' MiB',
        'budget=' + workload.budgetMiB + ' MiB',
    ].filter(Boolean).join(', ');
    const trace = attempts.map(({ reason, graphics }) => [
        graphics?.backend ?? 'webgpu', graphics?.stage, graphics?.reduced && 'reduced',
        graphics?.failure, field(reason.split(/\r?\n/, 1)[0], 88),
    ].filter(Boolean).join(' / ')).join(' → ');
    const note = clean(notes).trim().slice(0, MAX_ISSUE_NOTES);
    const terminal = graphics?.workload;
    const fence = graphics?.fenceWaitMs !== undefined && 'WebGL2 fence pending at ' + graphics.fenceWaitMs + ' ms';
    // The first workload describes the failed device, not its replacement.
    const reduced = earlyWorkload && terminal && (fence || graphics?.failure === 'queue-timeout') && [
        terminal.output.join('×'),
        'resident=' + toMiB(terminal.residentBytes) + ' MiB',
        'budget=' + terminal.budgetMiB + ' MiB',
        'pool=' + toMiB(terminal.poolBytes) + ' MiB',
    ].filter(Boolean).join(', ');
    const timeout = reduced ? (fence ? fence + ', ' : 'At timeout: ') + reduced : fence;
    const context = [
        trace && 'Earlier attempts: ' + trace.slice(0, 250),
        validation && 'Layout validation: ' + field(validation, 220),
        vertexLimit !== undefined && validation && 'Vertex storage limit: ' + vertexLimit,
        sample && (earlyWorkload ? 'Before recovery: ' : 'At failure: ') + field(sample, 180),
        timeout && field(timeout, 110),
        note && 'User notes: ' + note,
    ].filter(Boolean).join('\n');
    const primary = clean(reason).trim() || 'World startup failed';
    return context ? primary.slice(0, 1198 - context.length) + '\n\n' + context : primary.slice(0, 1200);
}

/** Snapshot only after a deliberate click. Never probe another adapter or read a user profile. */
export function worldIssue(
    reason: string,
    locale: string,
    graphics?: GraphicsInfo,
    scene = false,
    options?: { notes?: string; attempts?: readonly GraphicsAttempt[] },
): Submission {
    const earlierWebGPU = options?.attempts?.find(({ graphics }) => graphics && graphics.backend !== 'webgl2')?.graphics;
    const info = graphics?.adapter ?? earlierWebGPU?.adapter;
    const adapter = [info?.vendor, info?.architecture, info?.device, info?.description,
        info?.isFallbackAdapter ? 'fallback' : null].filter(Boolean).join(' ');
    const limits = graphics?.limits ?? earlierWebGPU?.limits;
    // The WebGL2 backend also has internal budgets for its buffer pools.
    // Only report limits supplied by the browser, never those budgets.
    const activeGL = graphics?.backend === 'webgl2' && graphics.stage !== 'adapter';
    const webglLimits = activeGL && graphics.limits === limits;
    const metrics = limits && {
        ...(!webglLimits && {
            colorBytes: limits.maxColorAttachmentBytesPerSample,
            storage: limits.maxStorageBuffersPerShaderStage,
            vertexStorage: vertexStorage(limits),
            samplers: limits.maxSamplersPerShaderStage,
            storageBytes: limits.maxStorageBufferBindingSize, bufferBytes: limits.maxBufferSize,
        }),
        attachments: limits.maxColorAttachments, textures: limits.maxSampledTexturesPerShaderStage,
        layers: limits.maxTextureArrayLayers,
        texture2D: limits.maxTextureDimension2D,
        ...(webglLimits && { texture3D: limits.maxTextureDimension3D }),
    };
    const memory = 'deviceMemory' in navigator && typeof navigator.deviceMemory === 'number'
        ? `, ~${navigator.deviceMemory} GiB` : '';
    // Identify the actual renderer bundle even when only the error chunk loaded.
    const script = document.querySelector<HTMLLinkElement>('link[data-world-renderer]')?.dataset.worldRenderer;
    const build = script && /^[\w-]+\.js$/.test(script) ? script : 'local';
    const stage = scene ? 'scene' : graphics?.stage ?? 'startup';
    const progress = typeof graphics?.progress === 'number'
        ? `submitted=${graphics.progress}` : graphics?.progress;
    const failure = graphics?.compatibilityOnly ? 'compatibility-only' : graphics?.failure;
    const result = [graphics?.backend, progress, graphics?.reduced && 'reduced', failure];
    const details = [stage, !activeGL && (graphics?.preference ?? 'unknown'), graphics?.fallbackFrom, ...result]
        .filter(Boolean).join(' / ');
    // Keep the submitted frame count and terminal failure together when a retry adds more detail.
    const stageDetail = details.length <= 64 ? details : [stage, ...result].filter(Boolean).join(' / ');
    return {
        submissionId: crypto.randomUUID(),
        body: reportBody(reason, graphics, options?.attempts, options?.notes),
        issue: {
            build: field(build, 96),
            browser: field(navigator.userAgent, 384),
            locale: field(locale, 32),
            device: field(`${navigator.hardwareConcurrency} logical CPUs${memory}`, 128),
            display: field(`${screen.width}×${screen.height} @${devicePixelRatio}x, ${screen.colorDepth} bit, viewport ${innerWidth}×${innerHeight}`, 128),
            stage: field(stageDetail, 64),
            adapter: field(adapter, 256),
            limits: field(Object.entries(metrics ?? {}).filter(([, n]) => Number.isFinite(n))
                .map(([name, n]) => name + '=' + n).join(', '), 320),
            features: field(graphics?.features?.join(', ') ?? '', 384),
        },
    };
}
