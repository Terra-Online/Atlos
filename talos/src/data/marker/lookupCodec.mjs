const encodeDeltas = (values) => values.map((value, index) => value - (values[index - 1] ?? 0));

const decodeDeltas = (deltas) => {
    let value = 0;
    return deltas.map((delta) => value += delta);
};

const numericId = (id) => {
    const value = Number(id);
    return Number.isSafeInteger(value) && String(value) === id ? value : undefined;
};

const isArrayIndex = (id) => String(Number(id) >>> 0) === id && id !== '4294967295';

const sortedPointIds = (points) => {
    const numeric = [];
    const other = [];
    for (const id of Object.keys(points)) {
        const value = numericId(id);
        if (value === undefined) other.push(id);
        else numeric.push(value);
    }
    return [...numeric.sort((a, b) => a - b).map(String), ...other.sort()];
};

// After the first ID, a negative entry restarts at its absolute value. This
// covers gaps across zero too large to express as one safe-integer delta.
const encodePointDeltas = (ids) => ids.sort((a, b) => a - b).map((id, index) => {
    const delta = id - (ids[index - 1] ?? 0);
    return Number.isSafeInteger(delta) ? delta : -id;
});

const decodePoints = (pointDeltas, otherPoints) => {
    const entries = [];
    pointDeltas.forEach((deltas, subregion) => {
        let id = 0;
        deltas.forEach((delta, index) => {
            id = index > 0 && delta < 0 ? -delta : id + delta;
            entries.push([String(id), subregion]);
        });
    });
    return Object.fromEntries([...entries, ...Object.entries(otherPoints ?? {})]);
};

const mapValues = (record, map) =>
    Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value, key)]));

export function encodeLookup({ subregions, points, firstTypes, archives, moved, representatives }) {
    const pointIds = sortedPointIds(points);
    const ranks = new Map(pointIds.map((id, rank) => [id, rank]));
    const rankOf = (id) => {
        const rank = ranks.get(id);
        if (rank === undefined) throw new Error(`Lookup references unknown point ${id}`);
        return rank;
    };

    const groups = subregions.map(() => []);
    const otherEntries = [];
    for (const [id, subregion] of Object.entries(points)) {
        const value = numericId(id);
        if (value === undefined) otherEntries.push([id, subregion]);
        else groups[subregion].push(value);
    }
    const pointDeltas = groups.map(encodePointDeltas);
    const otherPoints = otherEntries.length ? Object.fromEntries(otherEntries) : undefined;

    // JavaScript already enumerates array-index keys in numeric order. Keep
    // the insertion order of any remaining keys when grouping changed it.
    const ids = Object.keys(points);
    const groupedIds = Object.keys(decodePoints(pointDeltas, otherPoints));
    const pointOrder = ids.some((id, index) => id !== groupedIds[index])
        ? encodeDeltas(ids.filter((id) => !isArrayIndex(id)).map(rankOf))
        : undefined;

    const representativeOrder = [];
    const representativeDeltas = mapValues(representatives, (ids, type) => {
        const typeRanks = ids.map(rankOf);
        const sorted = [...typeRanks].sort((a, b) => a - b);
        if (typeRanks.some((rank, index) => rank !== sorted[index])) {
            const positions = new Map(sorted.map((rank, index) => [rank, index]));
            representativeOrder.push([type, encodeDeltas(typeRanks.map((rank) => positions.get(rank)))]);
        }
        return encodeDeltas(sorted);
    });

    return {
        version: 2,
        subregions,
        pointDeltas,
        ...(otherPoints && { otherPoints }),
        ...(pointOrder && { pointOrder }),
        firstTypes: mapValues(firstTypes, rankOf),
        archives: mapValues(archives, (id) => id === null ? null : rankOf(id)),
        moved,
        representatives: representativeDeltas,
        ...(representativeOrder.length && { representativeOrder: Object.fromEntries(representativeOrder) }),
    };
}

export function decodeLookup(encoded) {
    if (encoded.version !== 2) throw new Error(`Unsupported marker lookup version ${encoded.version}`);

    const groupedPoints = decodePoints(encoded.pointDeltas, encoded.otherPoints);
    const pointIds = sortedPointIds(groupedPoints);
    const idAt = (rank) => pointIds[rank];
    const points = encoded.pointOrder
        ? Object.fromEntries([
            ...Object.entries(groupedPoints).filter(([id]) => isArrayIndex(id)),
            ...decodeDeltas(encoded.pointOrder).map((rank) => [idAt(rank), groupedPoints[idAt(rank)]]),
        ])
        : groupedPoints;
    const orders = encoded.representativeOrder;
    const representatives = mapValues(encoded.representatives, (deltas, type) => {
        const ranks = decodeDeltas(deltas);
        const order = orders && Object.prototype.hasOwnProperty.call(orders, type) ? orders[type] : undefined;
        return order ? decodeDeltas(order).map((index) => idAt(ranks[index])) : ranks.map(idAt);
    });

    return {
        subregions: encoded.subregions,
        points,
        firstTypes: mapValues(encoded.firstTypes, idAt),
        archives: mapValues(encoded.archives, (rank) => rank === null ? null : idAt(rank)),
        moved: encoded.moved,
        representatives,
    };
}
