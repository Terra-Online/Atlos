import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Catalog } from '@endfield/noclip-format/oem';
import {
    collectionQuery,
    gameplayCatalog,
    targetId,
} from '@opendfieldmap/ganglia-next/catalog';
import indexed from '@opendfieldmap/ganglia-next/indexed';
import type { Result, Target } from './protocol.ts';

interface Inputs {
    dataRoot: string;
    extractor: string;
    travel: string;
    index: string;
    source: Catalog['source'];
}

const rules = 'standard';
const budgetMs = 5000;

async function load(
    { dataRoot, extractor, travel, index, source }: Inputs,
    scene: string,
) {
    const interactions = join(
        dataRoot,
        'routing',
        scene + '-interaction-points.json',
    );
    const { catalog } = gameplayCatalog(
        scene,
        source,
        JSON.parse(await readFile(interactions, 'utf8')),
        JSON.parse(await readFile(travel, 'utf8')),
    );
    const solver = await indexed.load({
        map: { dataRoot, extractor, scene, source },
        directory: join(index, scene),
        catalog: { anchors: catalog.anchors, targets: catalog.targets },
        rules,
    });
    return { scene, catalog, solver };
}

type Load = (scene: string) => ReturnType<typeof load>;

export function createPlanner(inputs: Inputs | Load) {
    const open: Load =
        typeof inputs === 'function' ? inputs : (scene) => load(inputs, scene);
    let active: Awaited<ReturnType<typeof load>> | undefined;
    let pending = Promise.resolve();

    async function search(
        target: Target,
        signal: AbortSignal,
    ): Promise<Result> {
        signal.throwIfAborted();
        const { scene, level, point } = target;
        if (active?.scene !== scene) {
            await active?.solver.close();
            active = undefined;
            const before = performance.now();
            try {
                active = await open(scene);
            } catch (error) {
                signal.throwIfAborted();
                console.error(error);
                return {
                    status: 'unavailable',
                    reason: 'missing-data',
                    message:
                        'Check the Ganglia scene pack, travel catalog and index binding',
                };
            }
            console.info(
                `Loaded ${scene} in ${Math.round(performance.now() - before)} ms`,
            );
        }
        signal.throwIfAborted();
        const { catalog, solver } = active;
        const id = targetId(scene, level, point);
        const collectible = catalog.targets.find((entry) => entry.id === id);
        if (!collectible)
            return {
                status: 'unavailable',
                reason: 'unsupported-target',
                message: 'No static collection target',
            };

        const query = collectionQuery(catalog, collectible);
        const started = performance.now();
        const deadline = started + budgetMs;
        const timeout = AbortSignal.timeout(budgetMs);
        let best: Result | undefined;
        try {
            const outcome = await solver.solve({
                query,
                conditions: {},
                budgetMs,
                deadline,
                signal: AbortSignal.any([signal, timeout]),
                publish(plan, replay) {
                    if (performance.now() <= deadline)
                        best = {
                            status: 'solved',
                            solver: 'indexed',
                            target,
                            query,
                            rules,
                            plan,
                            replay,
                        };
                },
                partial() {}, // The viewer needs a complete journey from a teleport.
            });
            signal.throwIfAborted();
            if (!best && outcome.reason?.startsWith('input-'))
                return {
                    status: 'unavailable',
                    reason: 'missing-data',
                    message: outcome.reason,
                };
            if (!best && outcome.reason?.startsWith('execution-error'))
                throw new Error(outcome.reason);
        } catch (error) {
            // A deadline preserves the best delivery made before it expired.
            if (!timeout.aborted || signal.aborted) throw error;
        }
        signal.throwIfAborted();
        console.info(
            `Indexed ${id} in ${Math.round(performance.now() - started)} ms`,
        );
        return (
            best ?? {
                status: 'unavailable',
                reason: 'no-route',
                message: 'No verified route within the search budget',
            }
        );
    }

    return {
        solve(this: void, target: Target, signal: AbortSignal) {
            // The native network mutates its resident districts and cancellation
            // state. A new target must wait for the previous search to unwind.
            const result = pending.then(() => search(target, signal));
            pending = result.then(
                () => {},
                () => {},
            );
            return result;
        },
        async close() {
            await pending;
            await active?.solver.close();
        },
    };
}
