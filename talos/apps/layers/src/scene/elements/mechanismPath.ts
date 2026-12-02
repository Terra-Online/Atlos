import { Quaternion, Vector3 } from 'three';
import { worldZDirection } from '../region/floorMesh.ts';
import type { Position } from '../../model/region';

const forward = new Vector3(0, 0, 1);

export function wheelOrientation(axis: Position) {
    return new Quaternion().setFromUnitVectors(forward, new Vector3(...axis).normalize());
}

export function wheelPath(center: Vector3, rotation: Quaternion, radius: number) {
    const point = new Vector3();
    // The wheel retains its authored radius while the map scales its pivot height.
    return Array.from({ length: 65 }, (_, index) => {
        const angle = index * Math.PI / 32;
        const { x, y, z } = point.set(radius * Math.cos(angle), radius * Math.sin(angle), 0).applyQuaternion(rotation);
        return new Vector3(x, y, z * worldZDirection).add(center);
    });
}
