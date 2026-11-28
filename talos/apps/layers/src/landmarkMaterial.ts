import { MeshStandardMaterial, Plane, Vector3 } from 'three';

export function createLandmarkMaterial(lowestY?: number) {
    return new MeshStandardMaterial({
        color: 0xffffff, roughness: 0.9, transparent: true, opacity: 0.48, depthWrite: false,
        clippingPlanes: lowestY === undefined ? null : [new Plane(new Vector3(0, 1, 0), -lowestY)],
    });
}
