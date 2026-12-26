import { handleDownloadRequest, type Env as DownloadEnv } from './download';
import { handleForwardRequest } from './forward';
import { isDomainPreviewImage } from './social-preview';

interface Env extends DownloadEnv {
    UGC_READS?: string;
    ASSETS?: { fetch(request: Request): Promise<Response> };
}

const CROWDIN_HOSTNAME = 'translate.oem.re';
const CROWDIN_PROJECT_URL = 'https://crowdin.com/project/oem';

export default {
    async fetch(request: Request, env?: Env): Promise<Response> {
        const url = new URL(request.url);
        if (url.hostname === CROWDIN_HOSTNAME) {
            return Response.redirect(CROWDIN_PROJECT_URL, 302);
        }

        if ((request.method === 'GET' || request.method === 'HEAD') && isDomainPreviewImage(url)) {
            if (!env?.ASSETS) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
            return env.ASSETS.fetch(request);
        }

        const downloadResponse = await handleDownloadRequest(request, env);
        if (downloadResponse) return downloadResponse;
        return handleForwardRequest(request, env?.UGC_READS === '1' ? 'ugc' : 'uploads');
    },
};
