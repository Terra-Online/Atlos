interface Part {
    positions: readonly number[];
    indices: readonly number[];
}

interface Face {
    x: number;
    y: number;
    z: number;
    abX: number;
    abZ: number;
    acX: number;
    acZ: number;
    inverse: number;
    slopeX: number;
    slopeZ: number;
}

interface Edge {
    start: number;
    end: number;
    offset: number;
    length: number;
}

const gridSize = 4;
const cell = (x: number, z: number) => Math.floor(x / gridSize) + ',' + Math.floor(z / gridSize);
const yAt = (face: Face, x: number, z: number) => face.y + face.slopeX * (x - face.x) + face.slopeZ * (z - face.z);

function faceAt(positions: readonly number[], a: number, b: number, c: number): Face | undefined {
    const x = positions[a], y = positions[a + 1], z = positions[a + 2];
    const abX = positions[b] - x, abZ = positions[b + 2] - z;
    const acX = positions[c] - x, acZ = positions[c + 2] - z;
    const det = abX * acZ - abZ * acX;
    if (Math.abs(det) < 1e-8) return undefined;
    const inverse = 1 / det;
    const abY = positions[b + 1] - y, acY = positions[c + 1] - y;
    return { x, y, z, abX, abZ, acX, acZ, inverse, slopeX: (abY * acZ - acY * abZ) * inverse,
        slopeZ: (abX * acY - acX * abY) * inverse };
}

function hasSurface(grid: Map<string, Face[]>, x: number, y: number, z: number): boolean {
    for (const face of grid.get(cell(x, z)) ?? []) {
        if (Math.abs(yAt(face, x, z) - y) > 0.22) continue;
        const dx = x - face.x, dz = z - face.z;
        const u = (dx * face.acZ - dz * face.acX) * face.inverse;
        const v = (face.abX * dz - face.abZ * dx) * face.inverse;
        if (u >= -1e-5 && v >= -1e-5 && u + v <= 1 + 1e-5) return true;
    }
    return false;
}

function keepContours(edges: Edge[]): number[] {
    const neighbors = new Map<number, number[]>();
    for (const [i, { start, end }] of edges.entries()) {
        for (const vertex of [start, end]) {
            const found = neighbors.get(vertex);
            if (found) found.push(i);
            else neighbors.set(vertex, [i]);
        }
    }
    const seen = new Uint8Array(edges.length);
    const rims: number[] = [];
    for (let i = 0; i < edges.length; i += 1) {
        if (seen[i]) continue;
        const contour = [i];
        seen[i] = 1;
        let length = 0;
        for (let j = 0; j < contour.length; j += 1) {
            const edge = edges[contour[j]];
            length += edge.length;
            for (const vertex of [edge.start, edge.end]) {
                for (const next of neighbors.get(vertex) ?? []) {
                    if (seen[next]) continue;
                    seen[next] = 1;
                    contour.push(next);
                }
            }
        }
        if (length >= 6) for (const edge of contour) rims.push(edges[edge].offset);
    }
    return rims;
}

/** Each rim offset identifies the start index of a directed triangle edge. */
export function reliefContours(parts: readonly Part[]): number[][] {
    const grid = new Map<string, Face[]>();
    for (const { positions, indices } of parts) {
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
            const face = faceAt(positions, a, b, c);
            if (!face) continue;
            const minX = Math.floor(Math.min(positions[a], positions[b], positions[c]) / gridSize);
            const maxX = Math.floor(Math.max(positions[a], positions[b], positions[c]) / gridSize);
            const minZ = Math.floor(Math.min(positions[a + 2], positions[b + 2], positions[c + 2]) / gridSize);
            const maxZ = Math.floor(Math.max(positions[a + 2], positions[b + 2], positions[c + 2]) / gridSize);
            for (let x = minX; x <= maxX; x += 1) {
                for (let z = minZ; z <= maxZ; z += 1) {
                    const key = x + ',' + z;
                    const bucket = grid.get(key);
                    if (bucket) bucket.push(face);
                    else grid.set(key, [face]);
                }
            }
        }
    }

    return parts.map(({ positions, indices }) => {
        const count = positions.length / 3;
        const indexedEdges = new Map<number, number>();
        for (let i = 0; i < indices.length; i += 3) {
            for (let side = 0; side < 3; side += 1) {
                const a = indices[i + side], b = indices[i + (side + 1) % 3];
                const key = Math.min(a, b) * count + Math.max(a, b);
                indexedEdges.set(key, indexedEdges.has(key) ? -1 : i + side);
            }
        }
        const exposed: Edge[] = [];
        for (const offset of indexedEdges.values()) {
            if (offset < 0) continue;
            const triangle = offset - offset % 3;
            const start = indices[offset], end = indices[triangle + (offset + 1) % 3];
            const a = start * 3, b = end * 3;
            const dx = positions[b] - positions[a], dz = positions[b + 2] - positions[a + 2];
            const length = Math.hypot(dx, dz);
            if (length < 0.65) continue;
            const face = faceAt(positions, indices[triangle] * 3, indices[triangle + 1] * 3, indices[triangle + 2] * 3);
            if (!face || face.slopeX ** 2 + face.slopeZ ** 2 > 2) continue;
            // Upward-wound faces have the interior on the right in X/Z. Probe
            // across the edge to catch split edges and seams between batches.
            const nx = dz / length, nz = -dx / length;
            let supported = 0, hasNeighbor = false;
            for (const t of [0.2, 0.5, 0.8]) {
                const x = positions[a] + dx * t, z = positions[a + 2] + dz * t;
                const outsideX = x - nx * 0.36, outsideZ = z - nz * 0.36;
                if (hasSurface(grid, outsideX, yAt(face, outsideX, outsideZ), outsideZ)) {
                    hasNeighbor = true;
                    break;
                }
                const insideX = x + nx * 0.70, insideZ = z + nz * 0.70;
                if (hasSurface(grid, insideX, yAt(face, insideX, insideZ), insideZ)) supported += 1;
            }
            if (!hasNeighbor && supported >= 2) exposed.push({ start, end, offset, length });
        }
        return keepContours(exposed);
    });
}
