import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { ensureGameNode } from '3d-data-builder/client/runtime';
import { isCatalog } from '@endfield/noclip-format/oem';

import { createPlanner } from './planner.ts';
import { routeServer } from './server.ts';

function required(key: string) {
    const value = process.env[key];
    if (!value || !isAbsolute(value))
        throw new Error(`Set ${key} to an absolute path`);
    return value;
}

async function start() {
    const text = { type: 'string' } as const;
    const { values: options } = parseArgs({
        options: {
            game: text,
            scene: text,
            visual: text,
            index: text,
            runs: text,
        },
    });
    if (options.game) {
        ensureGameNode();
        const { managed } = await import('./managed.ts');
        const app = await managed({ ...options, game: options.game });
        for (const binding of app.bindings) {
            console.info(
                binding.scene,
                binding.generation,
                '·',
                binding.rules,
                '·',
                Object.keys(binding.picks).length,
                'traversal picks',
            );
            console.info(
                'Physics',
                binding.physics,
                '\nIndex  ',
                binding.index,
            );
        }
        for (const [scene, reason] of app.unavailable)
            console.warn(scene, reason);
        return app;
    }
    if (Object.keys(options).length)
        throw new Error('Managed options require --game BUILD');
    const catalog: unknown = JSON.parse(
        await readFile(required('GANGLIA_CATALOG'), 'utf8'),
    );
    if (!isCatalog(catalog)) throw new Error('Invalid World catalog');
    return {
        catalog,
        ...createPlanner({
            dataRoot: required('GANGLIA_PACK'),
            extractor: required('GANGLIA_EXTRACTOR'),
            travel: required('GANGLIA_TRAVEL'),
            index: required('GANGLIA_INDEX'),
            source: catalog.source,
        }),
    };
}

async function main() {
    const app = await start();
    const server = routeServer(app.catalog, app.solve);
    const stop = () => {
        server.close();
        server.closeAllConnections();
    };
    try {
        server.listen(5177, '127.0.0.1');
        await once(server, 'listening');
        console.info(
            'Ganglia Next · http://127.0.0.1:5177 · World ' +
                app.catalog.release,
        );
        process.once('SIGTERM', stop);
        process.once('SIGINT', stop);
        await once(server, 'close');
    } finally {
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
        await app.close();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
