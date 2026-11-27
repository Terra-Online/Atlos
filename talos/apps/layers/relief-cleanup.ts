type Point = readonly [number, number, number];

interface Bounds {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
}

function boundsOf(positions: readonly number[], a: number, b: number, c: number): Bounds {
    return {
        minX: Math.min(positions[a], positions[b], positions[c]),
        minY: Math.min(positions[a + 1], positions[b + 1], positions[c + 1]),
        minZ: Math.min(positions[a + 2], positions[b + 2], positions[c + 2]),
        maxX: Math.max(positions[a], positions[b], positions[c]),
        maxY: Math.max(positions[a + 1], positions[b + 1], positions[c + 1]),
        maxZ: Math.max(positions[a + 2], positions[b + 2], positions[c + 2]),
    };
}

function touchesAnchor({ minX, minY, minZ, maxX, maxY, maxZ }: Bounds, anchors: readonly Point[]) {
    return anchors.some(([x, y, z]) => x >= minX - 0.55 && x <= maxX + 0.55 &&
        z >= minZ - 0.55 && z <= maxZ + 0.55 && y >= minY - 1.4 && y <= maxY + 1.4);
}

/** Hide visual artifacts without moving the authored surfaces or their anchors. */
export function hiddenReliefFaces(positions: readonly number[], indices: readonly number[], anchors: readonly Point[]): Set<number> {
    const hidden = new Set<number>();
    const counts = new Uint32Array(positions.length / 3);
    const projectedArea = new Float64Array(indices.length / 3);
    for (let offset = 0; offset < indices.length; offset += 3) {
        const a = indices[offset] * 3, b = indices[offset + 1] * 3, c = indices[offset + 2] * 3;
        const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
        const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
        const up = Math.abs(uz * vx - ux * vz);
        const area = Math.hypot(uy * vz - uz * vy, up, ux * vy - uy * vx);
        const face = offset / 3;
        projectedArea[face] = up / 2;
        // The exaggerated vertical scale makes near-vertical detail triangles read as fins.
        if (up < area * 0.35 && !touchesAnchor(boundsOf(positions, a, b, c), anchors)) {
            hidden.add(face);
            continue;
        }
        counts[a / 3] += 1;
        counts[b / 3] += 1;
        counts[c / 3] += 1;
    }

    const parents = Int32Array.from(counts, (_, i) => i);
    const root = (vertex: number) => {
        while (parents[vertex] !== vertex) {
            parents[vertex] = parents[parents[vertex]];
            vertex = parents[vertex];
        }
        return vertex;
    };
    for (let offset = 0; offset < indices.length; offset += 3) {
        const face = offset / 3;
        if (hidden.has(face)) continue;
        const a = indices[offset], b = indices[offset + 1], c = indices[offset + 2];
        const tips = Number(counts[a] === 1) + Number(counts[b] === 1) + Number(counts[c] === 1);
        if (tips === 1) {
            const first = a * 3, second = b * 3, third = c * 3;
            const longest = Math.max(
                Math.hypot(positions[first] - positions[second], positions[first + 2] - positions[second + 2]),
                Math.hypot(positions[first] - positions[third], positions[first + 2] - positions[third + 2]),
                Math.hypot(positions[second] - positions[third], positions[second + 2] - positions[third + 2]),
            );
            // Restrict narrow-tip pruning to faces with an exposed vertex and an attached base.
            if (longest >= 0.85 && projectedArea[face] * 2 < Math.min(0.23, longest * 0.20) * longest &&
                !touchesAnchor(boundsOf(positions, first, second, third), anchors)) {
                hidden.add(face);
                continue;
            }
        }
        parents[root(b)] = root(a);
        parents[root(c)] = root(a);
    }

    const components = new Map<number, { area: number; bounds: Bounds }>();
    for (let offset = 0; offset < indices.length; offset += 3) {
        const face = offset / 3;
        if (hidden.has(face)) continue;
        const a = indices[offset], b = indices[offset + 1], c = indices[offset + 2];
        const id = root(a);
        const found = components.get(id);
        const bounds = boundsOf(positions, a * 3, b * 3, c * 3);
        if (!found) {
            components.set(id, { area: projectedArea[face], bounds });
            continue;
        }
        found.area += projectedArea[face];
        found.bounds.minX = Math.min(found.bounds.minX, bounds.minX);
        found.bounds.minY = Math.min(found.bounds.minY, bounds.minY);
        found.bounds.minZ = Math.min(found.bounds.minZ, bounds.minZ);
        found.bounds.maxX = Math.max(found.bounds.maxX, bounds.maxX);
        found.bounds.maxY = Math.max(found.bounds.maxY, bounds.maxY);
        found.bounds.maxZ = Math.max(found.bounds.maxZ, bounds.maxZ);
    }

    const shards = new Set<number>();
    for (const [id, { area, bounds }] of components) {
        const extent = Math.hypot(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ);
        const tiny = area < 0.85 && extent < 2.2;
        const slender = area < 2.2 && extent >= 1.5 && extent < 6 && area / extent < 0.22;
        if ((tiny || slender) && bounds.maxY - bounds.minY < 1.25 && !touchesAnchor(bounds, anchors)) shards.add(id);
    }
    for (let offset = 0; offset < indices.length; offset += 3) {
        if (shards.has(root(indices[offset]))) hidden.add(offset / 3);
    }
    // A separate named layer must remain focusable even if its dataset is very small.
    if (hidden.size * 3 === indices.length) hidden.clear();
    return hidden;
}
