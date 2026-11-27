import { DoubleSide, Ray, Vector3, type BufferGeometry, type OrthographicCamera } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

// Authored anchor positions can lie just inside the rendered walking surface.
const anchorClearance = 1.6;

export function createTerrainOcclusion(camera: OrthographicCamera) {
    const trees = new WeakMap<BufferGeometry, MeshBVH>();
    const ray = new Ray();
    const direction = new Vector3();
    let cameraPlane = NaN;
    let occluders: readonly BufferGeometry[] = [];
    let visibility = new WeakMap<Vector3, boolean>();

    return {
        update(geometry: readonly BufferGeometry[]) {
            camera.getWorldDirection(direction).negate();
            const nearPlane = direction.dot(camera.position) - camera.near;
            if (cameraPlane === nearPlane && ray.direction.equals(direction) &&
                occluders.length === geometry.length && occluders.every((item, i) => item === geometry[i])) return;
            ray.direction.copy(direction);
            cameraPlane = nearPlane;
            occluders = geometry;
            visibility = new WeakMap();
        },
        hides(anchor: Vector3): boolean {
            const cached = visibility.get(anchor);
            if (cached !== undefined) return cached;

            // Orthographic rays are parallel. Only hits between the anchor and the near plane can cover it.
            ray.origin.copy(anchor);
            const far = cameraPlane - ray.direction.dot(anchor);
            const hidden = far > anchorClearance && occluders.some((geometry) => {
                if (geometry.boundingBox && !ray.intersectsBox(geometry.boundingBox)) return false;
                let tree = trees.get(geometry);
                if (!tree) {
                    // Floor vertices already share the scene's coordinate frame.
                    tree = new MeshBVH(geometry, { indirect: true });
                    trees.set(geometry, tree);
                }
                return tree.raycastFirst(ray, DoubleSide, anchorClearance, far) !== null;
            });
            visibility.set(anchor, hidden);
            return hidden;
        },
    };
}
