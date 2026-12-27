import {
    attachRegionRewriter, isRegionSharePath, planRegionRequest, shareRewrite,
    type RegionCatalogAsset, type RegionRewrite,
} from '../oem-relink/src/region-card';
import { readRegionRouteCode } from '../src/services/routing/regionRoutes.js';
import { TARGET_ORG_ORIGIN } from '../oem-relink/src/host';
import { associationPath, associationResponse } from '../oem-relink/src/app-links';

// Share-card query strings are not documents. The first HTML response already
// carries the region title and image for every user agent. Do not branch on
// the crawler, and do not paint an image in the request path.
export async function onRequest(context: EventContext<{ ASSETS: Fetcher }, string, unknown>): Promise<Response> {
    const url = new URL(context.request.url);
    // Only packages containing the signed file add this route. The Pages
    // project also serves other domains which must not inherit this association.
    if (url.pathname === associationPath) {
        if (url.origin !== TARGET_ORG_ORIGIN || !['GET', 'HEAD'].includes(context.request.method))
            return new Response(null, { status: 404 });
        return associationResponse(context.request, await context.next());
    }
    if (!isRegionSharePath(url.pathname)
        || !(readRegionRouteCode(url.pathname) || url.searchParams.has('r') || url.searchParams.has('s'))) {
        return context.next();
    }
    // The static catalog belongs to the same artifact as the HTML. An older
    // release without it keeps its original navigation and metadata.
    const catalog = await context.env.ASSETS.fetch(new URL('/region-cards.json', url).toString());
    if (!catalog.ok || !catalog.headers.get('content-type')?.includes('application/json')) return context.next();
    const { channel, catalogs, regionPages } = await catalog.json<RegionCatalogAsset>();
    const { redirect, notFound, card } = planRegionRequest(url, catalogs, regionPages);
    if (redirect) return Response.redirect(redirect, 301);
    if (notFound) return new Response('Not found\n', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
    if (!card) return context.next();
    const response = await context.next();
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || !type.includes('text/html')) return response;
    return rewriteRegionResponse(response, shareRewrite(url, card, channel));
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
