import { associationPath, associationResponse } from './app-links';
import { handleDownloadRequest, type Env as DownloadEnv } from './download';
import { handleForwardRequest } from './forward';
import { ROOT_SHORT_DOMAIN } from './host';
import { isDomainPreviewImage } from './social-preview';

interface Env extends DownloadEnv {
    ASSETS?: { fetch(request: Request): Promise<Response> };
}

const CROWDIN_HOSTNAME = 'translate.oem.re';
const CROWDIN_PROJECT_URL = 'https://crowdin.com/project/oem';

export default {
    async fetch(request: Request, env?: Env): Promise<Response> {
        const url = new URL(request.url);
        if (url.hostname === ROOT_SHORT_DOMAIN && url.pathname === associationPath
            && (request.method === 'GET' || request.method === 'HEAD') && env?.ASSETS) {
            const asset = new URL(`/app-links/${ROOT_SHORT_DOMAIN}${url.pathname}`, url);
            const result = await env.ASSETS.fetch(new Request(asset, { method: request.method }));
            // A checkout without the signed export retains normal short-link forwarding.
            if (result.status !== 404) return associationResponse(request, result);
        }
        if (url.hostname === CROWDIN_HOSTNAME) {
            return Response.redirect(CROWDIN_PROJECT_URL, 302);
        }

        if ((request.method === 'GET' || request.method === 'HEAD') && isDomainPreviewImage(url)) {
            if (!env?.ASSETS) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
            return env.ASSETS.fetch(request);
        }

        const downloadResponse = await handleDownloadRequest(request, env);
        if (downloadResponse) return downloadResponse;
        return handleForwardRequest(request);
    },
};
