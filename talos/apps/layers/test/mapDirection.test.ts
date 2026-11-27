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

test('gives exposed deck edges depth without drawing a wall along the internal diagonal', () => {
    const geometry = createFloorGeometry({
        id: 1,
        positions: new Float32Array([0, 0, 0, 0, 0, 4, 4, 0, 4, 4, 0, 0]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    }, new Vector3(), [0, 20]);
    const positions = geometry.getAttribute('position');
    const colors = geometry.getAttribute('color');
    assert.equal(positions.count, 4 + 4 * 4);
    assert.equal(geometry.index?.count, 6 + 4 * 6);
    for (let edge = 4; edge < positions.count; edge += 4) {
        assert.equal(positions.getY(edge), 0);
        assert(positions.getY(edge + 2) < 0);
        assert(colors.getX(edge + 2) < colors.getX(edge));
    }
    geometry.dispose();
});
