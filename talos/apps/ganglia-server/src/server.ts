import { createServer } from 'node:http';
import type { Catalog } from '@endfield/noclip-format/oem';
import {
    endpoint,
    type ResponseBody,
    type Result,
    type Target,
} from './protocol.ts';

type Solve = (target: Target, signal: AbortSignal) => Promise<Result>;

export function routeServer(
    catalog: Pick<
        Catalog,
        'release' | 'source' | 'packages' | 'pointIndex' | 'pointScenes'
    >,
    solve: Solve,
) {
    return createServer((req, res) => {
        function send(status: number, body: ResponseBody) {
            if (res.destroyed) return;
            res.writeHead(status, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify(body));
        }
        const [path, search] = (req.url ?? '/').split('?');
        if (path !== endpoint)
            return send(404, { status: 'error', message: 'Unknown route' });
        if (req.method !== 'GET')
            return send(405, { status: 'error', message: 'Expected GET' });
        const {
            release,
            scene,
            level,
            point,
            generation,
            state,
            buildGuid,
            contentHash,
        } = Object.fromEntries(new URLSearchParams(search));
        if (
            !release ||
            !scene ||
            !level ||
            !point ||
            !generation ||
            !state ||
            !buildGuid ||
            !contentHash
        )
            return send(400, {
                status: 'error',
                message: 'Incomplete route request',
            });
        if (
            release !== catalog.release ||
            !Object.hasOwn(catalog.packages, scene) ||
            catalog.packages[scene].generation !== generation ||
            state !== 'fully-enabled' ||
            buildGuid !== catalog.source.buildGuid ||
            contentHash !== catalog.source.contentHash
        )
            return send(409, {
                status: 'error',
                message: 'Incompatible World scene snapshot',
            });
        if (
            !Object.hasOwn(catalog.pointIndex, point) ||
            (catalog.pointScenes && catalog.pointScenes[point] !== scene) ||
            !/^map\d+$/.test(scene)
        )
            return send(200, {
                status: 'unavailable',
                reason: 'unsupported-target',
                message: 'Unknown collectible',
            });

        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const target = {
            release,
            scene,
            level,
            point,
            generation,
            state,
            buildGuid,
            contentHash,
        } satisfies Target;
        void solve(target, controller.signal).then(
            (result) => send(200, result),
            (error: unknown) => {
                if (controller.signal.aborted) return;
                console.error(error);
                send(500, {
                    status: 'error',
                    message: 'Ganglia search failed',
                });
            },
        );
    });
}
