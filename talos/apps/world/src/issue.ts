import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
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

/** Snapshot only after a deliberate click. Never probe another adapter or read a user profile. */
export function worldIssue(reason: string, locale: string, graphics?: GraphicsInfo, scene = false): Submission {
    const info = graphics?.adapter;
    const adapter = [info?.vendor, info?.architecture, info?.device, info?.description,
        info?.isFallbackAdapter ? 'fallback' : null].filter(Boolean).join(' ');
    const limits = graphics?.limits;
    // The WebGL2 backend also has internal budgets for its buffer pools.
    // Only report limits supplied by the browser, never those budgets.
    const activeGL = graphics?.backend === 'webgl2' && graphics.stage !== 'adapter';
    const metrics = limits && {
        ...(!activeGL && {
            colorBytes: limits.maxColorAttachmentBytesPerSample,
            storage: limits.maxStorageBuffersPerShaderStage,
            storageBytes: limits.maxStorageBufferBindingSize, bufferBytes: limits.maxBufferSize,
        }),
        attachments: limits.maxColorAttachments, textures: limits.maxSampledTexturesPerShaderStage,
        layers: limits.maxTextureArrayLayers,
        texture2D: limits.maxTextureDimension2D,
        ...(activeGL && { texture3D: limits.maxTextureDimension3D }),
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
        body: clean(reason).trim().slice(0, 1200) || 'World startup failed',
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
