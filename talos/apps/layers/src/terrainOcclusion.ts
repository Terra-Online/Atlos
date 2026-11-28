import { DoubleSide, Ray, type BufferGeometry, type OrthographicCamera, type Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

// Authored anchor positions can lie just inside the rendered walking surface.
export const anchorClearance = 1.6;

export function createTerrainOcclusion(camera: OrthographicCamera) {
    const trees = new WeakMap<BufferGeometry, MeshBVH>();
    const ray = new Ray();
    let cameraPlane = NaN;
    let occluders: readonly BufferGeometry[] = [];
    const treeFor = (geometry: BufferGeometry) => {
        let tree = trees.get(geometry);
        if (!tree) {
            // Floor vertices already share the scene's coordinate frame.
            tree = new MeshBVH(geometry, { indirect: true });
            trees.set(geometry, tree);
        }
        return tree;
    };

    return {
        warm(geometries: Iterable<BufferGeometry>) {
            const queue = geometries[Symbol.iterator]();
            let cancel: (() => void) | undefined;
            const buildNext = () => {
                for (let next = queue.next(); !next.done; next = queue.next()) {
                    if (trees.has(next.value)) continue;
                    treeFor(next.value);
                    schedule();
                    return;
                }
                cancel = undefined;
            };
            const schedule = () => {
                if (typeof requestIdleCallback === 'function') {
                    const id = requestIdleCallback(buildNext, { timeout: 250 });
                    cancel = () => cancelIdleCallback(id);
                } else {
                    const id = setTimeout(buildNext, 16);
                    cancel = () => clearTimeout(id);
                }
            };
            schedule();
            return () => cancel?.();
        },
        update(geometry: readonly BufferGeometry[]) {
            camera.getWorldDirection(ray.direction).negate();
            cameraPlane = ray.direction.dot(camera.position) - camera.near;
            occluders = geometry;
        },
        hides(anchor: Vector3): boolean {
            // Orthographic rays are parallel. Only hits between the anchor and the near plane can cover it.
            ray.origin.copy(anchor);
            const far = cameraPlane - ray.direction.dot(anchor);
            if (!(far > anchorClearance)) return false;
            for (const geometry of occluders) {
                if (geometry.boundingBox && !ray.intersectsBox(geometry.boundingBox)) continue;
                if (treeFor(geometry).raycastFirst(ray, DoubleSide, anchorClearance, far)) return true;
            }
            return false;
        },
    };
}
