import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { open } from '3d-data-builder/world';
import {
    isCatalog,
    isCompanion,
    type Point,
} from '@endfield/noclip-format/oem';
import { readCore } from '3d-data-builder/packer/commands/oem';
import { openIndexed } from '@opendfieldmap/ganglia-next/runtime';

import { bindTargets, matchTraversal } from './binding.ts';
import { createPlanner } from './planner.ts';
import type { Result, Target } from './protocol.ts';

type Options = {
    game: string;
    scene?: string;
    visual?: string;
    index?: string;
    runs?: string;
};

export async function managed({ game, scene, visual, index, runs }: Options) {
    if (process.env.NODE_ENV === 'production')
        throw new Error(
            'Managed routes are available only in local development',
        );
    const configured = [
        'GANGLIA_CATALOG',
        'GANGLIA_PACK',
        'GANGLIA_EXTRACTOR',
        'GANGLIA_TRAVEL',
        'GANGLIA_INDEX',
    ].filter((name) => process.env[name]);
    if (configured.length)
        throw new Error(
            'Unset explicit paths when using --game: ' + configured.join(', '),
        );

    const preview = await open({
        game,
        scene,
        key: visual,
        target: 'preview',
        deep: true,
    });
    const inputs = new Map<string, Awaited<ReturnType<typeof openIndexed>>>();
    const unavailable = new Map<string, string>();
    function release() {
        for (const input of inputs.values()) input.release();
        preview.release();
    }
    try {
        const directory = dirname(preview.entry);
        const catalog: unknown = JSON.parse(
            await readFile(preview.entry, 'utf8'),
        );
        if (
            !isCatalog(catalog) ||
            preview.target !== 'preview' ||
            catalog.release !== preview.releaseId ||
            !isDeepStrictEqual(catalog.source, preview.client.source)
        )
            throw new Error('World preview does not match the registered game');
        const candidates = preview.scenes.filter(
            (s) => /^map\d+$/.test(s) && (!scene || s === scene),
        );
        if (index && candidates.length !== 1)
            throw new Error('Choose one --scene when using --index');
        const partitions = new Map<string, Point[]>();
        for (const [key, file] of Object.entries(catalog.files)) {
            const page: unknown = JSON.parse(
                await readFile(join(directory, file), 'utf8'),
            );
            if (!isCompanion(page) || page.release !== catalog.release)
                throw new Error('Invalid World partition ' + key);
            partitions.set(key, page.points);
        }

        const bindings = [];
        for (const name of candidates) {
            try {
                const entry = catalog.packages[name];
                if (!entry || entry.path !== 'packages/' + name + '/')
                    throw new Error('Unknown World scene ' + name);
                const core = await readCore(join(directory, entry.path));
                const input = await openIndexed({
                    game: preview.client.identity,
                    scene: name,
                    runs,
                    index,
                });
                try {
                    if (
                        core.subset !== null ||
                        core.scene.id !== name ||
                        entry.generation !== core.generation ||
                        input.rules !== 'standard' ||
                        !isDeepStrictEqual(core.source, input.source) ||
                        !isDeepStrictEqual(input.source, catalog.source)
                    )
                        throw new Error(
                            'Scene generation, rules or client do not match',
                        );
                    const picks = matchTraversal(core.states, input.state);
                    bindings.push({
                        scene: name,
                        source: input.source,
                        release: catalog.release,
                        generation: core.generation,
                        picks,
                        rules: input.rules,
                        binding: input.binding,
                        physics: input.physics,
                        index: input.directory,
                        walls: input.state.wallDigest,
                        navigationMask: input.state.navigationMask,
                        area: input.state.area,
                        collisionStates: input.state.states,
                        layerMask: input.state.layerMask,
                    });
                    inputs.set(name, input);
                } catch (error) {
                    input.release();
                    throw error;
                }
            } catch (error) {
                unavailable.set(
                    name,
                    error instanceof Error ? error.message : String(error),
                );
            }
        }
        if (!inputs.size)
            throw new Error(
                [...unavailable.values()].join('\n') ||
                    'Preview contains no supported outdoor scene',
            );

        const planner = createPlanner(async (name) => {
            const input = inputs.get(name);
            if (!input) throw new Error('Missing scene ' + name);
            return {
                scene: name,
                catalog: input.catalog,
                solver: await input.load(),
            };
        });
        const search = bindTargets(
            catalog,
            partitions,
            [...inputs.values()].flatMap((s) => s.state.placements),
            planner.solve,
        );
        return {
            catalog,
            bindings,
            unavailable,
            async solve(target: Target, signal: AbortSignal): Promise<Result> {
                if (!inputs.has(target.scene))
                    return {
                        status: 'unavailable',
                        reason: 'missing-data',
                        message:
                            unavailable.get(target.scene) ??
                            'This scene was not selected for routing',
                    };
                return search(target, signal);
            },
            async close() {
                try {
                    await planner.close();
                } finally {
                    release();
                }
            },
        };
    } catch (error) {
        release();
        throw error;
    }
}
