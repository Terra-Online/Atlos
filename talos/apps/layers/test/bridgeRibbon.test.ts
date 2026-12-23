import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Vector3 } from 'three';
import { createBridgeGeometry, createBridgeLayer } from '../src/scene/elements/bridgeScene.ts';
import type { Connection, Position } from '../src/model/region.ts';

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

test('filters each bridge kind with identical ribbon geometry and distinct tint uniforms', () => {
    const positions: Position[] = [[0, 2, 0], [8, 4, 0], [8, 4, 8]];
    const links: Connection[] = [
        { id: 'bridge', kind: 'bridge', positions, floors: [101] },
        { id: 'rainbow', kind: 'rainbowBridge', positions, floors: [102] },
        { id: 'rope', kind: 'rope', positions: [[20, 2, 0], [28, 4, 0]], floors: [102] },
    ];
    const world = (point: Position) => new Vector3(...point);
    const tiers = new Map([[101, 1], [102, 2]]);
    const bridge = createBridgeLayer(links, world, tiers, '#333');
    const rainbow = createBridgeLayer(links, world, tiers, '#333', 'rainbowBridge');
    assert(bridge && rainbow);
    assert.equal(createBridgeLayer(links.slice(0, 1), world, tiers, '#333', 'rainbowBridge'), undefined);

    const { geometry: plainGeometry, material: plainMaterial } = bridge.mesh;
    const { geometry: rainbowGeometry, material: rainbowMaterial } = rainbow.mesh;
    assert.equal(plainGeometry.getAttribute('position').count, 18);
    for (const attribute of ['position', 'uv', 'deckLength', 'deckSide']) {
        assert.deepEqual(rainbowGeometry.getAttribute(attribute).array, plainGeometry.getAttribute(attribute).array);
    }
    assert.equal(plainGeometry.index?.count, 60);
    assert.deepEqual(rainbowGeometry.index?.array, plainGeometry.index?.array);
    assert.equal(plainMaterial.uniforms.rainbow.value, 0);
    assert.equal(rainbowMaterial.uniforms.rainbow.value, 1);

    for (const [layer, floor, otherFloor] of [[bridge, 1, 2], [rainbow, 2, 1]] as const) {
        assert.equal(layer.mesh.visible, true);
        layer.focus(otherFloor);
        assert.equal(layer.mesh.visible, false);
        layer.fade(0);
        layer.focus(floor);
        assert.equal(layer.mesh.visible, false);
        layer.fade(0.5);
        assert.equal(layer.mesh.visible, true);
        assert.equal(layer.mesh.material.uniforms.opacity.value, 0.5);
        layer.setColor('#e4e4e4');
        assert.equal(layer.mesh.material.uniforms.ink.value.getHexString(), 'e4e4e4');
        layer.dispose();
    }
});
