import {
    createClient,
    type Result,
    type Target,
} from '@atlos/ganglia-server/client';
import type { MovingContact } from '../moving-contact';
import { transport } from './transport';
import type { Route, Segment, Vec3 } from '@opendfieldmap/ganglia';
export type SupportBox = {
    min: Vec3;
    max: Vec3;
    device: string;
    family: string;
    role: 'board' | 'leave' | 'use';
};
export type Candidate = {
    version: 1;
    scene: string;
    level: string;
    source: { buildGuid: string; contentHash: string };
    generation?: string;
    state?: 'fully-enabled';
    title: string;
    status: 'candidate';
    partial?: boolean;
    log?: string;
    coverage?: string;
    assumptions?: string[];
    route: Extract<Route, { status: 'complete' }>;
    supportBoxes?: SupportBox[];
    terminal?: MovingContact;
    markers: { label: string; position: Vec3 }[];
};
export interface RouteRequest extends Target {
    x: string;
    y: string;
    z: string;
}
export type RoutePreview = Pick<
    Candidate,
    'scene' | 'level' | 'source' | 'generation'
> & { segments: Segment[] };
export type RouteUpdate = (
    | Candidate
    | { status: 'building-ground' | 'unavailable' | 'error'; log?: string }
) & {
    optimizing?: boolean;
    message?: string;
    optimizationMessage?: string;
    preview?: RoutePreview;
};
const pause = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(
                signal.reason instanceof Error
                    ? signal.reason
                    : new DOMException('Aborted', 'AbortError'),
            );
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', stop);
            resolve();
        }, 1000);
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
    });

const ganglia = createClient({
    fetch: (url, init) => transport.fetch('routing', url, init),
});

function indexedRoute(request: RouteRequest, result: Result): RouteUpdate {
    if (result.status === 'unavailable') return result;
    const { scene, level, generation, state, buildGuid, contentHash, x, y, z } =
        request;
    const { arrival, segments, steps, cost, placements, boosts, supportBoxes } =
        result.replay;
    const points = segments.flatMap((segment, i) =>
        i ? segment.points.slice(1) : segment.points,
    );
    if (!points.length) points.push(arrival.position);
    let length = 0;
    for (let i = 1; i < points.length; i++) {
        const [a, b, c] = points[i - 1];
        length += Math.hypot(
            points[i][0] - a,
            points[i][1] - b,
            points[i][2] - c,
        );
    }
    // The interaction can end a jump before the character reaches the marker.
    const last = segments.at(-1);
    const goalHit =
        steps.at(-1)?.contact === 'air' && last
            ? {
                  segment: segments.length - 1,
                  time: last.times.at(-1)!,
                  position: points.at(-1)!,
              }
            : undefined;
    return {
        version: 1,
        scene,
        level,
        generation,
        state,
        source: { buildGuid, contentHash },
        status: 'candidate',
        title: 'Ganglia Next · Indexed',
        route: {
            status: 'complete',
            start: arrival.id,
            arrivalCost: arrival.cost,
            cost,
            length,
            segments,
            points,
            goalHit,
            placements,
            boosts,
        },
        supportBoxes,
        markers: [
            { label: 'Teleport', position: points[0] },
            { label: 'Target', position: [Number(x), Number(y), Number(z)] },
        ],
    };
}

export const routing = {
    async *nearest(
        request: RouteRequest,
        signal: AbortSignal,
    ): AsyncGenerator<RouteUpdate> {
        if (import.meta.env.DEV && import.meta.env.VITE_WORLD_GANGLIA_URL) {
            // Let a discarded StrictMode mount cancel before starting native work.
            await Promise.resolve();
            signal.throwIfAborted();
            yield indexedRoute(request, await ganglia.route(request, signal));
            return;
        }
        const query = new URLSearchParams({ ...request });
        for (;;) {
            signal.throwIfAborted();
            const response = await transport.fetch(
                'routing',
                `/__routes/nearest?${query}`,
                { signal },
            );
            const result = (await response.json()) as RouteUpdate;
            if (!response.ok)
                throw new Error(
                    result.message ?? `Routing: HTTP ${response.status}`,
                );
            if (
                result.status === 'candidate' &&
                (result.generation !== request.generation ||
                    result.state !== request.state)
            )
                throw new Error(
                    'Route result does not match the requested scene snapshot',
                );
            yield result;
            if (
                result.status !== 'building-ground' &&
                !(result.status === 'candidate' && result.optimizing)
            )
                return;
            await pause(signal);
        }
    },
};
