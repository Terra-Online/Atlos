import { DoubleSide, Ray, type BufferGeometry, type OrthographicCamera, type Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

// Authored anchor positions can lie just inside the rendered walking surface.
export const anchorClearance = 1.6;

export function createTerrainOcclusion(camera: OrthographicCamera) {
    const trees = new WeakMap<BufferGeometry, MeshBVH>();
    const ray = new Ray();
    let cameraPlane = NaN;
    let occluders: readonly BufferGeometry[] = [];

    return {
        update(geometry: readonly BufferGeometry[]) {
            camera.getWorldDirection(ray.direction).negate();
            cameraPlane = ray.direction.dot(camera.position) - camera.near;
            occluders = geometry;
        },
        hides(anchor: Vector3): boolean {
            // Orthographic rays are parallel. Only hits between the anchor and the near plane can cover it.
            ray.origin.copy(anchor);
            const far = cameraPlane - ray.direction.dot(anchor);
            return far > anchorClearance && occluders.some((geometry) => {
                if (geometry.boundingBox && !ray.intersectsBox(geometry.boundingBox)) return false;
                let tree = trees.get(geometry);
                if (!tree) {
                    // Floor vertices already share the scene's coordinate frame.
                    tree = new MeshBVH(geometry, { indirect: true });
                    trees.set(geometry, tree);
                }
                return tree.raycastFirst(ray, DoubleSide, anchorClearance, far) !== null;
            });
        },
    };
}
