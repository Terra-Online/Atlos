import { BufferAttribute, BufferGeometry, DoubleSide, Float32BufferAttribute, type Matrix4, type Raycaster } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

type Surface = { owner: string; geometry: BufferGeometry; matrix: Matrix4 };

const closingRadius = 100;

function distanceTransform(mask: Uint8Array, width: number, depth: number, seed: number) {
    const squared = new Float64Array(mask.length);
    const nearest = new Int32Array(mask.length);
    const rowSeed = new Int32Array(mask.length);
    const sites = new Int32Array(Math.max(width, depth));
    const edges = new Float64Array(sites.length + 1);
    function pass(lines: number, length: number, stride: number, pitch: number, horizontal: boolean) {
        for (let line = 0; line < lines; line++) {
            const start = line * pitch;
            let count = 0;
            for (let q = 0; q < length; q++) {
                const i = start + q * stride;
                const cost = horizontal ? (mask[i] === seed ? 0 : Infinity) : squared[i];
                if (cost === Infinity) continue;
                let edge = -Infinity;
                // Keep the lower envelope of the parabolas for finite seeds.
                while (count) {
                    const p = sites[count - 1];
                    const prior = horizontal ? 0 : squared[start + p * stride];
                    edge = ((cost + q * q) - (prior + p * p)) / (2 * (q - p));
                    if (edge > edges[count - 1]) break;
                    count--;
                }
                edges[count] = count ? edge : -Infinity;
                sites[count++] = q;
            }
            edges[count] = Infinity;
            let active = 0;
            // Recover the horizontal cost from the row seed while overwriting squared.
            for (let q = 0; q < length; q++) {
                const i = start + q * stride;
                while (active + 1 < count && edges[active + 1] < q) active++;
                const p = sites[active], j = start + p * stride;
                if (horizontal) {
                    squared[i] = count ? (q - p) ** 2 : Infinity;
                    rowSeed[i] = count ? j : -1;
                } else {
                    const sample = rowSeed[j];
                    squared[i] = count ? (q - p) ** 2 + ((sample - j) % width) ** 2 : Infinity;
                    nearest[i] = count ? sample : -1;
                }
            }
        }
    }
    pass(depth, width, 1, width, true);
    pass(width, depth, width, 1, false);
    return { squared, nearest };
}

function fillHoles(mask: Uint8Array, width: number) {
    const exterior = new Uint8Array(mask.length);
    const queue = new Int32Array(mask.length);
    let end = 0;
    const visit = (i: number) => {
        if (i < 0 || i >= mask.length || mask[i] || exterior[i]) return;
        exterior[i] = 1;
        queue[end++] = i;
    };
    // The padded ring is connected, so one corner reaches the entire exterior.
    visit(0);
    for (let head = 0; head < end; head++) {
        const i = queue[head], x = i % width;
        if (x) visit(i - 1);
        if (x + 1 < width) visit(i + 1);
        visit(i - width);
        visit(i + width);
    }
    return exterior;
}

function readSurface({ geometry, matrix }: Surface) {
    const position = geometry.getAttribute('position');
    const packed = position instanceof BufferAttribute && position.itemSize === 3 && !position.normalized ? position.array : undefined;
    const [xx, yx, zx, , xy, yy, zy, , xz, yz, zz, , tx, ty, tz] = matrix.elements;
    const aligned = !xy && !xz && !zx && !zy;
    const xAt = aligned ? (i: number) => xx * position.getX(i) + tx
        : (i: number) => xx * position.getX(i) + xy * position.getY(i) + xz * position.getZ(i) + tx;
    const zAt = aligned ? (i: number) => zz * position.getZ(i) + tz
        : (i: number) => zx * position.getX(i) + zy * position.getY(i) + zz * position.getZ(i) + tz;
    const yAt = !yx && !yz ? (i: number) => yy * position.getY(i) + ty
        : (i: number) => yx * position.getX(i) + yy * position.getY(i) + yz * position.getZ(i) + ty;
    return { position, packed, aligned, xAt, yAt, zAt, matrix, indices: geometry.index };
}

function buildBoard(surfaces: Surface[]) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const meshes = surfaces.map(readSurface);
    for (const [owner, { position, aligned, xAt, zAt }] of meshes.entries()) {
        const box = surfaces[owner].geometry.boundingBox;
        if (aligned && box && !box.isEmpty()) {
            const e = surfaces[owner].matrix.elements;
            const ax = box.min.x * e[0] + e[12], bx = box.max.x * e[0] + e[12];
            const az = box.min.z * e[10] + e[14], bz = box.max.z * e[10] + e[14];
            minX = Math.min(minX, ax, bx); maxX = Math.max(maxX, ax, bx);
            minZ = Math.min(minZ, az, bz); maxZ = Math.max(maxZ, az, bz);
            continue;
        }
        for (let i = 0; i < position.count; i++) {
            const x = xAt(i), z = zAt(i);
            minX = Math.min(minX, x); maxX = Math.max(maxX, x);
            minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
        }
    }
    if (!Number.isFinite(minX)) return;
    const step = Math.max(8, Math.max(maxX - minX, maxZ - minZ) / 192);
    const radius = closingRadius / step;
    const pad = Math.ceil(radius) + 2;
    const width = Math.floor((maxX - minX) / step + .5) + 1 + 2 * pad;
    const depth = Math.floor((maxZ - minZ) / step + .5) + 1 + 2 * pad;
    minX -= (pad + .5) * step;
    minZ -= (pad + .5) * step;
    const mask = new Uint8Array(width * depth);
    const heights = new Float64Array(mask.length);
    const owners = new Int32Array(mask.length);
    const distances = new Float64Array(mask.length).fill(Infinity);

    const inverseStep = 1 / step;
    const inverseStepSquared = inverseStep * inverseStep;
    for (const [owner, { position, packed, aligned, matrix, xAt, yAt, zAt, indices }] of meshes.entries()) {
        const stamp = (cell: number, y: number, distance: number) => {
            if (distance > distances[cell] || (distance === distances[cell] && y <= heights[cell])) return;
            mask[cell] = 1;
            owners[cell] = owner;
            heights[cell] = y;
            distances[cell] = distance;
        };
        const e = matrix.elements;
        if (packed && aligned) {
            // World terrain uses packed positions and an axis-aligned world transform.
            const scaleX = e[0] * inverseStep, scaleZ = e[10] * inverseStep;
            const startX = (e[12] - minX) * inverseStep, startZ = (e[14] - minZ) * inverseStep;
            for (let i = 0; i < packed.length; i += 3) {
                const u = packed[i] * scaleX + startX, v = packed[i + 2] * scaleZ + startZ;
                const x = Math.floor(u), z = Math.floor(v), cell = z * width + x;
                const dx = u - x - .5, dz = v - z - .5;
                const distance = dx * dx + dz * dz;
                if (distance <= distances[cell]) stamp(cell, e[1] * packed[i] + e[5] * packed[i + 1] + e[9] * packed[i + 2] + e[13], distance);
            }
        } else {
            for (let i = 0; i < position.count; i++) {
                const u = (xAt(i) - minX) * inverseStep, v = (zAt(i) - minZ) * inverseStep;
                const x = Math.floor(u), z = Math.floor(v), cell = z * width + x;
                const distance = (u - x - .5) ** 2 + (v - z - .5) ** 2;
                if (distance <= distances[cell]) stamp(cell, yAt(i), distance);
            }
        }
        const stampEdge = (cell: number, x: number, z: number, dx: number, dz: number, height: number, dy: number) => {
            const t = Math.max(0, Math.min(1, (x * dx + z * dz) / (dx * dx + dz * dz)));
            const distance = ((x - t * dx) ** 2 + (z - t * dz) ** 2) * inverseStepSquared;
            stamp(cell, height + t * dy, distance);
        };
        const rasterize = (a: number, b: number, c: number) => {
            const ax = xAt(a), bx = xAt(b), cx = xAt(c);
            const az = zAt(a), bz = zAt(b), cz = zAt(c);
            const loX = Math.min(ax, bx, cx), hiX = Math.max(ax, bx, cx);
            const loZ = Math.min(az, bz, cz), hiZ = Math.max(az, bz, cz);
            if (hiX - loX <= step && hiZ - loZ <= step) return;
            // Large triangles can cross cells without placing any vertices there.
            const abX = bx - ax, acX = cx - ax, abZ = bz - az, acZ = cz - az;
            const bcX = cx - bx, bcZ = cz - bz;
            const det = abX * acZ - abZ * acX;
            if (Math.abs(det) < 1e-8) return;
            const ay = yAt(a), by = yAt(b), cy = yAt(c);
            const abY = by - ay, acY = cy - ay;
            // The cell range checks the X/Z axes. Expand each triangle edge test
            // by the cell's projected half-width to test the other separating axes.
            const reach = step / (2 * Math.abs(det));
            const maxU = reach * (Math.abs(acX) + Math.abs(acZ));
            const maxV = reach * (Math.abs(abX) + Math.abs(abZ));
            const maxSum = 1 + reach * (Math.abs(bcX) + Math.abs(bcZ));
            const x0 = Math.ceil((loX - minX) / step) - 1, x1 = Math.floor((hiX - minX) / step);
            const z0 = Math.ceil((loZ - minZ) / step) - 1, z1 = Math.floor((hiZ - minZ) / step);
            for (let z = z0; z <= z1; z++) {
                const dz = minZ + (z + .5) * step - az;
                for (let x = x0; x <= x1; x++) {
                    const dx = minX + (x + .5) * step - ax;
                    const u = (dx * acZ - dz * acX) / det, v = (abX * dz - abZ * dx) / det;
                    if (u < -maxU || v < -maxV || u + v > maxSum) continue;
                    const cell = z * width + x;
                    if (u >= 0 && v >= 0 && u + v <= 1) {
                        stamp(cell, ay + u * abY + v * acY, 0);
                        continue;
                    }
                    // An overlapping triangle can miss the center. Use the nearest
                    // point on its boundary so thin slopes do not extrapolate height.
                    stampEdge(cell, dx, dz, abX, abZ, ay, abY);
                    stampEdge(cell, dx - abX, dz - abZ, bcX, bcZ, by, cy - by);
                    stampEdge(cell, dx - acX, dz - acZ, -acX, -acZ, cy, -acY);
                }
            }
        };
        const count = indices?.count ?? position.count;
        const index = indices?.array;
        if (packed && aligned && index) {
            const spanX = step / Math.abs(e[0]), spanZ = step / Math.abs(e[10]);
            const halfX = spanX * .5, halfZ = spanZ * .5;
            for (let i = 0; i + 2 < count; i += 3) {
                const a = index[i], b = index[i + 1], c = index[i + 2];
                const ax = packed[a * 3], az = packed[a * 3 + 2];
                const abX = packed[b * 3] - ax, acX = packed[c * 3] - ax;
                const abZ = packed[b * 3 + 2] - az, acZ = packed[c * 3 + 2] - az;
                // Two half-cell edges from A bound all three pairwise spans by one cell.
                if (abX >= -halfX && abX <= halfX && acX >= -halfX && acX <= halfX &&
                    abZ >= -halfZ && abZ <= halfZ && acZ >= -halfZ && acZ <= halfZ) continue;
                if (Math.max(0, abX, acX) - Math.min(0, abX, acX) <= spanX &&
                    Math.max(0, abZ, acZ) - Math.min(0, abZ, acZ) <= spanZ) continue;
                rasterize(a, b, c);
            }
        } else if (index) {
            for (let i = 0; i + 2 < count; i += 3) rasterize(index[i], index[i + 1], index[i + 2]);
        } else {
            for (let i = 0; i + 2 < count; i += 3) rasterize(i, i + 1, i + 2);
        }
    }
    const radiusSquared = radius * radius;
    const { squared, nearest } = distanceTransform(mask, width, depth, 1);
    const dilated = new Uint8Array(mask.length);
    for (let i = 0; i < mask.length; i++) dilated[i] = Number(squared[i] <= radiusSquared);
    const outside = distanceTransform(dilated, width, depth, 0).squared;
    for (let i = 0; i < mask.length; i++) mask[i] ||= Number(outside[i] > radiusSquared);
    const exterior = fillHoles(mask, width);
    const positions: number[] = [], indices: number[] = [], faceOwner: string[] = [];
    const represented = new Set<string>();
    const corners = new Map<number, number>();
    const corner = (x: number, z: number, height: number) => {
        let sum = 0, count = 0, neighbors = 0;
        for (let k = 0; k < 4; k++) {
            const cell = (z - 1 + (k >> 1)) * width + x - 1 + (k & 1);
            if (exterior[cell]) continue;
            const y = heights[nearest[cell]];
            // Split vertices at cliff edges so oblique rays cannot hit a ramp between decks.
            if (Math.abs(y - height) <= step) {
                sum += y;
                count++;
                neighbors |= 1 << k;
            }
        }
        const key = (z * (width + 1) + x) * 16 + neighbors;
        const cached = corners.get(key);
        if (cached !== undefined) return cached;
        const index = positions.length / 3;
        positions.push(minX + x * step, sum / count, minZ + z * step);
        corners.set(key, index);
        return index;
    };
    for (let i = 0; i < mask.length; i++) {
        if (exterior[i]) continue;
        const x = i % width, z = Math.floor(i / width), y = heights[nearest[i]];
        const a = corner(x, z, y), b = corner(x + 1, z, y), c = corner(x, z + 1, y), d = corner(x + 1, z + 1, y);
        indices.push(a, c, b, b, c, d);
        const owner = surfaces[owners[nearest[i]]].owner;
        faceOwner.push(owner, owner);
        represented.add(owner);
    }
    if (!indices.length) return;
    const geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(positions, 3)).setIndex(indices);
    // Preserve the triangle order shared with faceOwner.
    return { geometry, tree: new MeshBVH(geometry, { indirect: true, targetLeafSize: 48 }), faceOwner, represented };
}

type Board = NonNullable<ReturnType<typeof buildBoard>>;
export type TriggerCache = Map<string, { sources: Map<string, Surface>; board: Board }>;

export function createWorldTrigger(onRebuild?: () => void, previous?: TriggerCache) {
    const boards = new Map<string, Map<string, Surface>>();
    const ownerBoard = new Map<string, string>();
    const built = new Map<string, Board>();
    const ready = new Set<string>();
    const pendingOwners = new Set<string>();
    const dirty = new Set<string>();
    let paused = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idle: number | undefined;

    function cancelScheduled() {
        clearTimeout(timer);
        if (idle !== undefined) cancelIdleCallback(idle);
        timer = idle = undefined;
    }

    function rebuild(board: string) {
        const surfaces = [...boards.get(board)!.values()];
        const saved = previous?.get(board);
        previous?.delete(board);
        // Network completion order can change between visits. Require the same complete
        // set of owners, original meshes and world transforms before reusing their hit map.
        const unchanged = saved && saved.sources.size === surfaces.length && surfaces.every(({ owner, geometry, matrix }) => {
            const prior = saved.sources.get(owner);
            return prior?.geometry === geometry && prior.matrix.equals(matrix);
        });
        const next = unchanged ? saved.board : buildBoard(surfaces);
        built.get(board)?.geometry.dispose();
        if (next) built.set(board, next);
        else built.delete(board);
        for (const { owner } of surfaces) pendingOwners.delete(owner);
        dirty.delete(board);
    }

    function publish() {
        ready.clear();
        for (const [board, { represented }] of built) {
            for (const owner of represented) {
                if (ownerBoard.get(owner) === board) ready.add(owner);
            }
        }
        onRebuild?.();
    }

    function flush() {
        cancelScheduled();
        if (paused || !dirty.size) return;
        for (const board of dirty) rebuild(board);
        publish();
    }

    function rebuildNext() {
        timer = idle = undefined;
        const board = dirty.values().next().value;
        if (paused || board === undefined) return;
        rebuild(board);
        publish();
        if (!paused && dirty.size && timer === undefined && idle === undefined) requestBuild();
    }

    function requestBuild() {
        if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(rebuildNext, { timeout: 200 });
        else timer = setTimeout(rebuildNext, 0);
    }

    function schedule(delay = 80) {
        cancelScheduled();
        if (paused || !dirty.size) return;
        timer = setTimeout(() => {
            timer = undefined;
            if (typeof requestIdleCallback === 'function') requestBuild();
            else rebuildNext();
        }, delay);
    }

    return {
        register(owner: string, board: string, geometry: BufferGeometry, matrix: Matrix4) {
            const previous = ownerBoard.get(owner);
            if (previous !== undefined && previous !== board) {
                boards.get(previous)!.delete(owner);
                dirty.add(previous);
            }
            ownerBoard.set(owner, board);
            if (!boards.has(board)) boards.set(board, new Map());
            boards.get(board)!.set(owner, { owner, geometry, matrix: matrix.clone() });
            pendingOwners.add(owner);
            dirty.add(board);
            schedule();
        },
        setPaused(value: boolean) {
            if (paused === value) return;
            paused = value;
            schedule();
        },
        complete() { schedule(0); },
        flush,
        has: (owner: string) => ready.has(owner) && !pendingOwners.has(owner),
        pick({ ray, near, far }: Raycaster) {
            let owner: string | undefined;
            for (const { tree, faceOwner } of built.values()) {
                const hit = tree.raycastFirst(ray, DoubleSide, near, far);
                if (hit?.faceIndex == null || (owner !== undefined && hit.distance >= far)) continue;
                far = hit.distance;
                owner = faceOwner[hit.faceIndex];
            }
            return owner;
        },
        dispose(retain = false) {
            cancelScheduled();
            previous?.clear();
            const reusable: TriggerCache = new Map();
            for (const [key, board] of built) {
                board.geometry.dispose();
                if (retain && !dirty.has(key)) reusable.set(key, { sources: boards.get(key)!, board });
            }
            built.clear();
            boards.clear();
            ownerBoard.clear();
            ready.clear();
            pendingOwners.clear();
            dirty.clear();
            return reusable;
        },
    };
}
