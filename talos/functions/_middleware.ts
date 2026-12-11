import { SEO_REGION_CATALOGS } from '../oem-relink/src/region-catalog.generated';
import { attachRegionRewriter, planRegionRequest, shareRewrite, type RegionRewrite } from '../oem-relink/src/region-card';

// Share-card query strings are not documents. The first HTML response already
// carries the region title and image for every user agent. Do not branch on
// the crawler, and do not paint an image in the request path. A request that
// is only ?r={code} redirects to the indexable /r/{code}/ page.
export async function onRequest(context: EventContext<unknown, string, unknown>): Promise<Response> {
    const url = new URL(context.request.url);
    const plan = planRegionRequest(url, SEO_REGION_CATALOGS);
    if (plan.redirect) return Response.redirect(plan.redirect, 301);
    if (plan.notFound) {
        return new Response('Not found\n', {
            status: 404,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        });
    }
    if (!plan.card) return context.next();
    const response = await context.next();
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !type.includes('text/html')) return response;
    return rewriteRegionResponse(response, shareRewrite(url, plan.card));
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
