import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Mesh, Vector3, type MeshStandardMaterial } from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { heightScale, worldZDirection } from '../src/scene/region/floorMesh.ts';
import { createLandmark } from '../src/scene/elements/landmarkScene.ts';
import { importModule } from './importModule.ts';
import * as mechanismPath from '../src/scene/elements/mechanismPath.ts';
import * as floorMesh from '../src/scene/region/floorMesh.ts';
import * as landmarkMaterial from '../src/scene/elements/landmarkMaterial.ts';
import type { Region, Landmark } from '../src/model/region';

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

    const authored = material.opacity;
    landmark.fade(.5);
    assert.equal(material.opacity, authored * .5);
    assert.equal(material.clippingPlanes![0], plane);
    assert.equal(material.depthWrite, false);
    landmark.fade(0);
    assert.equal(rotor.visible, false);
    assert.equal(landmark.update(1200, true), false);
    landmark.fade(1);
    assert.equal(material.opacity, authored);
    assert.equal(rotor.visible, true);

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

test('mechanism fade preserves path and wheel toggles, focused floors and authored depth writes', async (t) => {
    const { createMechanismLayer }: typeof import('../src/scene/elements/mechanismScene.ts') = await importModule(t,
        new URL('../src/scene/elements/mechanismScene.ts', import.meta.url), {
            '../region/floorMesh': floorMesh,
            './mechanismPath': mechanismPath,
            './landmarkMaterial': landmarkMaterial,
            '../../model/elevationCursor': { elevationMatchesMechanism: () => true },
        });
    const data = { mechanisms: [
        { id: 'rock', kind: 'rock', floors: [1], path: [[0, 0, 0], [50, 0, 0]], rate: 10, mode: 'loop',
            vertices: [0, 0, 0, 1, 0, 0, 0, 0, 1], indices: [0, 2, 1] },
        { id: 'wheel', kind: 'wheel', floors: [2], center: [0, 0, 0], axis: [0, 1, 0],
            radius: 8, halfWidth: 1, period: 10, sign: 1 },
    ] } satisfies Pick<Region, 'mechanisms'>;
    const mechanisms = createMechanismLayer(data as Region, (point) => new Vector3(...point), new Map([[1, 1], [2, 2]]));
    t.after(() => mechanisms.dispose());
    const [rock, wheel, paths] = mechanisms.group.children;
    const firstMaterial = (node: typeof rock) => {
        let result: MeshStandardMaterial | undefined;
        node.traverse((child) => {
            if (child instanceof Mesh) result ??= child.material as MeshStandardMaterial;
        });
        assert(result);
        return result;
    };
    const rockMaterial = firstMaterial(rock), wheelMaterial = firstMaterial(wheel);
    mechanisms.focus(1);
    mechanisms.fade(.4, .5, .25);
    assert.equal(rockMaterial.opacity, .4);
    assert.equal(rockMaterial.depthWrite, false);
    assert.equal(wheelMaterial.opacity, .48 * .4 * .5);
    assert(paths instanceof LineSegments2);
    assert.equal(paths.material.opacity, .4 * .25);
    mechanisms.fade(0, 0, 0);
    assert.equal(mechanisms.group.visible, false);
    mechanisms.fade(1, 0, 0);
    assert.equal(mechanisms.group.visible, true);
    assert.equal(rockMaterial.depthWrite, true);
    assert.equal(wheelMaterial.depthWrite, false);
    assert.equal(wheel.visible, false);
    assert.equal(paths.visible, false);
    mechanisms.fade(1, 1, 0);
    assert.equal(wheel.visible, false, 'the wheel remains off the focused floor');
    mechanisms.focus(2);
    assert.equal(wheel.visible, true);
    assert.equal(rock.visible, false);
    assert.equal(paths.visible, false);
});
