import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrthographicCamera, Vector3 } from 'three';
import { createFloorGeometry, worldZDirection } from '../src/floorMesh.ts';

test('keeps east to the right and north up while preserving upward mesh normals', () => {
    const geometry = createFloorGeometry({
        id: 0,
        positions: new Float32Array([0, 0, 0, 0, 0, 4, 4, 0, 0]),
        indices: new Uint32Array([0, 1, 2]),
    }, new Vector3(), [0, 20]);
    const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
    camera.position.set(0, 100, 0.1);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();

    const position = geometry.getAttribute('position');
    const projected = (index: number) => new Vector3().fromBufferAttribute(position, index).project(camera);
    const zero = projected(0);
    assert(projected(1).y > zero.y);
    assert(projected(2).x > zero.x);
    assert(Math.abs(projected(1).x - zero.x) < 1e-8);
    assert.equal(position.getZ(1), 4 * worldZDirection);
    assert(geometry.getAttribute('normal').getY(1) > 0.99);
    geometry.dispose();
});
