import type { Group } from './program.ts';

// The compute shader synchronizes a batch of 256 nodes between constraint
// iterations. On WebGL2 use the same packed records and two position arrays.
// Slots 512…639 are cached neighbours from a different batch. Keeping their
// UVs at the same indices avoids remapping the cross-batch links in each loop.
const batchSize = 256;
const record = 48;
const saturate = (x: number) => Math.min(1, Math.max(0, x));
const neutral = new Uint8Array([128, 128, 128, 255]);

function compose(out: Float32Array, at: number, a: Float32Array, left: number, b: Float32Array, right: number) {
    for (let i = 0; i < 3; i++) {
        const row = left + i * 4;
        for (let j = 0; j < 4; j++) {
            const column = right + j;
            out[at + i * 4 + j] = a[row] * b[column] + a[row + 1] * b[column + 4] +
                a[row + 2] * b[column + 8] + (j === 3 ? a[row + 3] : 0);
        }
    }
}

function constrain(position: Float32Array, pos: number, target: Float32Array, to: number,
    radius: number, epsilon: number, soft = false) {
    const x = target[to] - position[pos], y = target[to + 1] - position[pos + 1], z = target[to + 2] - position[pos + 2];
    const length = Math.sqrt(x * x + y * y + z * z);
    if (length <= radius) return;
    const amount = soft && radius !== 0
        ? (length - radius) * 0.05 / length
        : (length - radius) / Math.max(epsilon, length);
    position[pos] += x * amount;
    position[pos + 1] += y * amount;
    position[pos + 2] += z * amount;
}

// Sample the authored RG channels with the shader's linear repeat sampler.
// Both the full texture and the neutral placeholder are square powers of two.
function windSpeed(noise: Uint8Array, edge: number, u: number, v: number, mix: number,
    time: number, spatial: number, balance: number) {
    const x = u * edge - 0.5, y = v * edge - 0.5;
    const i = Math.floor(x), j = Math.floor(y);
    const fx = x - i, fy = y - j;
    const mask = edge - 1;
    const left = (i & mask) * 4, right = ((i + 1) & mask) * 4;
    const top = (j & mask) * edge * 4, bottom = ((j + 1) & mask) * edge * 4;
    const a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
    const red = (a * noise[top + left] + b * noise[top + right] +
        c * noise[bottom + left] + d * noise[bottom + right]) / 255;
    const green = (a * noise[top + left + 1] + b * noise[top + right + 1] +
        c * noise[bottom + left + 1] + d * noise[bottom + right + 1]) / 255;
    const phase = time + (red + (green - red) * mix) * spatial;
    return Math.sin(phase) + Math.sin(red * phase) * 0.3 + Math.sin(green * phase) * 0.6 + 1.9 * balance;
}

// Evaluate all neighbour links against the preceding iteration, then apply
// the collision plane locally before making the results visible to the batch.
function relax(positions: Float32Array, solved: Float32Array, nodes: Float32Array,
    indices: Int32Array, first: number, count: number) {
    for (let i = 0; i < count; i++) {
        const at = (first + i) * record, pos = i * 3;
        let x = positions[pos], y = positions[pos + 1], z = positions[pos + 2];
        let mx = 0, my = 0, mz = 0, weight = 0;
        for (let n = at + 32; n < at + 40; n++) {
            const other = indices[n] * 3;
            if (other < 0) continue;
            const dx = positions[other] - x, dy = positions[other + 1] - y, dz = positions[other + 2] - z;
            const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
            const correction = (distance - nodes[n + 8]) / (2 * Math.max(1e-6, distance));
            const w = Math.max(1e-3, Math.abs(correction) * distance);
            const factor = w * correction;
            mx += dx * factor;
            my += dy * factor;
            mz += dz * factor;
            weight += w;
        }
        if (weight) {
            x += mx / weight;
            y += my / weight;
            z += mz / weight;
        }
        const a = nodes[at + 6], b = nodes[at + 7], c = nodes[at + 15];
        const penetration = Math.max(0, -(a * x + b * y + c * z + nodes[at + 23]));
        solved[pos] = x + a * penetration;
        solved[pos + 1] = y + b * penetration;
        solved[pos + 2] = z + c * penetration;
    }
    // Do not overwrite cached cross-batch nodes while swapping the live rows.
    positions.set(solved);
}

export class Cloth {
    readonly #positions = new Float32Array(640 * 3);
    readonly #solved = new Float32Array(batchSize * 3);
    readonly #uv = new Float32Array(640 * 2);
    readonly #basis = new Float32Array(9);
    readonly #world = new Float32Array(12);
    readonly #local = new Float32Array(12);

    step(group: Group, count: number) {
        const p = new Float32Array(group.buffer(0).data);
        const meta = new Int32Array(group.buffer(1).data);
        const floats = new Float32Array(meta.buffer);
        const batches = new Int32Array(group.buffer(2).data);
        const cache = new Int32Array(group.buffer(3).data);
        const nodes = new Float32Array(group.buffer(4).data);
        const indices = new Int32Array(nodes.buffer);
        const output = group.buffer(5);
        const bones = new Float32Array(output.data);
        const wind = group.image(6).image;
        const noise = wind.levels.get(0) ?? neutral;
        const edge = noise === neutral ? 1 : wind.width;
        const positions = this.#positions;
        const dt2 = p[0] * p[0];
        const fallback = p[10] * p[10] + p[11] * p[11] < 0.99;
        for (let m = 0; m < count * 44; m += 44) {
            const offset = meta[m + 8], end = meta[m + 1] + offset;
            const intensity = floats[m + 7] * saturate(p[8] * 0.5);
            const balance = floats[m + 6], mix = Math.abs(balance);
            let wx = (fallback ? 0 : p[10]) * (1 - mix) + floats[m + 16] * mix;
            let wy = floats[m + 17] * mix;
            let wz = (fallback ? 1 : p[11]) * (1 - mix) + floats[m + 18] * mix;
            const inv = 1 / Math.sqrt(Math.max(1e-38, wx * wx + wy * wy + wz * wz));
            wx *= inv;
            wy *= inv;
            wz *= inv;
            const noiseMix = saturate(intensity * 0.3);
            const phase = floats[m + 5] * 10 * (1 + intensity * 0.6) * p[4];
            const maxAnchor = Math.max(floats[m + 12], 1e-6);
            let batch = meta[m + 2] + meta[m + 9];
            for (let first = meta[m] + offset; first < end; first += batchSize, batch++) {
                const length = Math.min(end - first, batchSize);
                for (let k = batches[batch * 2]; k < batches[batch * 2 + 1]; k++) {
                    const at = (k + meta[m + 10]) * 2;
                    const node = (cache[at] + offset) * record;
                    const slot = cache[at + 1];
                    positions[slot * 3] = nodes[node + 24];
                    positions[slot * 3 + 1] = nodes[node + 25];
                    positions[slot * 3 + 2] = nodes[node + 26];
                    this.#uv[slot * 2] = nodes[node + 4];
                    this.#uv[slot * 2 + 1] = nodes[node + 5];
                }
                // The shared clock supplies zero, one or two fixed substeps.
                // Normals are updated after the final substep, as on the GPU.
                for (let step = 0; step < p[2]; step++) {
                    for (let i = 0; i < length; i++) {
                        const at = (first + i) * record, pos = i * 3;
                        this.#uv[i * 2] = nodes[at + 4];
                        this.#uv[i * 2 + 1] = nodes[at + 5];
                        const x = nodes[at + 24], y = nodes[at + 25], z = nodes[at + 26];
                        const vx = x - nodes[at + 20], vy = y - nodes[at + 21], vz = z - nodes[at + 22];
                        const nx = nodes[at + 28], ny = nodes[at + 29], nz = nodes[at + 30];
                        const anchor = saturate(nodes[at + 2] / maxAnchor);
                        const wave = anchor && intensity ? windSpeed(noise, edge, x * 0.05 + p[5], z * 0.05 + p[6],
                            noiseMix, phase + anchor * 0.62831855, (x * wx + y * wy + z * wz) * floats[m + 14] * 0.08,
                            balance) * intensity * 1.6 * anchor : 0;
                        const rx = wx * wave - vx * p[1], ry = wy * wave - vy * p[1], rz = wz * wave - vz * p[1];
                        const speed2 = rx * rx + ry * ry + rz * rz;
                        const invSpeed = speed2 < 1e-6 ? 0 : 1 / Math.sqrt(speed2);
                        const cosine = (rx * nx + ry * ny + rz * nz) * invSpeed;
                        const lift = Math.sign(cosine) * speed2 * 0.4, drag = Math.abs(cosine) * 0.3 * invSpeed;
                        const damping = floats[m + 4];
                        positions[pos] = x + vx * damping + (nx * lift + rx * drag) * dt2;
                        positions[pos + 1] = y + vy * damping + (ny * lift + ry * drag - 5) * dt2;
                        positions[pos + 2] = z + vz * damping + (nz * lift + rz * drag) * dt2;
                        constrain(positions, pos, nodes, at + 8, nodes[at + 11], 1e-4);
                    }
                    for (let iter = 0; iter < meta[m + 3]; iter++)
                        relax(positions, this.#solved, nodes, indices, first, length);
                    for (let i = 0; i < length; i++) {
                        const at = (first + i) * record;
                        constrain(positions, i * 3, nodes, at + 8, nodes[at + 11], 1e-3, !!floats[m + 13]);
                    }
                    for (let i = 0; i < length; i++) {
                        const at = (first + i) * record, pos = i * 3;
                        for (let k = 0; k < 2; k++) {
                            const anchor = indices[at + k];
                            if (anchor >= 0) constrain(positions, pos, positions, anchor * 3, nodes[at + 2 + k], 1e-6);
                        }
                        for (let j = 0; j < 3; j++) {
                            nodes[at + 20 + j] = nodes[at + 24 + j];
                            nodes[at + 24 + j] = positions[pos + j];
                        }
                    }
                }
                for (let i = 0; i < length; i++) {
                    const node = first + i, at = node * record;
                    this.#worldPose(nodes, indices, at);
                    compose(this.#local, 0, this.#world, 0, floats, m + 20);
                    compose(bones, node * 12, floats, m + 32, this.#local, 0);
                }
                output.dirty(first * 48, length * 48);
            }
        }
    }

    // Rebuild tangent space from the ordered fan of up to eight neighbours.
    // Scalar accumulators keep temporary vectors out of per-node allocation.
    #worldPose(nodes: Float32Array, indices: Int32Array, at: number) {
        const positions = this.#positions, uv = this.#uv;
        const x = nodes[at + 24], y = nodes[at + 25], z = nodes[at + 26];
        let nx = 0, ny = 0, nz = 0, tx = 0, ty = 0, tz = 0, bx = 0, by = 0, bz = 0;
        let previous = indices[at + 32];
        for (let n = 1; previous >= 0 && n < 8; n++) {
            const next = indices[at + 32 + n];
            if (next < 0) continue;
            const ax = positions[previous * 3] - x, ay = positions[previous * 3 + 1] - y, az = positions[previous * 3 + 2] - z;
            const dx = positions[next * 3] - x, dy = positions[next * 3 + 1] - y, dz = positions[next * 3 + 2] - z;
            nx += ay * dz - az * dy;
            ny += az * dx - ax * dz;
            nz += ax * dy - ay * dx;
            const u = uv[previous * 2] - nodes[at + 4], v = uv[previous * 2 + 1] - nodes[at + 5];
            const s = uv[next * 2] - nodes[at + 4], t = uv[next * 2 + 1] - nodes[at + 5];
            const det = u * t - v * s;
            if (Math.abs(det) > 1e-5) {
                const scale = 1 / det;
                tx += (ax * t - dx * v) * scale;
                ty += (ay * t - dy * v) * scale;
                tz += (az * t - dz * v) * scale;
                bx += (dx * u - ax * s) * scale;
                by += (dy * u - ay * s) * scale;
                bz += (dz * u - az * s) * scale;
            }
            previous = next;
        }
        const invNormal = 1 / Math.sqrt(Math.max(1.17549435e-38, nx * nx + ny * ny + nz * nz));
        nodes[at + 28] = nx *= invNormal;
        nodes[at + 29] = ny *= invNormal;
        nodes[at + 30] = nz *= invNormal;
        if (tz === 0) tz = 1;
        const orthogonal = tx * nx + ty * ny + tz * nz;
        tx -= nx * orthogonal;
        ty -= ny * orthogonal;
        tz -= nz * orthogonal;
        const invTangent = 1 / Math.sqrt(Math.max(1.17549435e-38, tx * tx + ty * ty + tz * tz));
        tx *= invTangent;
        ty *= invTangent;
        tz *= invTangent;
        const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
        const sign = Math.sign(cx * bx + cy * by + cz * bz);
        const basis = this.#basis;
        basis[0] = tx; basis[1] = ty; basis[2] = tz;
        basis[3] = cx * sign; basis[4] = cy * sign; basis[5] = cz * sign;
        basis[6] = nx; basis[7] = ny; basis[8] = nz;
        const nx0 = nodes[at + 12], ny0 = nodes[at + 13], nz0 = nodes[at + 14];
        const tx0 = nodes[at + 16], ty0 = nodes[at + 17], tz0 = nodes[at + 18], w = nodes[at + 19];
        const bx0 = (ny0 * tz0 - nz0 * ty0) * w, by0 = (nz0 * tx0 - nx0 * tz0) * w, bz0 = (nx0 * ty0 - ny0 * tx0) * w;
        for (let i = 0; i < 3; i++) {
            const tangent = basis[i], bitangent = basis[i + 3], normal = basis[i + 6];
            const a = tangent * tx0 + bitangent * bx0 + normal * nx0;
            const b = tangent * ty0 + bitangent * by0 + normal * ny0;
            const c = tangent * tz0 + bitangent * bz0 + normal * nz0;
            this.#world[i * 4] = a;
            this.#world[i * 4 + 1] = b;
            this.#world[i * 4 + 2] = c;
            this.#world[i * 4 + 3] = nodes[at + 24 + i] - a * nodes[at + 8] - b * nodes[at + 9] - c * nodes[at + 10];
        }
    }
}
