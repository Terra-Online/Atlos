const maxArea = 0.85;
const maxExtent = 2.2;
const maxRelief = 1.25;
const anchorPadding = [0.75, 1.65, 0.75];
// Protect ledges separated by a small gap within the baked player radius
// and authored step-down distance, even if the exporter omitted a portal.
const seamPadding = [0.35, 0.6, 0.35];
const floatingArea = 12;
const floatingExtent = 7;
const floatingRelief = 2.5;
// For larger shards, preserve any plausible takeoff or drop surface. The
// vertical margin exceeds even the exceptional jump heights in this export.
const floatingClearance = 12;
const approachMargin = 20;
const approachPadding = [approachMargin, Infinity, approachMargin];
const landingPadding = [6, 4, 6];

export const vertexKey = (vertex) => vertex.map((value) => Math.round(value * 10000)).join(',');

const emptyBounds = () => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });

function include({ min, max }, x, y, z) {
    min[0] = Math.min(min[0], x);
    min[1] = Math.min(min[1], y);
    min[2] = Math.min(min[2], z);
    max[0] = Math.max(max[0], x);
    max[1] = Math.max(max[1], y);
    max[2] = Math.max(max[2], z);
}

export function boundsOf(positions) {
    const bounds = emptyBounds();
    for (let i = 0; i < positions.length; i += 3) {
        include(bounds, positions[i], positions[i + 1], positions[i + 2]);
    }
    return bounds;
}

function connectedFaces(faces, portals) {
    const parents = Int32Array.from(faces, (_, i) => i);
    const find = (index) => {
        while (parents[index] !== index) {
            parents[index] = parents[parents[index]];
            index = parents[index];
        }
        return index;
    };
    const byVertex = new Map();
    const byId = new Map();
    for (const [index, { id, vertices }] of faces.entries()) {
        if (id !== undefined) byId.set(id, index);
        for (const vertex of vertices) {
            const key = vertexKey(vertex);
            const previous = byVertex.get(key);
            if (previous === undefined) byVertex.set(key, index);
            else parents[find(index)] = find(previous);
        }
    }
    const open = [];
    for (const { from, to } of portals) {
        const a = byId.get(from), b = byId.get(to);
        if (a !== undefined && b !== undefined) parents[find(a)] = find(b);
        else if (a !== undefined || b !== undefined) open.push(a ?? b);
    }
    return { find, open };
}

function overlaps(a, b, padding) {
    return padding.every((distance, axis) =>
        a.min[axis] <= b.max[axis] + distance && b.min[axis] <= a.max[axis] + distance,
    );
}

function keepReachableShards(keep) {
    for (const shard of keep) {
        for (const dependent of shard.dependents ?? []) keep.add(dependent);
    }
}

function keepSupportedPatches(faces, find, shards) {
    const cells = new Map();
    const cell = (position) => Math.floor(position / 8);
    for (const [root, shard] of shards) {
        const margin = shard.floating ? approachMargin : seamPadding[0];
        for (let x = cell(shard.min[0] - margin); x <= cell(shard.max[0] + margin); x += 1) {
            for (let z = cell(shard.min[2] - margin); z <= cell(shard.max[2] + margin); z += 1) {
                const key = x + ',' + z;
                const occupants = cells.get(key);
                if (occupants) occupants.push([root, shard]);
                else cells.set(key, [[root, shard]]);
            }
        }
    }
    const keep = new Set();
    const bounds = emptyBounds();
    for (const [index, { vertices }] of faces.entries()) {
        const faceRoot = find(index);
        const neighbour = shards.get(faceRoot);
        bounds.min.fill(Infinity);
        bounds.max.fill(-Infinity);
        for (const [x, y, z] of vertices) include(bounds, x, y, z);
        for (let x = cell(bounds.min[0]); x <= cell(bounds.max[0]); x += 1) {
            for (let z = cell(bounds.min[2]); z <= cell(bounds.max[2]); z += 1) {
                const occupants = cells.get(x + ',' + z);
                if (!occupants) continue;
                for (const [root, shard] of occupants) {
                    if (root === faceRoot || keep.has(shard)) continue;
                    if (!shard.floating) {
                        if (neighbour?.floating !== false && overlaps(shard, bounds, seamPadding)) keep.add(shard);
                        continue;
                    }
                    if (bounds.max[1] >= shard.min[1] - floatingClearance &&
                        overlaps(shard, bounds, approachPadding)) {
                        // Two isolated floating patches cannot justify keeping each other.
                        // Propagate support once one reaches terrain or an authored anchor.
                        if (neighbour?.floating && neighbour.owner === shard.owner) {
                            (neighbour.dependents ??= new Set()).add(shard);
                        } else {
                            keep.add(shard);
                        }
                    }
                }
            }
        }
    }
    keepReachableShards(keep);
    for (const [root, shard] of shards) if (keep.has(shard)) shards.delete(root);
}

// Use source topology before assigning floor batches. A conservative vertex weld
// and the exported native portals protect continuations at tile and floor seams.
export function terrainShards(faces, ownerOf, portals = []) {
    const { find, open } = connectedFaces(faces, portals);
    const components = new Map();
    for (const [index, { vertices, border }] of faces.entries()) {
        const root = find(index);
        const owner = ownerOf(vertices);
        let part = components.get(root);
        if (!part) {
            part = { owner, keep: false, area: 0, ...emptyBounds() };
            components.set(root, part);
        }
        part.keep ||= !owner || owner !== part.owner || !!border;
        if (part.keep || part.area >= floatingArea) continue;
        for (const [x, y, z] of vertices) include(part, x, y, z);
        const [x, , z] = vertices[0];
        for (let i = 1; i + 1 < vertices.length; i += 1) {
            const b = vertices[i], c = vertices[i + 1];
            part.area += Math.abs((b[0] - x) * (c[2] - z) - (b[2] - z) * (c[0] - x)) / 2;
        }
    }
    for (const index of open) components.get(find(index)).keep = true;

    const shards = new Map();
    for (const [root, part] of components) {
        const [x, y, z] = part.min;
        const extent = Math.hypot(part.max[0] - x, part.max[2] - z);
        const relief = part.max[1] - y;
        if (part.keep) continue;
        if (part.area < maxArea && extent < maxExtent && relief < maxRelief) {
            shards.set(root, { ...part, floating: false });
        } else if (part.area < floatingArea && extent < floatingExtent && relief < floatingRelief) {
            shards.set(root, { ...part, floating: true });
        }
    }
    if (shards.size) keepSupportedPatches(faces, find, shards);
    const byFace = new Map();
    for (const [index, { vertices }] of faces.entries()) {
        const shard = shards.get(find(index));
        if (shard) byFace.set(vertices, shard);
    }
    return byFace;
}

export function unprotectedShards(faces, shards, anchors, supports, movingBounds = []) {
    const candidates = new Set(faces.map((face) => shards.get(face)).filter(Boolean));
    const bounds = anchors.map((position) => ({ min: position, max: position })).concat(supports);
    const keep = new Set();
    for (const shard of candidates) {
        const padding = shard.floating ? landingPadding : anchorPadding;
        if (bounds.some((anchor) => overlaps(shard, anchor, padding)) ||
            (shard.floating && movingBounds.some((support) => overlaps(shard, support, padding)))) keep.add(shard);
    }
    keepReachableShards(keep);
    for (const shard of keep) candidates.delete(shard);
    return candidates;
}
