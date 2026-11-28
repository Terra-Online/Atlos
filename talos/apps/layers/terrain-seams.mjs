import { vertexKey } from './terrain-shards.mjs';

const projectedArea = (polygon) => {
    const [x, , z] = polygon[0];
    let area = 0;
    for (let i = 1; i + 1 < polygon.length; i++) {
        const [a, , b] = polygon[i], [c, , d] = polygon[i + 1];
        area += Math.abs((a - x) * (d - z) - (c - x) * (b - z)) / 2;
    }
    return area;
};

const cell = (value) => Math.floor(value / 8);
const keyAt = (x, z) => x + ',' + z;
const sourcePortal = 1;
const nativeEndpoint = 2;
const bucket = (map, key, value) => {
    const existing = map.get(key);
    if (existing) existing.push(value);
    else map.set(key, [value]);
};

function nearBounds(point, min, max, horizontal, vertical) {
    const [x, y, z] = point;
    const dx = Math.max(min[0] - x, x - max[0], 0);
    const dz = Math.max(min[2] - z, z - max[2], 0);
    return Math.hypot(dx, dz) <= horizontal && y >= min[1] - vertical && y <= max[1] + vertical;
}

export function separateTerrain(faces, portals, nativeOwner, split, anchors, append) {
    const nodes = [];
    const byVertex = new Map(), byFace = new Map(), edges = [];
    const find = (node) => {
        while (node.parent !== node) {
            node.parent = node.parent.parent;
            node = node.parent;
        }
        return node;
    };
    const link = (a, b, portal) => {
        if (a.level === b.level) {
            find(a).parent = find(b);
        } else {
            edges.push({ a, b, portal });
        }
    };
    for (const face of faces) {
        const native = nativeOwner(face.vertices);
        if (!native) continue;
        const parts = new Map();
        split(face.vertices, (level, polygon) => {
            const area = projectedArea(polygon);
            if (area === 0) return;
            let node = parts.get(level);
            if (!node) {
                node = { level, native, face, polygons: [], area: 0 };
                node.parent = node;
                parts.set(level, node);
                nodes.push(node);
            }
            node.polygons.push(polygon);
            node.area += area;
            for (const vertex of polygon) {
                const key = vertexKey(vertex);
                const existing = byVertex.get(key);
                if (!existing) {
                    byVertex.set(key, [node]);
                    continue;
                }
                for (const other of existing) if (other !== node) link(node, other, false);
                if (!existing.some((other) => other.level === level)) existing.push(node);
            }
        });
        if (parts.size) byFace.set(face.id, [...parts.values()]);
    }
    const closest = (parts, point) => {
        if (parts.length === 1 || !point) return parts[0];
        let best, distance = Infinity;
        for (const node of parts) for (const polygon of node.polygons) for (const p of polygon) {
            const next = (p[0] - point[0]) ** 2 + (p[1] - point[1]) ** 2 + (p[2] - point[2]) ** 2;
            if (next < distance) { best = node; distance = next; }
        }
        return best;
    };
    for (const { from, to, points } of portals) {
        const a = byFace.get(from), b = byFace.get(to);
        if (!a || !b) continue;
        const start = closest(a, points?.[0]), end = closest(b, points?.[1]);
        if (start && end) link(start, end, true);
    }
    byFace.clear();
    byVertex.clear();

    const regions = new Map();
    for (const node of nodes) {
        const root = find(node);
        let component = regions.get(root);
        if (!component) {
            component = { level: node.level, nodes: [], owners: new Set(), area: 0, nativeArea: 0, adjacent: new Map() };
            regions.set(root, component);
        }
        component.nodes.push(node);
        component.area += node.area;
        if (node.area) component.owners.add(node.native);
        if (node.native === node.level) component.nativeArea += node.area;
    }
    for (const { a, b, portal } of edges) {
        const left = regions.get(find(a)), right = regions.get(find(b));
        const evidence = portal ? sourcePortal : 0;
        left.adjacent.set(right, (left.adjacent.get(right) ?? 0) | evidence |
            (portal && b.native === right.level ? nativeEndpoint : 0));
        right.adjacent.set(left, (right.adjacent.get(left) ?? 0) | evidence |
            (portal && a.native === left.level ? nativeEndpoint : 0));
    }

    const anchorCells = new Map(), largest = new Map();
    for (const [level, points] of anchors) {
        const cells = new Map();
        anchorCells.set(level, cells);
        for (const p of points) bucket(cells, keyAt(cell(p[0]), cell(p[2])), p);
    }
    for (const part of regions.values()) {
        if (part.area > (largest.get(part.level)?.area ?? 0)) largest.set(part.level, part);
    }
    const bounds = (polygon) => {
        const min = [...polygon[0]], max = [...min];
        for (const p of polygon) for (let i = 0; i < 3; i++) {
            min[i] = Math.min(min[i], p[i]);
            max[i] = Math.max(max[i], p[i]);
        }
        return [min, max];
    };
    for (const part of regions.values()) {
        if (part === largest.get(part.level)) { part.anchored = true; continue; }
        const cells = anchorCells.get(part.level);
        part.anchored = !!cells && part.nodes.some(({ polygons }) => polygons.some((polygon) => {
            const [min, max] = bounds(polygon);
            for (let x = cell(min[0] - 3); x <= cell(max[0] + 3); x++) {
                for (let z = cell(min[2] - 3); z <= cell(max[2] + 3); z++) {
                    if (cells.get(keyAt(x, z))?.some((p) => nearBounds(p, min, max, 3, 4))) return true;
                }
            }
            return false;
        }));
    }

    const detached = new Map();
    for (const part of regions.values()) {
        if (part.anchored || part.adjacent.size || part.owners.size !== 1 || part.nativeArea) continue;
        const cells = detached.get(part.level) ?? new Map();
        detached.set(part.level, cells);
        for (const { polygons } of part.nodes) for (const polygon of polygons) {
            const [min, max] = bounds(polygon);
            for (let x = cell(min[0] - 4); x <= cell(max[0] + 4); x++) {
                for (let z = cell(min[2] - 4); z <= cell(max[2] + 4); z++) bucket(cells, keyAt(x, z), [part, min, max]);
            }
        }
    }
    // Small disconnected ledges can still be legitimate drop surfaces near a
    // native platform. Require nearby actual geometry, not a region bounding box.
    for (const node of nodes) {
        const cells = detached.get(node.level);
        if (!cells || node.native !== node.level) continue;
        for (const polygon of node.polygons) for (const p of polygon) {
            for (const [part, min, max] of cells.get(keyAt(cell(p[0]), cell(p[2]))) ?? []) {
                if (!part.localSupport && nearBounds(p, min, max, 4, 8)) part.localSupport = true;
            }
        }
    }

    const moved = new Map();
    for (const part of regions.values()) {
        if (part.anchored) continue;
        const [native] = part.owners;
        const foreign = part.owners.size === 1 && part.nativeArea === 0;
        const neighbours = new Set([...part.adjacent.keys()].map(({ level }) => level));
        const [other] = neighbours;
        let destination;
        // Preserve attached/anchored terrain. Restore detached transfers to
        // their source owner, and follow an unambiguous authored portal back to
        // the neighbouring body when it dwarfs the isolated platform.
        if (foreign && ((!neighbours.size && !part.localSupport) || (neighbours.size === 1 && other === native))) {
            destination = native;
        } else if (neighbours.size === 1 && [...part.adjacent].some(([neighbour, evidence]) =>
            (evidence & sourcePortal) && neighbour.nativeArea > part.area * 4)) {
            destination = other;
        } else if (neighbours.size > 1) {
            // A portal into another region's native terrain carries more
            // evidence than contact with a patch transferred by the 2D cut.
            const nativeNeighbours = [...part.adjacent].filter(([, evidence]) => evidence & nativeEndpoint);
            const nativeRegions = new Set(nativeNeighbours.map(([neighbour]) => neighbour.level));
            if (nativeRegions.size === 1 && nativeNeighbours.some(([neighbour]) => neighbour.nativeArea > part.area * 2)) {
                [destination] = nativeRegions;
            }
        }
        if (destination && destination !== part.level) {
            moved.set(part, destination);
        }
    }
    for (const node of nodes) {
        const owner = moved.get(regions.get(find(node))) ?? node.level;
        for (const polygon of node.polygons) append(owner, polygon, node.face);
    }
    return moved.size;
}
