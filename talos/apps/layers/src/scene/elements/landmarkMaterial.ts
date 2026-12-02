import { MeshStandardMaterial, Plane, Vector3 } from 'three';

export function createLandmarkMaterial(lowestY?: number, { color = 0xffffff, opacity = 0.48 }: {
    color?: number;
    opacity?: number;
} = {}) {
    return new MeshStandardMaterial({
        color, roughness: 0.9, transparent: true, opacity, depthWrite: false,
        clippingPlanes: lowestY === undefined ? null : [new Plane(new Vector3(0, 1, 0), -lowestY)],
    });
}
