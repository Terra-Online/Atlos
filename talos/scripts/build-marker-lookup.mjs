import { deduplicateMarkersByPositionAndType } from '../src/data/marker/deduplication.js';

/** Lookup indexes retain source shards, including points moved by an override. */
export const buildMarkerLookup = (markers, sourceById, typeMap, visible = deduplicateMarkersByPositionAndType(markers)) => {
    const subregions = [...new Set(sourceById.values())].sort();
    const points = Object.fromEntries([...sourceById].map(([id, source]) => [id, subregions.indexOf(source)]));
    const firstTypes = {};
    const archives = {};
    const moved = Object.create(null);
    const representatives = {};
    for (const marker of markers) {
        const source = sourceById.get(marker.id);
        if (!source) throw new Error(`Missing source shard for marker ${marker.id}`);
        points[marker.id] = subregions.indexOf(source);
        if (marker.subregId !== source) moved[marker.id] = marker.subregId;
        firstTypes[marker.type] ??= marker.id;
        if (typeMap[marker.type]?.category.main === 'files') {
            if (!(marker.type in archives)) archives[marker.type] = marker.id;
            else if (archives[marker.type] !== marker.id) archives[marker.type] = null;
        }
    }
    // World counts have historically used the first point at each exact typed
    // position. All current duplicates belong to one source shard, so its row
    // order remains stable even when whole shards finish in a different order.
    // Fail a data check if that assumption changes instead of silently changing
    // which collected ID contributes to the existing world progress counters.
    const sourceAtPosition = new Map();
    for (const marker of markers) {
        const key = JSON.stringify([marker.type, marker.x, marker.y, marker.z]);
        const source = sourceById.get(marker.id);
        if (sourceAtPosition.has(key) && sourceAtPosition.get(key) !== source)
            throw new Error(`World count position spans source shards: ${marker.id}. Resolve its representative contract before rebuilding the lookup.`);
        sourceAtPosition.set(key, source);
    }
    for (const marker of visible) {
        if (!Object.hasOwn(typeMap, marker.type)) continue;
        (representatives[marker.type] ??= []).push(marker.id);
    }
    return { subregions, points, firstTypes, archives, moved, representatives };
};
