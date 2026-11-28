import { BufferAttribute, BufferGeometry } from 'three';

// Sample the upper relief surface, ignoring vertical walls. Both the source
// footprints and the finished surroundings share the RegionMap3D model plane.
function sampleRelief(parts, x0, z0, step, width, depth) {
    const samples = new Float32Array(width * depth).fill(NaN);
    const put = (x, z, height) => {
        const index = z * width + x;
        if (!Number.isFinite(samples[index]) || height > samples[index]) samples[index] = height;
    };
    for (const { positions, indices } of parts) {
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
            const ax = (positions[a] - x0) / step, az = (positions[a + 2] - z0) / step;
            const bx = (positions[b] - x0) / step, bz = (positions[b + 2] - z0) / step;
            const cx = (positions[c] - x0) / step, cz = (positions[c + 2] - z0) / step;
            const dy1 = positions[b + 1] - positions[a + 1], dy2 = positions[c + 1] - positions[a + 1];
            const dx1 = bx - ax, dz1 = bz - az, dx2 = cx - ax, dz2 = cz - az;
            const determinant = dx1 * dz2 - dz1 * dx2;
            if (Math.abs(determinant) < 1e-7) continue;
            const y = positions[a + 1];
            put(Math.round((ax + bx + cx) / 3), Math.round((az + bz + cz) / 3), y + (dy1 + dy2) / 3);
            for (let z = Math.ceil(Math.min(az, bz, cz)); z <= Math.floor(Math.max(az, bz, cz)); z += 1) {
                for (let x = Math.ceil(Math.min(ax, bx, cx)); x <= Math.floor(Math.max(ax, bx, cx)); x += 1) {
                    const px = x - ax, pz = z - az;
                    const u = (px * dz2 - pz * dx2) / determinant;
                    const v = (dx1 * pz - dz1 * px) / determinant;
                    if (u >= -1e-5 && v >= -1e-5 && u + v <= 1 + 1e-5) put(x, z, y + u * dy1 + v * dy2);
                }
            }
        }
    }
    return samples;
}

function interpolate(samples, width, depth) {
    const occupied = samples.reduce((total, y) => total + Number.isFinite(y), 0);
    if (!occupied) throw new Error('Valley IV relief contains no horizontal terrain');
    let current = samples.slice(), next = new Float32Array(samples.length);
    let unfilled = samples.length - occupied;
    let smoothingPasses = 0;
    // Grow the footprint continuously, then diffuse its seams while keeping
    // the sampled elevations as constraints within the playable areas.
    while (unfilled || smoothingPasses < 10) {
        const growing = unfilled > 0;
        let remaining = 0;
        for (let z = 0; z < depth; z += 1) {
            for (let x = 0; x < width; x += 1) {
                const i = z * width + x;
                if (growing && Number.isFinite(current[i])) {
                    next[i] = current[i];
                    continue;
                }
                let total = 0, weight = 0;
                for (let v = Math.max(0, z - 1); v <= Math.min(depth - 1, z + 1); v += 1) {
                    for (let u = Math.max(0, x - 1); u <= Math.min(width - 1, x + 1); u += 1) {
                        const h = current[v * width + u];
                        if (!Number.isFinite(h)) continue;
                        const w = u === x && v === z ? 3 : u === x || v === z ? 1 : .7;
                        total += h * w;
                        weight += w;
                    }
                }
                next[i] = weight ? total / weight : NaN;
                if (!weight) remaining += 1;
                else if (!growing && Number.isFinite(samples[i])) next[i] = next[i] * .72 + samples[i] * .28;
            }
        }
        [current, next] = [next, current];
        unfilled = remaining;
        if (!growing) smoothingPasses += 1;
    }
    return current;
}

export function buildValleyTerrain(areas) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, minHeight = Infinity;
    const parts = areas.map(({ ground, project }) => {
        const positions = new Float32Array(ground.positions.length);
        for (let i = 0; i < positions.length; i += 3) {
            const [x, y, z] = project(ground.positions[i], ground.positions[i + 1], ground.positions[i + 2]);
            positions[i] = x;
            positions[i + 1] = y;
            positions[i + 2] = z;
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minZ = Math.min(minZ, z);
            maxZ = Math.max(maxZ, z);
            minHeight = Math.min(minHeight, y);
        }
        return { positions, indices: ground.indices };
    });
    if (!Number.isFinite(minX)) throw new Error('Valley IV relief is empty');
    const pad = Math.max(4, Math.min(maxX - minX, maxZ - minZ) * .2);
    const x0 = minX - pad, z0 = minZ - pad;
    const step = (Math.max(maxX - minX, maxZ - minZ) + pad * 2) / 144;
    const width = Math.ceil((maxX - minX + pad * 2) / step) + 1;
    const depth = Math.ceil((maxZ - minZ + pad * 2) / step) + 1;
    const known = sampleRelief(parts, x0, z0, step, width, depth);
    const elevations = interpolate(known, width, depth);
    const positions = new Float32Array(width * depth * 3);
    const indices = new Uint32Array((width - 1) * (depth - 1) * 6);
    const base = minHeight - 3.6;
    let face = 0;
    for (let row = 0; row < depth; row += 1) {
        for (let col = 0; col < width; col += 1) {
            const i = row * width + col;
            const x = x0 + col * step, z = z0 + row * step;
            const outsideX = Math.max(0, minX - x, x - maxX);
            const outsideZ = Math.max(0, minZ - z, z - maxZ);
            const rim = Math.min(1, Math.hypot(outsideX, outsideZ) / pad);
            const falloff = 1 - rim * rim * (3 - 2 * rim);
            // Smoothing across nearby slopes must not bring the surroundings
            // above the sampled surface of a translucent platform.
            const height = Math.min(elevations[i] - 1.8, Number.isFinite(known[i]) ? known[i] - .7 : Infinity);
            positions.set([x, base + (height - base) * falloff, z], i * 3);
            if (col < width - 1 && row < depth - 1) {
                const b = i + 1, c = i + width, d = c + 1;
                indices.set([i, c, b, b, c, d], face);
                face += 6;
            }
        }
    }
    const result = new BufferGeometry();
    result.setAttribute('position', new BufferAttribute(positions, 3));
    result.setIndex(new BufferAttribute(indices, 1));
    result.computeVertexNormals();
    const normals = result.getAttribute('normal');
    const uv = new Float32Array(normals.count * 2), uv1 = new Float32Array(uv.length);
    for (let i = 0; i < normals.count; i += 1) {
        uv[i * 2] = normals.getX(i);
        uv[i * 2 + 1] = normals.getY(i);
        uv1[i * 2] = -normals.getZ(i);
    }
    result.setAttribute('uv', new BufferAttribute(uv, 2));
    result.setAttribute('uv1', new BufferAttribute(uv1, 2));
    return result;
}
