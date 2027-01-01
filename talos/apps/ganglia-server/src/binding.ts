import { isDeepStrictEqual } from 'node:util';

import { resolveSceneValues } from '@endfield/noclip-format/conditions';
import type { PackageManifest } from '@endfield/noclip-format/manifest';
import type { Catalog, Point } from '@endfield/noclip-format/oem';
import { openTraversalPicksByIndex } from '@endfield/noclip-format/story';
import { targetId } from '@opendfieldmap/ganglia-next/catalog';
import type { openIndexed } from '@opendfieldmap/ganglia-next/runtime';

import type { Result, Target } from './protocol.ts';

type Scene = Awaited<ReturnType<typeof openIndexed>>;
type Traversal = Pick<Scene['state'], 'area' | 'navigationMask' | 'states'>;

// MapConfig bits are zero based. Collision cell names reserve 0 for the
// common geometry and use MapConfig index + 1 for each additional state.
export function matchTraversal(
    states: PackageManifest['states'],
    expected: Traversal,
) {
    const picks = openTraversalPicksByIndex(states.controls);
    const values = resolveSceneValues(states, picks);
    const active = new Set<number>();
    for (const [i, control] of states.controls.entries()) {
        if (control.kind === 'sceneState') {
            const match = /^sceneState:(\d+)$/.exec(control.id);
            if (!match || ![0, 1].includes(values[i]) || Number(match[1]) > 30)
                throw Error('Invalid collision state ' + control.id);
            if (values[i]) active.add(Number(match[1]));
        }
        if (
            ['door', 'activation', 'bridge'].includes(control.kind) &&
            control.values.some((v) => v.value === 1) &&
            values[i] !== 1
        )
            throw Error('Closed traversal control ' + control.id);
        if (
            [
                'facility',
                'settlement',
                'factoryRegion',
                'doodadGroups',
                'controlNexus',
                'cabin',
                'cabinLevel',
                'poi',
            ].includes(control.kind) &&
            values[i] !== control.values.at(-1)?.value
        )
            throw Error('Incomplete facility ' + control.id);
    }
    const collision = [
        0,
        ...Array.from(active, (i) => i + 1).sort((a, b) => a - b),
    ];
    const mask = [...active].reduce((bits, i) => bits | (1 << i), 0);
    if (expected.area !== 0 || !isDeepStrictEqual(collision, expected.states))
        throw Error('World and Next collision states differ');
    if (mask !== expected.navigationMask)
        throw Error('World and Next navigation selections differ');
    return Object.fromEntries(
        [...picks].map(([i, value]) => [states.controls[i].id, value]),
    );
}

type Placement = Scene['state']['placements'][number];
type Solve = (target: Target, signal: AbortSignal) => Promise<Result>;
type Entry = Pick<
    Point,
    'id' | 'scene' | 'level' | 'subregion' | 'position' | 'source'
>;

export function bindTargets(
    catalog: Pick<Catalog, 'pointIndex' | 'pointScenes'>,
    partitions: ReadonlyMap<string, readonly Entry[]>,
    placements: readonly Placement[],
    solve: Solve,
): Solve {
    const points = new Map<string, Entry>();
    for (const [key, rows] of partitions) {
        for (const point of rows) {
            if (
                points.has(point.id) ||
                key !== point.subregion ||
                catalog.pointIndex[point.id] !== key ||
                (catalog.pointScenes &&
                    catalog.pointScenes[point.id] !== point.scene)
            )
                throw Error('Ambiguous or mismatched World point ' + point.id);
            points.set(point.id, point);
        }
    }
    if (points.size !== Object.keys(catalog.pointIndex).length)
        throw Error('Incomplete World point index');
    const entities = new Map(placements.map((p) => [p.id, p]));
    if (entities.size !== placements.length)
        throw Error('Ambiguous collection targets');
    return async (target, signal) => {
        signal.throwIfAborted();
        const point = points.get(target.point);
        const placed = entities.get(
            targetId(target.scene, target.level, target.point),
        );
        // World renders the placed entity, while the query aims at its authored
        // interaction probe. These coordinates can differ even for a valid point.
        if (
            !point ||
            !placed ||
            point.scene !== target.scene ||
            point.level !== target.level ||
            placed.level !== target.level ||
            point.source?.kind !== 'interactives' ||
            point.source.path !== placed.source ||
            !isDeepStrictEqual(point.position, placed.position)
        )
            return {
                status: 'unavailable',
                reason: 'unsupported-target',
                message:
                    'Expected the original static collectible in this level',
            };
        return solve(target, signal);
    };
}
