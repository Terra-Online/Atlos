import type { Geometry, Position } from '../../model/region';

const cellSize = 22;

// Bake a single low-relief skin over the navigable terrain for the display
// boards. The detailed mesh keeps all of its original stacked surfaces.
export function buildWorldRelief(source: Geometry, bounds: { min: Position; max: Position }): Geometry {
    const x0 = Math.floor(bounds.min[0] / cellSize) - 2;
    const z0 = Math.floor(bounds.min[2] / cellSize) - 2;
    const width = Math.ceil(bounds.max[0] / cellSize) - x0 + 3;
    const depth = Math.ceil(bounds.max[2] / cellSize) - z0 + 3;
    const heights = new Float32Array(width * depth).fill(NaN);
    const cell = (x: number, z: number) => (z - z0) * width + x - x0;
    const mark = (x: number, z: number, y: number) => {
        const index = cell(x, z);
        if (!Number.isFinite(heights[index]) || heights[index] < y) heights[index] = y;
    };
    const { positions, indices } = source;
    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
        const ax = positions[a] / cellSize, az = positions[a + 2] / cellSize;
        const bx = positions[b] / cellSize, bz = positions[b + 2] / cellSize;
        const cx = positions[c] / cellSize, cz = positions[c + 2] / cellSize;
        const area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
        if (Math.abs(area) < 1e-7) continue;
        const ay = positions[a + 1], by = positions[b + 1], cy = positions[c + 1];
        mark(Math.floor((ax + bx + cx) / 3), Math.floor((az + bz + cz) / 3), (ay + by + cy) / 3);
        for (let z = Math.floor(Math.min(az, bz, cz)); z <= Math.floor(Math.max(az, bz, cz)); z += 1) {
            for (let x = Math.floor(Math.min(ax, bx, cx)); x <= Math.floor(Math.max(ax, bx, cx)); x += 1) {
                const px = x + .5 - ax, pz = z + .5 - az;
                const u = (px * (cz - az) - pz * (cx - ax)) / area;
                const v = ((bx - ax) * pz - (bz - az) * px) / area;
                if (u >= 0 && v >= 0 && u + v <= 1) mark(x, z, ay + u * (by - ay) + v * (cy - ay));
            }
        }
    }

    // Smooth elevation across adjacent cells and close small gaps. Keep broad
    // voids between geographic features open.
    const smooth = heights.slice();
    for (let z = 1; z < depth - 1; z += 1) {
        for (let x = 1; x < width - 1; x += 1) {
            const i = z * width + x;
            const nearby = [i - width - 1, i - width, i - width + 1, i - 1, i + 1,
                i + width - 1, i + width, i + width + 1].map((j) => heights[j]).filter(Number.isFinite);
            const base = heights[i];
            if (nearby.length < (Number.isFinite(base) ? 1 : 3)) continue;
            const average = nearby.reduce((sum, y) => sum + y, 0) / nearby.length;
            smooth[i] = Number.isFinite(base) ? base * .48 + average * .52 : average;
        }
    }
    const vertices: number[] = [];
    const faces: number[] = [];
    const corners = new Map<number, number>();
    const corner = (x: number, z: number) => {
        const key = z * (width + 1) + x;
        const cached = corners.get(key);
        if (cached !== undefined) return cached;
        const touching = [z * width + x, z * width + x - 1, (z - 1) * width + x, (z - 1) * width + x - 1]
            .map((i) => smooth[i]).filter(Number.isFinite);
        const y = touching.reduce((sum, height) => sum + height, 0) / touching.length;
        const index = vertices.length / 3;
        vertices.push((x + x0) * cellSize, y, (z + z0) * cellSize);
        corners.set(key, index);
        return index;
    };
    const rim = (a: number, b: number) => {
        const offset = vertices.length / 3;
        for (const index of [a, b]) {
            const p = index * 3;
            vertices.push(vertices[p], vertices[p + 1] - 21, vertices[p + 2]);
        }
        faces.push(a, b, offset, b, offset + 1, offset);
    };
    for (let z = 1; z < depth - 1; z += 1) {
        for (let x = 1; x < width - 1; x += 1) {
            const i = z * width + x;
            if (!Number.isFinite(smooth[i])) continue;
            const a = corner(x, z), b = corner(x + 1, z), c = corner(x + 1, z + 1), d = corner(x, z + 1);
            faces.push(a, d, b, b, d, c);
            if (!Number.isFinite(smooth[i - width])) rim(a, b);
            if (!Number.isFinite(smooth[i + 1])) rim(b, c);
            if (!Number.isFinite(smooth[i + width])) rim(c, d);
            if (!Number.isFinite(smooth[i - 1])) rim(d, a);
        }
    }
    return faces.length ? { positions: new Float32Array(vertices), indices: new Uint32Array(faces) } : source;
}
