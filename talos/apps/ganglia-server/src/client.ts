import {
    endpoint,
    type ResponseBody,
    type Result,
    type Target,
} from './protocol.ts';

export type { Result, Target } from './protocol.ts';

export class RouteError extends Error {
    readonly code:
        | 'stale-snapshot'
        | 'connection'
        | 'server'
        | 'invalid-response';

    constructor(
        code: RouteError['code'],
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.code = code;
    }
}

interface Options {
    baseURL?: string;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const fields = [
    'release',
    'scene',
    'level',
    'point',
    'generation',
    'state',
    'buildGuid',
    'contentHash',
] as const;

export function createClient({
    baseURL = '',
    fetch = globalThis.fetch,
}: Options = {}) {
    return {
        async route(target: Target, signal?: AbortSignal): Promise<Result> {
            const query = new URLSearchParams();
            for (const key of fields) query.set(key, target[key]);
            const response = await fetch(
                `${baseURL}${endpoint}?${query.toString()}`,
                { signal },
            ).catch((cause: unknown) => {
                signal?.throwIfAborted();
                throw new RouteError(
                    'connection',
                    'Ganglia server unavailable',
                    { cause },
                );
            });
            if (
                !response.headers
                    .get('content-type')
                    ?.includes('application/json')
            )
                throw new RouteError(
                    response.status >= 500 ? 'connection' : 'invalid-response',
                    `Ganglia server unavailable (HTTP ${response.status})`,
                );
            const result = (await response.json().catch((cause: unknown) => {
                signal?.throwIfAborted();
                throw new RouteError(
                    'invalid-response',
                    'Invalid Ganglia response',
                    { cause },
                );
            })) as ResponseBody;
            if (result.status === 'error')
                throw new RouteError(
                    response.status === 409 ? 'stale-snapshot' : 'server',
                    result.message,
                );
            if (!response.ok)
                throw new RouteError(
                    'server',
                    `Ganglia HTTP ${response.status}`,
                );
            if (result.status === 'unavailable') return result;
            if (
                result.status !== 'solved' ||
                result.replay?.status !== 'valid' ||
                fields.some((key) => result.target?.[key] !== target[key])
            )
                throw new RouteError(
                    'invalid-response',
                    'Ganglia response does not match the requested target',
                );
            return result;
        },
    };
}
