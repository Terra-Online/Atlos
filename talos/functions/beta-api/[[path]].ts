import { publicReadPath } from '../../src/services/http/publicReads.ts';

const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
    'Cross-Origin-Resource-Policy': 'same-origin',
};

const deny = (status: number) => new Response(null, { status, headers });

export async function onRequest({ request }: { request: Request }): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== 'https://beta.opendfieldmap.org') return deny(404);
    if (request.method !== 'GET' || request.body !== null || request.headers.has('upgrade')) return deny(405);
    const path = publicReadPath(url);
    if (!path) return deny(403);

    const image = path.startsWith('/uploads/v1/public-file/');
    // No incoming headers, Access identity, browser credentials or arbitrary destinations cross this boundary.
    let response: Response;
    try {
        response = await fetch(`https://api.opendfieldmap.org${path}`, {
            method: 'GET', cache: 'no-store', redirect: 'manual',
            headers: { Accept: image ? 'image/*' : 'application/json' },
        });
    } catch {
        return deny(502);
    }
    const type = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
    // Bayes marks viewer-specific overlays even for read endpoints. Never relay those bodies.
    if (response.status !== 200 || response.redirected || response.headers.has('x-oem-viewer-overlay') || (image
        ? !/^image\/(?:webp|png|jpeg|avif|heic|heif)$/.test(type)
        : type !== 'application/json')) {
        void response.body?.cancel();
        return deny(response.status === 404 || response.status === 429 ? response.status : 502);
    }
    return new Response(response.body, { headers: { ...headers, 'Content-Type': type } });
}
