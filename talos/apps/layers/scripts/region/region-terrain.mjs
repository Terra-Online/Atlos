import { containsSubregionPixel } from '../../../../src/services/map/subregionGeometry.ts';

const cellAt = (edges, value) => {
    let low = 0, high = edges.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (edges[middle] <= value) low = middle + 1;
        else high = middle;
    }
    return low - 1;
};

function clip(polygon, axis, edge, sign) {
    const clipped = [];
    for (const [i, point] of polygon.entries()) {
        const next = polygon[(i + 1) % polygon.length];
        const a = (point[axis] - edge) * sign;
        const b = (next[axis] - edge) * sign;
        if (a >= 0) clipped.push(point);
        if ((a < 0 && b > 0) || (a > 0 && b < 0)) {
            const t = a / (a - b);
            const crossing = point.map((value, j) => value + t * (next[j] - value));
            crossing[axis] = edge;
            clipped.push(crossing);
        }
    }
    return clipped;
}

const hasArea = (points) => points.length >= 3 && points.slice(1, -1).some((point, i) => {
    const [x, , z] = points[0], [a, , b] = point, [c, , d] = points[i + 2];
    return Math.abs((a - x) * (d - z) - (c - x) * (b - z)) > 1e-8;
});

export function regionTerrain(areas, gridOwners, gridSize, { scaleX, scaleZ, offsetX, offsetZ }, zoom) {
    const scale = 2 ** zoom;
    const xEdges = new Set(), zEdges = new Set();
    for (const key of gridOwners.keys()) {
        const [x, z] = key.split(',').map(Number);
        xEdges.add(x * gridSize); xEdges.add((x + 1) * gridSize);
        zEdges.add(z * gridSize); zEdges.add((z + 1) * gridSize);
    }
    const ordered = areas.toSorted((a, b) => a.area.id.localeCompare(b.area.id));
    for (const { area } of ordered) {
        for (const ring of area.polygon?.length ? area.polygon : [area.bounds]) {
            for (const [i, [x, y]] of ring.entries()) {
                const [nextX, nextY] = ring[(i + 1) % ring.length];
                if (area.polygon?.length && x !== nextX && y !== nextY) {
                    throw new Error(`Layers boundary must follow the map grid: ${area.id}`);
                }
                xEdges.add((x / scale - offsetX) / scaleX);
                zEdges.add((-y / scale - offsetZ) / scaleZ);
            }
        }
    }
    const xs = [...xEdges].sort((a, b) => a - b);
    const zs = [...zEdges].sort((a, b) => a - b);
    const cells = xs.slice(0, -1).map((lo, i) => zs.slice(0, -1).map((bottom, j) => {
        const x = (lo + xs[i + 1]) / 2, z = (bottom + zs[j + 1]) / 2;
        const native = gridOwners.get(Math.floor(x / gridSize) + ',' + Math.floor(z / gridSize));
        const point = { x: (x * scaleX + offsetX) * scale, y: -(z * scaleZ + offsetZ) * scale };
        const authored = ordered.filter(({ area }) => containsSubregionPixel(area, point));
        // Keep native ownership in editor gaps and preferentially in overlaps.
        return authored.find(({ level }) => level === native)?.level ?? authored[0]?.level ?? native;
    }));

    return (vertices, append) => {
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (const [x, , z] of vertices) {
            minX = Math.min(minX, x); minZ = Math.min(minZ, z);
            maxX = Math.max(maxX, x); maxZ = Math.max(maxZ, z);
        }
        const left = cellAt(xs, minX), bottom = cellAt(zs, minZ);
        let right = cellAt(xs, maxX), top = cellAt(zs, maxZ);
        if (xs[right] === maxX) right--;
        if (zs[top] === maxZ) top--;
        const owner = cells[left]?.[bottom];
        let singleOwner = true;
        for (let x = left; singleOwner && x <= right; x++) {
            for (let z = bottom; z <= top; z++) {
                if (cells[x]?.[z] === owner) continue;
                singleOwner = false;
                break;
            }
        }
        if (singleOwner) {
            if (owner) append(owner, vertices);
            return;
        }

        // Clip the same triangle fan used by packFaces so cuts on sloping faces
        // interpolate the original walkable surface and share coordinates at seams.
        for (let i = 1; i + 1 < vertices.length; i++) {
            const triangle = [vertices[0], vertices[i], vertices[i + 1]];
            for (let x = Math.max(0, left); x <= Math.min(right, xs.length - 2); x++) {
                const column = clip(clip(triangle, 0, xs[x], 1), 0, xs[x + 1], -1);
                if (column.length < 3) continue;
                for (let z = Math.max(0, bottom); z <= Math.min(top, zs.length - 2); z++) {
                    const level = cells[x][z];
                    if (!level) continue;
                    const piece = clip(clip(column, 2, zs[z], 1), 2, zs[z + 1], -1);
                    if (hasArea(piece)) append(level, piece);
                }
            }
        }
    };
}
