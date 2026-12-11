import { SEO_REGION_CATALOGS } from '../oem-relink/src/region-catalog.generated';
import { attachRegionRewriter, resolveShareCard, shareRewrite, type RegionRewrite } from '../oem-relink/src/region-card';

// Share-card query strings are not documents. The first HTML response already
// carries the region title and image for every user agent. Do not branch on
// the crawler, and do not paint an image in the request path.
export async function onRequest(context: EventContext<unknown, string, unknown>): Promise<Response> {
    const url = new URL(context.request.url);
    const card = resolveShareCard(url, SEO_REGION_CATALOGS);
    if (!card) return context.next();
    const response = await context.next();
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !type.includes('text/html')) return response;
    return rewriteRegionResponse(response, shareRewrite(url, card));
}

function rewriteRegionResponse(response: Response, rewrite: RegionRewrite): Response {
    const transformed = attachRegionRewriter(new HTMLRewriter(), rewrite).transform(response);
    const headers = new Headers(transformed.headers);
    headers.set('cache-control', 'no-store');
    headers.set('x-robots-tag', 'noindex, follow');
    headers.delete('content-length');
    return new Response(transformed.body, {
        status: transformed.status,
        statusText: transformed.statusText,
        headers,
    });
}
