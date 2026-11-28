import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Mesh, Vector3, type MeshStandardMaterial } from 'three';
import { heightScale, worldZDirection } from '../src/floorMesh.ts';
import { createLandmark } from '../src/landmarkScene.ts';
import type { Landmark } from '../src/region';

test('rotates the landmark about its scaled map pivot without stretching the wheel', () => {
    const mesh = {
        positions: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
    };
    const data: Landmark = { base: mesh, rotors: [{ ...mesh, pivot: [2, 3, 4], axis: [0, 0, 1], speed: Math.PI * 5 }] };
    const landmark = createLandmark(data, new Vector3(10, 20, 30), 22);
    const [stand, rotor] = landmark.group.children;
    assert.equal(landmark.update(1000, true), true);
    landmark.update(1100, true);
    landmark.group.updateMatrixWorld(true);
    assert(new Vector3(1, 0, 0).applyMatrix4(rotor.matrixWorld)
        .distanceTo(new Vector3(12, 20 + 3 * heightScale + 1, 30 + 4 * worldZDirection)) < 1e-8);
    const pivot = new Vector3().applyMatrix4(rotor.matrixWorld);
    for (const point of [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)]) {
        assert(Math.abs(point.applyMatrix4(rotor.matrixWorld).distanceTo(pivot) - 1) < 1e-8);
    }
    assert.equal(stand.scale.y, heightScale);
    assert.deepEqual(stand.quaternion.toArray(), [0, 0, 0, 1]);
    assert(stand instanceof Mesh && rotor instanceof Mesh);
    const material = stand.material as MeshStandardMaterial;
    assert.equal(rotor.material, material);
    const [plane] = material.clippingPlanes!;
    assert.equal(plane.distanceToPoint(new Vector3(0, 21, 0)), -1);
    assert.equal(plane.distanceToPoint(new Vector3(0, 23, 0)), 1);

    const paused = rotor.quaternion.clone();
    landmark.group.visible = false;
    assert.equal(landmark.update(2000, true), false);
    landmark.group.visible = true;
    landmark.update(3000, true);
    assert(rotor.quaternion.equals(paused));
    landmark.dispose();
});

test('follows the authored vertical rotor angles across the wrap and keeps the blades at map height', () => {
    const mesh = {
        positions: new Float32Array([1, 1, 0, 0, 1, 0, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
    };
    const data: Landmark = {
        base: mesh,
        rotors: [{
            ...mesh, pivot: [2, 3, 4], axis: [0, 1, 0], speed: 0.2,
            motion: { frameRate: 10, angles: [0, 2, -2] },
        }],
    };
    const landmark = createLandmark(data, new Vector3(10, 20, 30), 22);
    const rotor = landmark.group.children[1];
    landmark.update(0, true);
    landmark.update(100, true);
    assert(new Vector3(1, 0, 0).applyQuaternion(rotor.quaternion)
        .distanceTo(new Vector3(Math.cos(2), 0, -Math.sin(2))) < 1e-8);

    landmark.update(150, true);
    landmark.group.updateMatrixWorld(true);
    assert(new Vector3(1, 1, 0).applyMatrix4(rotor.matrixWorld)
        .distanceTo(new Vector3(11, 20 + 4 * heightScale, 30 + 4 * worldZDirection)) < 1e-8);

    landmark.update(250, true);
    landmark.update(300, true);
    assert(new Vector3(1, 0, 0).applyQuaternion(rotor.quaternion).distanceTo(new Vector3(1, 0, 0)) < 1e-8);
    landmark.dispose();
});
