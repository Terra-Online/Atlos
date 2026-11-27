// Two-metre display cells retain multiple elevations at the same map coordinate.
const step = 2;
const corners = [[0, 0], [0, 1], [1, 1], [1, 0]] as const;
const directions = [[-1, 0], [0, 1], [1, 0], [0, -1]] as const;
const key = (x: number, z: number) => x + ',' + z;

interface Cell {
    x: number; z: number; y: number;
    slopeX: number; slopeZ: number; samples: number;
    anchored: boolean;
    neighbors: (Cell | undefined)[];
    vertex: number;
}
interface Mesh { positions: number[]; indices: number[] }

function closest(cells: Cell[] | undefined, y: number, tolerance: number) {
    let result: Cell | undefined;
    for (const cell of cells ?? []) {
        const difference = Math.abs(cell.y - y);
        if (difference < tolerance) { result = cell; tolerance = difference; }
    }
    return result;
}

/** Assemble a cartographic surface from height samples within one authored floor batch. */
export function reliefSurface(mesh: Mesh, anchors: readonly (readonly number[])[]): Mesh {
    const grid = new Map<string, Cell[]>();
    const cells: Cell[] = [];
    function add(x: number, z: number, y: number, slopeX: number, slopeZ: number, anchored = false) {
        const address = key(x, z);
        const layers = grid.get(address);
        const existing = closest(layers, y, 0.7);
        if (existing) {
            const n = ++existing.samples;
            existing.y += (y - existing.y) / n;
            existing.slopeX += (slopeX - existing.slopeX) / n;
            existing.slopeZ += (slopeZ - existing.slopeZ) / n;
            existing.anchored ||= anchored;
            return;
        }
        const cell: Cell = { x, z, y, slopeX, slopeZ, samples: 1, anchored, neighbors: [], vertex: 0 };
        if (layers) layers.push(cell);
        else grid.set(address, [cell]);
        cells.push(cell);
    }

    const { positions: p, indices } = mesh;
    const anchorGrid = new Map<string, (readonly number[])[]>();
    for (const point of anchors) {
        const address = key(Math.floor(point[0] / step), Math.floor(point[2] / step));
        const points = anchorGrid.get(address);
        if (points) points.push(point);
        else anchorGrid.set(address, [point]);
    }
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
        const x = p[a], y = p[a + 1], z = p[a + 2];
        const bx = p[b] - x, bz = p[b + 2] - z, cx = p[c] - x, cz = p[c + 2] - z;
        const det = bx * cz - bz * cx;
        if (Math.abs(det) < 1e-8) continue;
        const sx = ((p[b + 1] - y) * cz - (p[c + 1] - y) * bz) / det;
        const sz = (bx * (p[c + 1] - y) - cx * (p[b + 1] - y)) / det;
        if (sx * sx + sz * sz > 4) continue;
        const contains = (dx: number, dz: number) => {
            const u = (dx * cz - dz * cx) / det, v = (bx * dz - bz * dx) / det;
            return u >= -1e-6 && v >= -1e-6 && u + v <= 1.000001;
        };
        const minX = Math.floor(Math.min(x, p[b], p[c]) / step), maxX = Math.floor(Math.max(x, p[b], p[c]) / step);
        const minZ = Math.floor(Math.min(z, p[b + 2], p[c + 2]) / step), maxZ = Math.floor(Math.max(z, p[b + 2], p[c + 2]) / step);
        for (let gx = minX; gx <= maxX; gx++) for (let gz = minZ; gz <= maxZ; gz++) {
            const dx = (gx + 0.5) * step - x, dz = (gz + 0.5) * step - z;
            const protectedPoint = anchorGrid.get(key(gx, gz))?.some(([ax, ay, az]) =>
                contains(ax - x, az - z) && Math.abs(ay - y - sx * (ax - x) - sz * (az - z)) <= 1.4);
            if (protectedPoint || corners.some(([u, v]) => contains(dx + (u - 0.5) * step / 2, dz + (v - 0.5) * step / 2))) {
                add(gx, gz, y + sx * dx + sz * dz, sx, sz, protectedPoint);
            }
        }
    }

    // Close a single-cell crack only where three surrounding cells agree on the height.
    // Use original samples for this pass so filling cannot spread into a courtyard.
    const fills = [];
    for (const cell of cells) for (const [dx, dz] of directions) {
        const x = cell.x + dx, z = cell.z + dz;
        const y = cell.y + step * (cell.slopeX * dx + cell.slopeZ * dz);
        if (closest(grid.get(key(x, z)), y, 1.2)) continue;
        let count = 0, totalY = 0, sx = 0, sz = 0;
        for (const [nx, nz] of directions) {
            const next = closest(grid.get(key(x + nx, z + nz)), y, 1.2);
            if (!next) continue;
            count++;
            totalY += next.y; sx += next.slopeX; sz += next.slopeZ;
        }
        if (count >= 3) fills.push({ x, z, y: totalY / count, sx: sx / count, sz: sz / count });
    }
    for (const fill of fills) add(fill.x, fill.z, fill.y, fill.sx, fill.sz);

    // Connect reciprocal neighbors only; stacked decks get separate corner vertices.
    for (const cell of cells) for (const side of [1, 2]) {
        const [dx, dz] = directions[side];
        const next = closest(grid.get(key(cell.x + dx, cell.z + dz)), cell.y + step * (cell.slopeX * dx + cell.slopeZ * dz), 1.5);
        if (!next || Math.abs(next.y - cell.y) > step * 1.5) continue;
        const back = closest(grid.get(key(cell.x, cell.z)), next.y - step * (next.slopeX * dx + next.slopeZ * dz), 1.5);
        if (back === cell) {
            cell.neighbors[side] = next;
            next.neighbors[(side + 2) % 4] = cell;
        }
    }
    const visited = new Set<Cell>(), kept: Cell[] = [];
    for (const cell of cells) {
        if (visited.has(cell)) continue;
        const group = [cell];
        visited.add(cell);
        for (let i = 0; i < group.length; i++) for (const next of group[i].neighbors) {
            if (next && !visited.has(next)) { visited.add(next); group.push(next); }
        }
        if (group.length >= 4 || group.some(c => c.anchored)) for (const c of group) kept.push(c);
    }
    if (!kept.length) return mesh;
    const parents = Int32Array.from({ length: kept.length * 4 }, (_, i) => i);
    const root = (i: number) => {
        while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; }
        return i;
    };
    kept.forEach((cell, i) => { cell.vertex = i * 4; });
    for (const cell of kept) for (const side of [1, 2]) {
        const next = cell.neighbors[side];
        if (!next) continue;
        parents[root(cell.vertex + side)] = root(next.vertex + (side + 3) % 4);
        parents[root(cell.vertex + (side + 1) % 4)] = root(next.vertex + (side + 2) % 4);
    }
    const positions: number[] = [], triangles: number[] = [], weights: number[] = [];
    const vertices = new Map<number, number>(), boundary = new Map<number, number[]>();
    for (const cell of kept) {
        const quad = corners.map(([u, v], j) => {
            const id = root(cell.vertex + j);
            const y = cell.y + step * ((u - 0.5) * cell.slopeX + (v - 0.5) * cell.slopeZ);
            let index = vertices.get(id);
            if (index === undefined) {
                index = positions.length / 3;
                vertices.set(id, index);
                positions.push((cell.x + u) * step, y, (cell.z + v) * step);
                weights.push(1);
            } else {
                positions[index * 3 + 1] += (y - positions[index * 3 + 1]) / ++weights[index];
            }
            return index;
        });
        triangles.push(quad[0], quad[1], quad[2], quad[0], quad[2], quad[3]);
        for (let side = 0; side < 4; side++) {
            if (cell.neighbors[side]) continue;
            const a = quad[side], b = quad[(side + 1) % 4];
            for (const [i, j] of [[a, b], [b, a]]) {
                const list = boundary.get(i);
                if (list) list.push(j); else boundary.set(i, [j]);
            }
        }
    }
    const original = positions.slice();
    for (const [v, around] of boundary) {
        if (around.length !== 2) continue;
        for (let axis = 0; axis < 3; axis++) positions[v * 3 + axis] =
            original[v * 3 + axis] * 0.50 + (original[around[0] * 3 + axis] + original[around[1] * 3 + axis]) * 0.25;
    }
    return { positions, indices: triangles };
}
