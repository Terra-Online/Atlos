import { Box3, BufferAttribute, BufferGeometry, DoubleSide, Matrix3, Matrix4, Mesh, Ray, Vector3, type Material, type OrthographicCamera } from 'three';
import { MeshBVH, type SerializedBVH } from 'three-mesh-bvh';

// Authored anchor positions can lie just inside the rendered walking surface.
export const anchorClearance = 1.6;

interface Band {
    mesh: Mesh;
    min: number;
    max: number;
}

interface Entry {
    mesh: Mesh;
    geometry: BufferGeometry;
    bounds: Box3;
    matrix: Matrix4;
    inverse: Matrix4;
    visible: boolean;
    opaque: boolean;
    preview: boolean;
    landmark: boolean;
    materialState: string;
}

export type FloorRay = (ray: Ray, near: number, far: number, take?: () => boolean) =>
    Generator<void, Hit | undefined, void>;

interface Hit {
    object: Mesh;
    point: Vector3;
    distance: number;
}

export function createTrackerQueryBudget() {
    const calls: number[] = [];
    let time = 0;
    let frameCalls = 0;
    return {
        beginFrame(now: number) {
            time = Math.max(time, now);
            frameCalls = 0;
            while (calls.length && time - calls[0] >= 1000) calls.shift();
        },
        take(this: void) {
            if (frameCalls >= 8 || calls.length >= 96) return false;
            frameCalls++;
            calls.push(time);
            return true;
        },
        get deadline() { return calls.length >= 96 ? calls[0] + 1000 : time; },
    };
}

export const supportTolerance = 0.08;
export const supportRay = (position: Vector3) =>
    new Ray(position.clone().add(new Vector3(0, supportTolerance, 0)), new Vector3(0, -1, 0));

const isVisibleMaterial = (material: Material) => material.visible && material.opacity > 0;

function boundsDistance(ray: Ray, near: number, far: number, bounds: Box3, point: Vector3) {
    if (bounds.containsPoint(ray.at(near, point))) return near;
    if (!ray.intersectBox(bounds, point)) return;
    const distance = point.sub(ray.origin).dot(ray.direction);
    return distance >= near && distance <= far ? distance : undefined;
}

const treeOptions = { indirect: true, targetLeafSize: 48 };
type Trees = WeakMap<BufferGeometry, MeshBVH>;
type Build = { steps: Generator<void, MeshBVH>; users: number };
const builds = new WeakMap<Trees, WeakMap<BufferGeometry, Build>>();

function* warmTree(geometry: BufferGeometry): Generator<void, MeshBVH> {
    const { index, boundingBox: bounds, drawRange, groups } = geometry;
    const position = geometry.getAttribute('position');
    if (!index || index.count <= 3 * 200_000 || index.count % 3 || !bounds || groups.length || drawRange.start || drawRange.count < index.count ||
        !(position instanceof BufferAttribute) || !(position.array instanceof Float32Array) || position.itemSize !== 3 || position.normalized) {
        return new MeshBVH(geometry, treeOptions);
    }

    // Split the largest floors spatially. Contiguous index ranges mix distant surfaces and rims,
    // forcing most sightlines to traverse every root. Each triangle stays whole, even at seams.
    const count = index.count / 3, indices = index.array, vertices = position.array;
    const cells = new Uint8Array(count);
    const sizes = new Uint32Array(6);
    const third = (bounds.max.x - bounds.min.x) / 3;
    const middle = (bounds.min.z + bounds.max.z) / 2;
    for (let i = 0; i < count; i++) {
        const a = indices[i * 3] * 3, b = indices[i * 3 + 1] * 3, c = indices[i * 3 + 2] * 3;
        const x = (vertices[a] + vertices[b] + vertices[c]) / 3;
        const z = (vertices[a + 2] + vertices[b + 2] + vertices[c + 2]) / 3;
        const column = x < bounds.min.x + third ? 0 : x < bounds.max.x - third ? 1 : 2;
        cells[i] = column + (z < middle ? 0 : 3);
        sizes[cells[i]]++;
    }
    const largest = Math.max(...sizes);
    // For highly skewed data an expanded copy would cost more memory than it saves.
    if (largest > count / 2) return new MeshBVH(geometry, treeOptions);
    const positions = new Float32Array(largest * 9);
    const faces = new Uint32Array(largest);
    const indirectBuffer = new Uint32Array(count);
    let merged: SerializedBVH | undefined;
    let offset = 0;
    for (const [cell, size] of sizes.entries()) {
        if (!size) continue;
        yield;
        for (let i = 0, face = 0, p = 0; i < count; i++) {
            if (cells[i] !== cell) continue;
            faces[face++] = i;
            for (let corner = 0; corner < 3; corner++) {
                const v = indices[i * 3 + corner] * 3;
                positions[p++] = vertices[v];
                positions[p++] = vertices[v + 1];
                positions[p++] = vertices[v + 2];
            }
        }
        // Allow the builder to reorder only this temporary, unindexed copy. Its first vertex
        // identifies the original face, which support queries use to distinguish rims.
        const part = new BufferGeometry().setAttribute('position', new BufferAttribute(positions.subarray(0, size * 9), 3));
        const tree = new MeshBVH(part, { targetLeafSize: treeOptions.targetLeafSize, setBoundingBox: false });
        tree.shiftPrimitiveOffsets(offset);
        const data = MeshBVH.serialize(tree, { cloneBuffers: false });
        merged ??= { ...data, roots: [], index: null, indirectBuffer };
        merged.roots.push(...data.roots);
        for (let j = 0; j < size; j++) indirectBuffer[offset++] = faces[Math.floor(data.index![j * 3] / 3)];
    }
    return MeshBVH.deserialize(merged!, geometry, { setIndex: false });
}

export function createFloorQueries(floors: readonly Mesh[], trees: Trees = new WeakMap()) {
    let entries = new Map<Mesh, Entry>();
    let previews: readonly Mesh[] = [];
    let band: Band | null = null;
    let revision = 0;
    let sightRevision = 0;
    let sightVisibilityRevision = 0;
    let landmarks: readonly Mesh[] = [];
    let localClipping = false;
    const warmups = new Set<() => void>();
    const pending = builds.get(trees) ?? new WeakMap<BufferGeometry, Build>();
    builds.set(trees, pending);
    const treeFor = (geometry: BufferGeometry, pause = false) => {
        let tree = trees.get(geometry);
        if (!tree) {
            const job = pending.get(geometry);
            if (job) {
                // A pick during warmup needs all roots now. Finish only the outstanding cells.
                let result = job.steps.next();
                while (!result.done && !pause) result = job.steps.next();
                if (!result.done) return;
                pending.delete(geometry);
                tree = result.value;
            } else tree = new MeshBVH(geometry, treeOptions);
            trees.set(geometry, tree);
        }
        return tree;
    };

    const sync = (preview = previews, slice = band, sightMeshes = landmarks, clipping = localClipping) => {
        let sightVisibilityChanged = clipping !== localClipping;
        let landmarkMoved = false;
        landmarks = sightMeshes;
        localClipping = clipping;
        let changed = slice?.mesh !== band?.mesh || slice?.min !== band?.min || slice?.max !== band?.max;
        previews = preview;
        band = slice;
        const next = new Map<Mesh, Entry>();
        const add = (mesh: Mesh, preview: boolean, landmark = false) => {
            mesh.updateWorldMatrix(true, false);
            const { geometry, matrixWorld } = mesh;
            const materials = [mesh.material].flat();
            let ancestorVisible = true;
            for (let object: typeof mesh.parent = mesh; object; object = object.parent) {
                if (!object.visible) { ancestorVisible = false; break; }
            }
            const visible = ancestorVisible && materials.some(isVisibleMaterial);
            const opaque = visible && materials.some((material) => isVisibleMaterial(material) && material.depthWrite);
            const materialState = materials.map((material) => JSON.stringify([
                material.id, material.visible, material.opacity, material.depthWrite, material.side,
                clipping && material.clipIntersection,
                clipping && material.clippingPlanes?.map((plane) => [...plane.normal.toArray(), plane.constant]),
            ])).join('|');
            let entry = entries.get(mesh);
            const appearanceChanged = !entry || entry.geometry !== geometry ||
                entry.visible !== visible || entry.opaque !== opaque || entry.preview !== preview ||
                entry.landmark !== landmark || entry.materialState !== materialState;
            if (!entry || appearanceChanged || !entry.matrix.equals(matrixWorld)) {
                if (!geometry.boundingBox) geometry.computeBoundingBox();
                entry = {
                    mesh, geometry, visible, opaque, preview, landmark, materialState, matrix: matrixWorld.clone(),
                    bounds: geometry.boundingBox!.clone().applyMatrix4(matrixWorld),
                    inverse: matrixWorld.clone().invert(),
                };
                if (landmark && appearanceChanged) sightVisibilityChanged = true;
                else if (landmark) landmarkMoved = true;
                else changed = true;
            }
            next.set(mesh, entry);
        };
        floors.forEach((mesh) => add(mesh, false));
        previews.forEach((mesh) => add(mesh, true));
        landmarks.forEach((mesh) => add(mesh, false, true));
        for (const entry of entries.values()) {
            if (next.has(entry.mesh)) continue;
            if (entry.landmark) sightVisibilityChanged = true;
            else changed = true;
        }
        if (changed) revision++;
        if (changed || sightVisibilityChanged) sightVisibilityRevision++;
        if (changed || sightVisibilityChanged || landmarkMoved) sightRevision++;
        entries = next;
    };

    function* cast(ray: Ray, near: number, far: number, kind: 'floor' | 'annotation' | 'muted' | 'sight' | 'support',
        take: () => boolean, source = entries): Generator<void, Hit | undefined, void> {
        const candidates: { entry: Entry; near: number; far: number; distance: number }[] = [];
        const intersection = new Vector3();
        for (const entry of source.values()) {
            if (entry.landmark ? kind !== 'sight' || !entry.visible :
                kind === 'muted' ? !entry.visible || entry.opaque : !entry.opaque) continue;
            if (entry.preview && kind !== 'annotation') continue;
            let low = near, high = far;
            if (band?.mesh === entry.mesh && kind !== 'muted') {
                if (Math.abs(ray.direction.y) < 1e-12) {
                    if (ray.origin.y < band.min || ray.origin.y > band.max) continue;
                } else {
                    const a = (band.min - ray.origin.y) / ray.direction.y;
                    const b = (band.max - ray.origin.y) / ray.direction.y;
                    low = Math.max(low, Math.min(a, b));
                    high = Math.min(high, Math.max(a, b));
                }
            }
            if (low > high) continue;
            const distance = boundsDistance(ray, low, high, entry.bounds, intersection);
            if (distance === undefined) continue;
            candidates.push({ entry, near: low, far: high, distance });
        }
        candidates.sort((a, b) => a.distance - b.distance);
        const localRay = new Ray();
        let first: Hit | undefined;
        for (const candidate of candidates) {
            if (first && candidate.distance > first.distance) break;
            while (!take()) yield;
            const { entry } = candidate;
            localRay.origin.copy(ray.origin).applyMatrix4(entry.inverse);
            localRay.direction.copy(ray.direction).add(ray.origin).applyMatrix4(entry.inverse).sub(localRay.origin);
            const scale = localRay.direction.length();
            if (!scale) continue;
            localRay.direction.divideScalar(scale);
            const tree = treeFor(entry.geometry)!;
            const near = candidate.near * scale;
            const far = Math.min(candidate.far, first?.distance ?? Infinity) * scale;
            const material = entry.mesh.material;
            const clip = localClipping && (Array.isArray(material) || Boolean(material.clippingPlanes?.length));
            const needsFilter = entry.landmark || kind === 'support' || (kind === 'sight' && (clip || Array.isArray(material)));
            const normalMatrix = kind === 'support' ? new Matrix3().getNormalMatrix(entry.matrix) : undefined;
            const hit = needsFilter ? tree.raycast(localRay, entry.landmark || Array.isArray(material) ? material : DoubleSide, near, far)
                .sort((a, b) => a.distance - b.distance)
                .find((hit) => {
                    if (normalMatrix) {
                        const count: unknown = entry.mesh.userData.trackerSupportIndexCount;
                        if (!hit.face || (typeof count === 'number' && (hit.faceIndex ?? Infinity) * 3 >= count) ||
                            hit.face.normal.applyNormalMatrix(normalMatrix).y < 0.5) return false;
                    }
                    const style = Array.isArray(material) ? material[hit.face?.materialIndex ?? 0] : material;
                    if (!style || !isVisibleMaterial(style) || (!entry.landmark && !style.depthWrite)) return false;
                    const planes = localClipping ? style.clippingPlanes : null;
                    if (!planes?.length) return true;
                    const point = hit.point.clone().applyMatrix4(entry.matrix);
                    const clipped = (plane: (typeof planes)[number]) => plane.distanceToPoint(point) < 0;
                    return !(style.clipIntersection ? planes.every(clipped) : planes.some(clipped));
                }) : tree.raycastFirst(localRay, DoubleSide, near, far);
            if (hit) first = { object: entry.mesh, point: hit.point.applyMatrix4(entry.matrix), distance: hit.distance / scale };
            if (first && kind === 'annotation') break;
        }
        return first;
    }

    const unlimited = () => true;
    sync();
    return {
        get revision() { return revision; },
        get sightRevision() { return sightRevision; },
        get sightVisibilityRevision() { return sightVisibilityRevision; },
        sync,
        sight: ((ray, near, far, take = unlimited) => cast(ray, near, far, 'sight', take)) satisfies FloorRay,
        captureSight(this: void) {
            const source = entries;
            const visibility = sightVisibilityRevision;
            const revision = sightRevision;
            const rays: { ray: Ray; near: number; far: number; hit?: Mesh }[] = [];
            const query: FloorRay = function* (ray, near, far, take = unlimited) {
                const hit = yield* cast(ray, near, far, 'sight', take, source);
                rays.push({ ray: ray.clone(), near, far: hit?.distance ?? far, hit: hit?.object });
                return hit;
            };
            return { query, isCurrent() {
                if (visibility !== sightVisibilityRevision) return false;
                if (revision === sightRevision) return true;
                // Geometry beyond the nearest hit cannot change the recorded sightline.
                const point = new Vector3();
                for (const entry of entries.values()) {
                    if (!entry.landmark || !entry.visible) continue;
                    const prior = source.get(entry.mesh);
                    if (!prior || entry.matrix.equals(prior.matrix)) continue;
                    if (rays.some(({ ray, near, far, hit }) => hit === entry.mesh ||
                        boundsDistance(ray, near, far, prior.bounds, point) !== undefined ||
                        boundsDistance(ray, near, far, entry.bounds, point) !== undefined)) return false;
                }
                return true;
            } };
        },
        support: ((ray, near, far, take = unlimited) => cast(ray, near, far, 'support', take)) satisfies FloorRay,
        query: ((ray, near, far, take = unlimited) => cast(ray, near, far, 'floor', take)) satisfies FloorRay,
        first(ray: Ray, near: number, far: number, kind: 'floor' | 'annotation' | 'muted' = 'floor') {
            const hit = cast(ray, near, far, kind, unlimited).next();
            return hit.done ? hit.value : undefined;
        },
        warm(geometries: Iterable<BufferGeometry>) {
            const queue = geometries[Symbol.iterator]();
            let current: BufferGeometry | undefined;
            let cancel: (() => void) | undefined;
            const stop = () => {
                if (!warmups.delete(stop)) return;
                cancel?.();
                const job = current && pending.get(current);
                if (current && job && --job.users === 0) pending.delete(current);
            };
            const build = () => {
                if (!warmups.has(stop)) return;
                while (!current || trees.has(current)) {
                    const next = queue.next();
                    if (next.done) return stop();
                    current = next.value;
                    if (trees.has(current)) continue;
                    const job = pending.get(current);
                    if (job) job.users++;
                    else pending.set(current, { steps: warmTree(current), users: 1 });
                }
                treeFor(current, true);
                schedule();
            };
            const schedule = () => {
                if (typeof requestIdleCallback === 'function') {
                    const id = requestIdleCallback(build, { timeout: 250 });
                    cancel = () => cancelIdleCallback(id);
                } else {
                    const id = setTimeout(build, 16);
                    cancel = () => clearTimeout(id);
                }
            };
            warmups.add(stop);
            schedule();
            return stop;
        },
        dispose() {
            warmups.forEach((stop) => stop());
            entries = new Map();
            previews = [];
            band = null;
            trees = new WeakMap();
            revision++;
            sightRevision++;
            sightVisibilityRevision++;
        },
    };
}

export type FloorQueries = ReturnType<typeof createFloorQueries>;

export function createTerrainOcclusion(camera: OrthographicCamera, floors: FloorQueries) {
    const ray = new Ray();
    let cameraPlane = NaN;
    return {
        update() {
            camera.getWorldDirection(ray.direction).negate();
            cameraPlane = ray.direction.dot(camera.position) - camera.near;
        },
        hides(anchor: Vector3) {
            ray.origin.copy(anchor);
            const far = cameraPlane - ray.direction.dot(anchor);
            const near = Math.max(anchorClearance, far - (camera.far - camera.near));
            return far > near && Boolean(floors.first(ray, near, far, 'annotation'));
        },
    };
}
