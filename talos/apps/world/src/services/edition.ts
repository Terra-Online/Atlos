import type { Catalog } from '@endfield/noclip-format/oem';

type Group = [partition: string, scene: string, deltas: number[], digest?: string];

export interface Openings {
    openings?: Record<string, string>;
}

// The document and the client already share the sorted ID deltas. One
// digest per group identifies its ordered pages, including their contents.
export const OPENING_PAGE_SIZE = 8;

export function openingPage(digest: string, offset: number) {
    return `assets/opening-${digest}-${Math.floor(offset / OPENING_PAGE_SIZE)}.json`;
}

export function pointOpening(groups: Group[], point: string) {
    const target = Number(point);
    if (!Number.isSafeInteger(target) || target < 0 || String(target) !== point) return;
    for (const [partition, scene, deltas, digest] of groups) {
        let id = 0;
        for (let i = 0; i < deltas.length; i++) {
            id += deltas[i];
            if (id > target) break;
            if (id === target)
                return { partition, scene, file: digest && openingPage(digest, i) };
        }
    }
}

export interface PackedIndex {
    data: Omit<Catalog, 'pointIndex' | 'pointScenes'>;
    groups: Group[];
}

// The World build has already verified the exact bytes of each immutable
// catalog. Group point IDs once instead of downloading two near-identical
// dictionaries before the first metadata and boot requests can start.
export function packIndex(catalog: Catalog): PackedIndex | undefined {
    const { pointIndex, pointScenes, ...data } = catalog;
    if (!pointScenes || Object.keys(pointScenes).length !== Object.keys(pointIndex).length)
        return;
    const partitions = new Map<string, Map<string, number[]>>();
    for (const [id, partition] of Object.entries(pointIndex)) {
        const n = Number(id);
        const scene = pointScenes[id];
        if (
            !Number.isSafeInteger(n) ||
            n < 0 ||
            String(n) !== id ||
            !Object.hasOwn(pointScenes, id) ||
            !Object.hasOwn(data.packages, scene)
        ) return;
        let scenes = partitions.get(partition);
        if (!scenes) {
            scenes = new Map();
            partitions.set(partition, scenes);
        }
        const ids = scenes.get(scene) ?? [];
        ids.push(n);
        scenes.set(scene, ids);
    }
    const groups: Group[] = [];
    for (const [partition, scenes] of partitions) {
        for (const [scene, ids] of scenes) {
            ids.sort((a, b) => a - b);
            for (let i = ids.length - 1; i > 0; i--) ids[i] -= ids[i - 1];
            groups.push([partition, scene, ids]);
        }
    }
    return { data, groups };
}

export function unpackIndex({ data, groups }: PackedIndex): Catalog {
    const pointIndex: Record<string, string> = {};
    const pointScenes: Record<string, string> = {};
    for (const [partition, scene, ids] of groups) {
        let id = 0;
        for (const delta of ids) {
            id += delta;
            pointIndex[id] = partition;
            pointScenes[id] = scene;
        }
    }
    return { ...data, pointIndex, pointScenes };
}
