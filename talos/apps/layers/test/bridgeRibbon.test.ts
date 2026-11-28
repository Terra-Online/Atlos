import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Vector3 } from 'three';
import { createBridgeGeometry, createBridgeLayer } from '../src/bridgeScene.ts';

test('keeps the deck flat across its width and continuous through a sloped bend', () => {
    const points = [new Vector3(0, 2, 0), new Vector3(8, 4, 0), new Vector3(8, 4, 8)];
    const geometry = createBridgeGeometry([[points[0], points[0].clone(), ...points.slice(1)]]);
    const surface = geometry.getAttribute('position');
    const coordinates = geometry.getAttribute('uv');
    const sides = geometry.getAttribute('deckSide');
    assert.equal(surface.count, 18);
    assert.equal(geometry.index?.count, 60);
    for (const [i, point] of points.entries()) {
        const left = new Vector3().fromBufferAttribute(surface, i * 2);
        const right = new Vector3().fromBufferAttribute(surface, i * 2 + 1);
        assert.equal(left.y, point.y);
        assert.equal(right.y, point.y);
        assert(left.clone().add(right).multiplyScalar(0.5).distanceTo(point) < 1e-6);
        if (i !== 0) assert(coordinates.getX(i * 2) > coordinates.getX(i * 2 - 2));
        for (const [offset, edge] of [left, right].entries()) {
            const rim = 6 + i * 4 + offset * 2;
            const sideTop = new Vector3().fromBufferAttribute(surface, rim);
            const sideBottom = new Vector3().fromBufferAttribute(surface, rim + 1);
            assert.equal(sides.getX(rim), 1);
            assert.equal(sides.getX(rim + 1), 1);
            assert(sideTop.distanceTo(edge) < 1e-6);
            assert(sideBottom.distanceTo(edge.clone().add(new Vector3(0, -0.8, 0))) < 1e-6);
        }
    }
    geometry.dispose();
});

test('filters the deck by floor and keeps it hidden during a completed fade', () => {
    const bridges = createBridgeLayer([{
        id: 'bridge', kind: 'bridge', positions: [[0, 2, 0], [8, 4, 0]], floors: [101],
    }], (point) => new Vector3(...point), new Map([[101, 1], [102, 2]]), '#333');
    assert(bridges);
    assert.equal(bridges.mesh.visible, true);
    bridges.focus(2);
    assert.equal(bridges.mesh.visible, false);
    bridges.fade(0);
    bridges.focus(1);
    assert.equal(bridges.mesh.visible, false);
    bridges.fade(1);
    assert.equal(bridges.mesh.visible, true);
    bridges.dispose();
});
