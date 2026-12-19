import { isOrgBeta, isProductionReadOnly, requireActiveBackend } from './backendEnvironment';
import { publicReadPath } from './publicReads';

export const uatOrigin = 'https://oem-backend-uatenv.cirisus.workers.dev';

export async function backendFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!isOrgBeta) return fetch(input, init);
    requireActiveBackend();
    const url = new URL(input instanceof Request ? input.url : input);
    if (!isProductionReadOnly) {
        if (url.origin !== uatOrigin) throw new Error('Unexpected UAT API origin.');
        return fetch(input, { ...init, redirect: 'error' });
    }
    if (input instanceof Request || url.origin !== window.location.origin || (init?.method ?? 'GET') !== 'GET'
        || init?.body != null || init?.credentials !== 'omit' || !publicReadPath(url)) {
        throw new Error('This operation is not available in production compatibility mode.');
    }
    // Access authenticates this same-origin request. The Function creates a separate anonymous request.
    return fetch(url, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: init.signal,
    });
}
