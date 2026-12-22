import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
import type { Submission } from '@/services/feedback';

// Keep the original exception on screen. Only the outbound copy is sanitized.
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
    const metrics = limits && [
        `colorBytes=${limits.maxColorAttachmentBytesPerSample}`, `attachments=${limits.maxColorAttachments}`,
        `textures=${limits.maxSampledTexturesPerShaderStage}`, `storage=${limits.maxStorageBuffersPerShaderStage}`,
        `storageBytes=${limits.maxStorageBufferBindingSize}`, `bufferBytes=${limits.maxBufferSize}`,
        `layers=${limits.maxTextureArrayLayers}`, `texture2D=${limits.maxTextureDimension2D}`,
    ];
    const memory = 'deviceMemory' in navigator && typeof navigator.deviceMemory === 'number'
        ? `, ~${navigator.deviceMemory} GiB` : '';
    // Identify the actual renderer bundle even when only the error chunk loaded.
    const renderer = document.querySelector<HTMLLinkElement>('link[rel="modulepreload"][href*="/main-"]');
    const script = new URL(renderer?.href ?? import.meta.url).pathname.split('/').pop();
    const build = script && /^main-[\w-]+\.js$/.test(script) ? script : 'local';
    const stage = scene ? 'scene' : graphics?.stage ?? 'startup';
    return {
        submissionId: crypto.randomUUID(),
        body: clean(reason).trim().slice(0, 1200) || 'World startup failed',
        issue: {
            build: field(build, 96),
            browser: field(navigator.userAgent, 384),
            locale: field(locale, 32),
            device: field(`${navigator.hardwareConcurrency} logical CPUs${memory}`, 128),
            display: field(`${screen.width}×${screen.height} @${devicePixelRatio}x, ${screen.colorDepth} bit, viewport ${innerWidth}×${innerHeight}`, 128),
            stage: field(`${stage} / ${graphics?.preference ?? 'unknown'}`, 64),
            adapter: field(adapter, 256),
            limits: field(metrics?.join(', ') ?? '', 320),
            features: field(graphics?.features?.join(', ') ?? '', 384),
        },
    };
}
